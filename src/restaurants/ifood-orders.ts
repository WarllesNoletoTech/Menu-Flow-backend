import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectModel, Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { IFOOD_UUID, Restaurant } from '../common/schemas';

// Read-only PDV inbox. Deliberately separate from Order and its financial,
// printer, notification, status and Rappidex dispatch workers.
@Schema({ timestamps: true })
export class IfoodOrder {
  @Prop({ type: Types.ObjectId, required: true }) restaurantId!: Types.ObjectId;
  @Prop({ required: true }) merchantId!: string;
  @Prop({ required: true }) orderId!: string;
  @Prop({ required: true }) eventId!: string;
  @Prop({ required: true }) eventAt!: Date;
  @Prop({ required: true }) status!: string;
  @Prop({ required: true }) placedAt!: Date;
  @Prop({ required: true }) displayId!: string;
  @Prop({ required: true }) totalCents!: number;
  @Prop({ type: [{ _id: false, name: String, quantity: Number }] }) items!: { name: string; quantity: number }[];
}
export const IfoodOrderSchema = SchemaFactory.createForClass(IfoodOrder);
IfoodOrderSchema.index({ merchantId: 1, orderId: 1 }, { unique: true });
IfoodOrderSchema.index({ restaurantId: 1, merchantId: 1, placedAt: -1 });

const api = 'https://merchant-api.ifood.com.br';
const statuses: Record<string, string> = {
  PLACED: 'Recebido', CONFIRMED: 'Confirmado', PREPARATION_STARTED: 'Em preparo',
  READY_TO_PICKUP: 'Pronto para retirada', DISPATCHED: 'Saiu para entrega',
  CONCLUDED: 'Concluído', CANCELLED: 'Cancelado',
};
type OrderEvent = { id: string; merchantId: string; orderId: string; fullCode: string; createdAt: string };
type Details = {
  id: string; merchant: { id: string }; displayId: string; createdAt: string;
  total: { orderAmount: number }; items: { name: string; quantity: number }[];
};
type Store = { _id: Types.ObjectId; ifoodWidgetMerchantId: string; ifoodPdvSince: Date };

export function pdvConfigured() {
  return process.env.IFOOD_PDV_ENABLED === 'true' && !!process.env.IFOOD_CLIENT_ID?.trim() && !!process.env.IFOOD_CLIENT_SECRET?.trim();
}

@Injectable()
export class IfoodOrders implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(IfoodOrders.name);
  private token?: { value: string; expires: number };
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @InjectModel(Restaurant.name) private readonly stores: Model<Restaurant>,
    @InjectModel(IfoodOrder.name) private readonly orders: Model<IfoodOrder>,
  ) {}

  onModuleInit() {
    if (!pdvConfigured()) return;
    const tick = () => void this.poll().catch(() => this.log.warn('Falha na consulta do PDV iFood. Confira as credenciais e a autorização.'));
    this.timer = setInterval(tick, 30000);
    this.timer.unref();
    tick();
  }
  onModuleDestroy() { clearInterval(this.timer); }

  async list(restaurantId: string) {
    if (!pdvConfigured()) return { enabled: false, items: [] };
    const store = await this.stores.findOne({ _id: restaurantId, blocked: false })
      .select('ifoodWidgetMerchantId ifoodPdvSince').lean();
    if (!store?.ifoodPdvSince || !store.ifoodWidgetMerchantId) return { enabled: false, items: [] };
    const items = await this.orders.find({
      restaurantId: store._id, merchantId: store.ifoodWidgetMerchantId, placedAt: { $gte: store.ifoodPdvSince },
    }).select('orderId displayId status placedAt totalCents items -_id').sort({ placedAt: -1 }).limit(30).lean();
    return { enabled: true, items };
  }

  private async call(path: string, init: RequestInit = {}) {
    if (!this.token || Date.now() >= this.token.expires) {
      const response = await fetch(api + '/authentication/v1.0/oauth/token', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
        body: new URLSearchParams({ grantType: 'client_credentials',
          clientId: process.env.IFOOD_CLIENT_ID!.trim(), clientSecret: process.env.IFOOD_CLIENT_SECRET!.trim() }),
      });
      if (!response.ok) throw new Error('OAuth iFood');
      const auth = await response.json() as { accessToken: string; expiresIn: number };
      if (!auth.accessToken || !Number.isFinite(auth.expiresIn)) throw new Error('Resposta OAuth inválida');
      this.token = { value: auth.accessToken, expires: Date.now() + (auth.expiresIn - 60) * 1000 };
    }
    const result = await fetch(api + path, {
      ...init, headers: { ...init.headers, Authorization: 'Bearer ' + this.token.value },
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (result.status === 401) this.token = undefined;
    if (!result.ok) throw new Error('Falha na API do PDV');
    return result;
  }

  async poll() {
    if (this.running || !pdvConfigured()) return;
    this.running = true;
    try {
      const now = new Date();
      const eligible = { blocked: false, ifoodPdvSince: { $type: 'date' }, ifoodWidgetMerchantId: { $type: 'string' },
        $or: [{ ifoodPollAfter: null }, { ifoodPollAfter: { $lte: now } }] };
      const candidates = await this.stores.find(eligible).select('ifoodWidgetMerchantId ifoodPdvSince').lean();
      for (let start = 0; start < candidates.length; start += 100) {
        const batch = new Map<string, Store>();
        // Multiple Heroku processes must not all poll the same merchant.
        for (const store of candidates.slice(start, start + 100)) {
          const { _id, ifoodWidgetMerchantId, ifoodPdvSince } = store;
          if (!ifoodWidgetMerchantId || !IFOOD_UUID.test(ifoodWidgetMerchantId) || !ifoodPdvSince) continue;
          const claim = await this.stores.updateOne({ ...eligible, _id, ifoodWidgetMerchantId, ifoodPdvSince: { $eq: ifoodPdvSince } },
            { $set: { ifoodPollAfter: new Date(now.getTime() + 30000) } }, { timestamps: false });
          if (claim.modifiedCount) batch.set(ifoodWidgetMerchantId, { _id, ifoodWidgetMerchantId, ifoodPdvSince });
        }
        if (!batch.size) continue;
        const response = await this.call('/events/v1.0/events:polling', {
          headers: { 'x-polling-merchants': [...batch.keys()].join(',') },
        });
        if (response.status === 204) continue;
        const events = await response.json() as OrderEvent[];
        const accepted = [];
        for (const event of events) {
          const store = batch.get(event?.merchantId?.toLowerCase());
          if (!store || !IFOOD_UUID.test(event.orderId) || !IFOOD_UUID.test(event.id) ||
              !Object.hasOwn(statuses, event.fullCode) || !Number.isFinite(Date.parse(event.createdAt))) continue;
          try {
            if (await this.receive(store, event)) accepted.push({ id: event.id });
          } catch { this.log.warn('Evento iFood pendente de nova tentativa.'); }
        }
        // This acknowledges persisted events only. It never accepts an order.
        if (accepted.length) await this.call('/events/v1.0/events/acknowledgment', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(accepted),
        });
      }
    } finally { this.running = false; }
  }

  private async receive(store: Store, event: OrderEvent) {
    const key = { restaurantId: store._id, merchantId: store.ifoodWidgetMerchantId, orderId: event.orderId.toLowerCase() };
    const eventAt = new Date(event.createdAt);
    if (eventAt < store.ifoodPdvSince) return false;
    const current = await this.orders.findOne(key).select('eventId eventAt placedAt').lean();
    if (current && current.placedAt < store.ifoodPdvSince) return false;
    if (current && (current.eventId === event.id || current.eventAt > eventAt)) return true;
    const response = await this.call('/order/v1.0/orders/' + key.orderId);
    const order = await response.json() as Details;
    const placedAt = new Date(order.createdAt);
    const amount = order.total?.orderAmount;
    if (order.id?.toLowerCase() !== key.orderId || order.merchant?.id?.toLowerCase() !== key.merchantId ||
        !Number.isFinite(placedAt.getTime()) || placedAt < store.ifoodPdvSince ||
        !Number.isFinite(amount) || amount < 0 || !Array.isArray(order.items) || !order.items.length ||
        order.items.some(item => !item.name?.trim() || !Number.isFinite(item.quantity) || item.quantity <= 0)) return false;
    if (!await this.stores.exists({ ...store, blocked: false })) return false;
    const values = {
      eventId: event.id, eventAt, status: statuses[event.fullCode], placedAt,
      displayId: String(order.displayId || key.orderId), totalCents: Math.round(amount * 100),
      items: order.items.map(({ name, quantity }) => ({ name, quantity })),
    };
    // Never overwrite a newer status, including during a retry on another dyno.
    const saved = await this.orders.updateOne({ ...key, eventAt: { $lte: eventAt } },
      { $set: values }, { upsert: !current, runValidators: true });
    return !!(saved.matchedCount || saved.upsertedCount);
  }
}
