import { automaticRouting } from '../integrations/rappidex-binding';
import { BadGatewayException, BadRequestException, ConflictException, Injectable, NotFoundException, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectModel, Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { zonedDateRange, type ZonedRange } from '../common/date-range';
import { OrdersGateway } from '../orders/orders.gateway';
import { allowedActions, cancellationReasons, IfoodActionDto, statuses } from './ifood-actions';
import { AuditLog, IFOOD_UUID, Restaurant } from '../common/schemas';
import { decodeMerchantStatus, type MerchantStatus } from './ifood-merchant-status';
import { isHomologationOrder, standaloneIntake, logisticsOwner } from './ifood-logistics-policy';
import { IfoodLogisticsSessions } from './ifood-logistics-sessions';
import { inTrialWindow } from './ifood-logistics-trial-policy';
import { channelFor,OperationalMode } from './ifood-logistics-operational-policy';

type Selection = { name: string; quantity?: number };
type Component = Selection & { customizations?: Selection[] };
type Item = { name: string; quantity: number; options?: Component[] };
const selectionFields = { _id: false, name: String, quantity: Number };
const componentFields = { ...selectionFields, customizations: { type: [selectionFields], default: undefined } };

// Project only the fields needed to prepare a combo. A customization may
// have no quantity. Never infer a price or a multiplier from this hierarchy.
function selection(value: Selection): Selection {
  if (typeof value?.name !== 'string' || !value.name.trim() ||
    (value.quantity != null && (!Number.isFinite(value.quantity) || value.quantity <= 0))) {
    throw new Error('Complemento inválido no pedido iFood.');
  }
  return { name: value.name.trim(), quantity: value.quantity ?? undefined };
}
function projectItem({ name, quantity, options }: Item) {
  return { name, quantity, options: options?.map(option => ({
    ...selection(option), customizations: option.customizations?.map(selection),
  })) };
}
function cents(value?: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  const amount = Math.round(value * 100);
  return Number.isSafeInteger(amount) ? amount : undefined;
}

// iFood PDV inbox. Deliberately separate from Order and its financial,
// printer, notification, status and Rappidex dispatch workers.
export type Destination={address:string;neighborhood:string;phone:string;notes:string;payment:string;collect?:number;change?:number;requiresExternalCode:boolean};
@Schema({ timestamps: true })
export class IfoodOrder {
  @Prop() courierStage?:string;
  @Prop({type:String,enum:['TEST','LIVE']}) logisticsChannel?:OperationalMode;
  @Prop() rappidexTestIsolated?:boolean;
  @Prop() ownIntake?:boolean;
  @Prop() rappidexNoLink?:boolean;
  @Prop() rappidexLocalReserved?:boolean;
  @Prop() courierDue?:Date;
  @Prop() logisticsError?:string;
  @Prop({type:Object,select:false}) destination?:Destination;
  @Prop({ type: Types.ObjectId, required: true }) restaurantId!: Types.ObjectId;
  @Prop({ required: true }) merchantId!: string;
  @Prop({ required: true }) orderId!: string;
  @Prop({ required: true }) eventId!: string;
  @Prop({ required: true }) eventAt!: Date;
  @Prop({ required: true }) status!: string;
  @Prop({ required: true }) placedAt!: Date;
  @Prop({ required: true }) displayId!: string;
  @Prop() test?: boolean;
  @Prop() orderType?: string;
  @Prop() deliveredBy?: string;
  @Prop() actionUntil?: Date;
  @Prop() acceptedInMenuFlow?: boolean;
  @Prop() readyInMenuFlow?: boolean;
  @Prop() rappidexDeliveryId?: string;
  @Prop() rappidexStatus?: string;
  @Prop() rappidexSyncAfter?: Date;
  @Prop({ required: true }) totalCents!: number;
  @Prop() subtotalCents?: number;
  @Prop() deliveryFeeCents?: number;
  @Prop() benefitsCents?: number;
  @Prop({ type: [{ ...selectionFields, options: { type: [componentFields], default: undefined } }] }) items!: Item[];
}
export const IfoodOrderSchema = SchemaFactory.createForClass(IfoodOrder);
IfoodOrderSchema.index({ courierDue: 1 }, { sparse:true });
IfoodOrderSchema.index({ rappidexSyncAfter: 1 }, { sparse: true });
IfoodOrderSchema.index({ merchantId: 1, orderId: 1 }, { unique: true });
IfoodOrderSchema.index({ restaurantId: 1, merchantId: 1, placedAt: -1 });
IfoodOrderSchema.index({ restaurantId: 1, merchantId: 1, status: 1, eventAt: -1 });

const api = 'https://merchant-api.ifood.com.br';
class IfoodHttpError extends Error {
  constructor(readonly status: number) { super('Falha na API do PDV'); }
}
// Events can arrive on different dynos, in reverse order or with identical
// timestamps. A new UUID for the same stage must not unlock a pending action.
const stages = [statuses.PLACED, statuses.CONFIRMED, statuses.PREPARATION_STARTED,
  statuses.READY_TO_PICKUP, statuses.DISPATCHED];
function predecessors(stage: string) {
  return [statuses.CONCLUDED, statuses.CANCELLED].includes(stage) ? stages : stages.slice(0, stages.indexOf(stage));
}
const groups = {
  pending: [statuses.PLACED],
  in_progress: [statuses.CONFIRMED, statuses.PREPARATION_STARTED, statuses.READY_TO_PICKUP, statuses.DISPATCHED],
  completed: [statuses.CONCLUDED],
  cancelled: [statuses.CANCELLED],
};
type Query = { group?: string; page?: string; limit?: string; start?: string; end?: string };
type ListingStore = Pick<Restaurant, 'ifoodWidgetMerchantId' | 'ifoodPdvSince' | 'timezone' | 'ifoodManagedMerchantId' | 'logisticsMode'>
  & { _id: Types.ObjectId; name?: string; tradeName?: string };
type OrderEvent = { id: string; merchantId: string; orderId: string; fullCode: string; createdAt: string };
export function supportedOrderCode(code: string) { return Object.hasOwn(statuses, code); }
export function isOrderEvent(value: unknown): value is OrderEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Partial<OrderEvent>;
  return [event.id, event.merchantId, event.orderId].every(id => typeof id === 'string' && IFOOD_UUID.test(id))
    && typeof event.fullCode === 'string' && supportedOrderCode(event.fullCode)
    && typeof event.createdAt === 'string' && Number.isFinite(Date.parse(event.createdAt));
}
type Details = {
  test?: boolean; isTest?:boolean; orderType?: string; delivery?: { deliveredBy?: string; deliveryAddress?:{formattedAddress?:string;streetName?:string;streetNumber?:string;neighborhood?:string;complement?:string;reference?:string;city?:string;state?:string}; observations?:string; deliveryCode?:unknown; deliveryCodeRequired?:boolean };
  customer?:{phone?:{number?:string}};
  payments?:{pending?:number;methods?:Array<{method?:string;prepaid?:boolean;cash?:{changeFor?:number}}>};
  id: string; merchant: { id: string }; displayId: string; createdAt: string;
  total: { orderAmount: number; subTotal?: number; deliveryFee?: number; benefits?: number }; items: Item[];
};
function destination(order:Details,allowTest=false):Destination|undefined {
  if(order.delivery?.deliveredBy!=='MERCHANT'||order.orderType!=='DELIVERY'||((order.test===true||order.isTest===true)&&!allowTest)) return;
  const a=order.delivery.deliveryAddress;
  if(!a) return;
  const methods=order.payments?.methods??[];
  return {
    address:[a.formattedAddress||[a.streetName,a.streetNumber].filter(Boolean).join(', '),a.complement,a.neighborhood,a.city,a.state,a.reference].filter(Boolean).join(' • '),
    neighborhood:a.neighborhood||'',phone:order.customer?.phone?.number||'', notes:order.delivery.observations||'',
    payment:methods.map(m=>m.method+(m.prepaid?' (pago)':'')).join(', '), collect:cents(order.payments?.pending),
    change:cents(methods.find(m=>m.cash)?.cash?.changeFor),
    requiresExternalCode: !!(order.delivery.deliveryCodeRequired || order.delivery.deliveryCode)
  };
}
export function canManage(order: { test?: boolean }, store: Pick<Restaurant, 'ifoodWidgetMerchantId' | 'ifoodManagedMerchantId'>) {
  return order.test === true || (!!store.ifoodWidgetMerchantId && store.ifoodManagedMerchantId === store.ifoodWidgetMerchantId);
}

type Store = { _id: Types.ObjectId; ifoodWidgetMerchantId: string; ifoodPdvSince: Date };

export function eventMode() {
  return process.env.IFOOD_EVENT_MODE?.trim().toLowerCase() || 'polling';
}

export function pdvConfigured() {
  return ['polling', 'webhook'].includes(eventMode()) && process.env.IFOOD_PDV_ENABLED === 'true' && !!process.env.IFOOD_CLIENT_ID?.trim() && !!process.env.IFOOD_CLIENT_SECRET?.trim();
}

@Injectable()
export class IfoodOrders implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(IfoodOrders.name);
  private token?: { value: string; expires: number };
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @InjectModel(AuditLog.name) private readonly audits: Model<AuditLog>,
    private readonly gateway: OrdersGateway,
    @InjectModel(Restaurant.name) private readonly stores: Model<Restaurant>,
    @InjectModel(IfoodOrder.name) private readonly orders: Model<IfoodOrder>,
    private readonly logisticsSessions: IfoodLogisticsSessions,
  ) {}

  onModuleInit() {
    if (!pdvConfigured() || eventMode() !== 'polling') return;
    const tick = () => void this.poll().catch(() => this.log.warn('Falha na consulta do PDV iFood. Confira as credenciais e a autorização.'));
    this.timer = setInterval(tick, 30000);
    this.timer.unref();
    tick();
  }
  onModuleDestroy() { clearInterval(this.timer); }

  async list(restaurantId: string, query: Query = {}) {
    if (!pdvConfigured()) return { enabled: false, items: [] };
    const store = await this.stores.findOne({ _id: restaurantId, blocked: false })
      .select('ifoodWidgetMerchantId ifoodPdvSince ifoodManagedMerchantId timezone logisticsMode').lean();
    if (!store?.ifoodPdvSince || !store.ifoodWidgetMerchantId) return { enabled: false, items: [] };
    const base = { restaurantId: store._id, merchantId: store.ifoodWidgetMerchantId, placedAt: { $gte: store.ifoodPdvSince } };
    const fields = 'orderId displayId status placedAt totalCents subtotalCents deliveryFeeCents benefitsCents items test -_id';
    // Preserve the original, ungrouped inbox for existing clients.
    if (query.group === undefined) {
      const items = await this.orders.find(base).select(fields).sort({ placedAt: -1 }).limit(30).lean();
      return { enabled: true, items };
    }
    return this.grouped(query, [store], store);
  }

  async listAdmin(query: Query & { city?: string; state?: string }) {
    if (!pdvConfigured()) return { enabled: false, items: [] };
    if ([query.city, query.state].some(value => value !== undefined && (typeof value !== 'string' || value.length > 120))) {
      throw new BadRequestException('Cidade ou estado inválido.');
    }
    const stores = await this.stores.find({
      blocked: false, ifoodPdvSince: { $type: 'date' }, ifoodWidgetMerchantId: { $type: 'string' },
      ...(query.city?.trim() && { city: query.city.trim() }),
      ...(query.state?.trim() && { state: query.state.trim().toUpperCase() }),
    }).select('name tradeName timezone ifoodWidgetMerchantId ifoodPdvSince').lean();
    return this.grouped(query, stores);
  }

  private async grouped(query: Query, stores: ListingStore[], owner?: ListingStore) {
    const page = Number(query.page ?? 1), limit = Number(query.limit ?? 10);
    if (typeof query.group !== 'string' || !Object.hasOwn(groups, query.group) ||
        !Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
        !Number.isSafeInteger(page * limit) || !!query.start !== !!query.end ||
        [query.start, query.end].some(value => value !== undefined && typeof value !== 'string')) {
      throw new BadRequestException('Filtro de pedidos iFood inválido.');
    }
    const names = new Map<string, string>();
    const ranges = new Map<string, ZonedRange>();
    // Keep each restaurant, current merchant and activation date in the same clause.
    const scopes = stores.flatMap(store => {
      if (!store.ifoodPdvSince || !store.ifoodWidgetMerchantId) return [];
      const zone = store.timezone || 'America/Sao_Paulo';
      if (query.start && query.end && !ranges.has(zone)) ranges.set(zone, zonedDateRange(query.start, query.end, zone));
      names.set(String(store._id), store.tradeName || store.name || 'Estabelecimento');
      return [{ base: { restaurantId: store._id, merchantId: store.ifoodWidgetMerchantId,
        placedAt: { $gte: store.ifoodPdvSince } }, range: ranges.get(zone) }];
    });
    if (!scopes.length) return { enabled: true, items: [], counts: { pending: 0, inProgress: 0, completed: 0, cancelled: 0 }, hasMore: false };
    const filter = (group: keyof typeof groups) => ({
      status: { $in: groups[group] },
      $or: scopes.map(({ base, range }) => range && (group === 'completed' || group === 'cancelled')
        ? { ...base, eventAt: { $gte: range.start, $lte: range.end } } : base),
    });
    const fields = 'orderId displayId status placedAt totalCents subtotalCents deliveryFeeCents benefitsCents items test orderType deliveredBy merchantId rappidexStatus -_id'
      + (owner ? ' logisticsError logisticsChannel courierStage eventId actionUntil acceptedInMenuFlow rappidexDeliveryId rappidexSyncAfter ownIntake rappidexNoLink' : ' restaurantId');
    const [rows, pending, inProgress, completed, cancelled] = await Promise.all([
      this.orders.find(filter(query.group as keyof typeof groups)).select(fields).sort({ placedAt: -1, orderId: -1 })
        .skip((page - 1) * limit).limit(limit).lean(),
      this.orders.countDocuments(filter('pending')), this.orders.countDocuments(filter('in_progress')),
      this.orders.countDocuments(filter('completed')), this.orders.countDocuments(filter('cancelled')),
    ]);
    const windows=owner?.ifoodWidgetMerchantId&&rows.length&&this.logisticsSessions
      ? await this.logisticsSessions.windows(owner._id,owner.ifoodWidgetMerchantId,
        new Date(Math.min(...rows.map(r=>r.placedAt.getTime()))),new Date(Math.max(...rows.map(r=>r.placedAt.getTime())))) : [];
    const items = rows.map(({ actionUntil, restaurantId, acceptedInMenuFlow, merchantId, rappidexDeliveryId, rappidexSyncAfter, ...order }) => {
      const homologation = isHomologationOrder({ ...order, merchantId });
      if (!owner) return { ...order, homologation, restaurantName: names.get(String(restaurantId)), manageable: false, waiting: false, actions: [] };
      const waiting = !!actionUntil && actionUntil.getTime() > Date.now();
      const manageable = canManage(order, owner);
      const logisticsTrial=!!order.logisticsChannel||(order.orderType==='DELIVERY'&&order.deliveredBy==='MERCHANT'&&windows.some(w=>inTrialWindow(order.placedAt,w)));
      return { ...order, homologation, logisticsTrial, logisticsOwner:logisticsOwner({...order,merchantId,rappidexDeliveryId,rappidexSyncAfter},owner.logisticsMode), manageable, waiting, actions: manageable && !waiting
        ? allowedActions({ ...order, merchantId, acceptedInMenuFlow, rappidexDeliveryId, rappidexSyncAfter,logisticsTrial })
          .filter(action=>action!=='dispatch'||homologation||(!automaticRouting()&&owner.logisticsMode!=='OWN')) : [] };
    });
    const counts = { pending, inProgress, completed, cancelled };
    const total = query.group === 'in_progress' ? inProgress : counts[query.group as keyof typeof counts];
    return { enabled: true, items, counts, hasMore: page * limit < total };
  }

  private async accessToken() {
    if (!this.token || Date.now() >= this.token.expires) {
      const response = await fetch(api + '/authentication/v1.0/oauth/token', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
        body: new URLSearchParams({ grantType: 'client_credentials',
          clientId: process.env.IFOOD_CLIENT_ID!.trim(), clientSecret: process.env.IFOOD_CLIENT_SECRET!.trim() }),
      });
      if (!response.ok) throw new IfoodHttpError(response.status);
      const auth = await response.json() as { accessToken: string; expiresIn: number };
      if (!auth.accessToken || !Number.isFinite(auth.expiresIn)) throw new Error('Resposta OAuth inválida');
      this.token = { value: auth.accessToken, expires: Date.now() + (auth.expiresIn - 60) * 1000 };
    }
    return this.token.value;
  }

  private async call(path: string, init: RequestInit = {}) {
    const token = await this.accessToken().catch(() => { throw new Error('OAuth iFood'); });
    const result = await fetch(api + path, {
      ...init, headers: { ...init.headers, Authorization: 'Bearer ' + token },
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (result.status === 401) this.token = undefined;
    if (!result.ok) throw new IfoodHttpError(result.status);
    return result;
  }

  // Read-only diagnostic. The caller must resolve the merchant from the current
  // authenticated restaurant binding; never accept a merchant ID from the browser.
  async inspectMerchant(merchantId: string): Promise<MerchantStatus> {
    if (!pdvConfigured() || !IFOOD_UUID.test(merchantId)) {
      return { oauth: 'not_checked', access: 'not_checked', operations: [], error: 'not_configured' };
    }
    let token: string;
    try {
      token = await this.accessToken();
    } catch (error) {
      return { oauth: 'failed', access: 'not_checked', operations: [], error: 'oauth_failed',
        ...(error instanceof IfoodHttpError && { httpStatus: error.status }) };
    }
    try {
      // This is a read, not an event poll, heartbeat, order action or store mutation.
      const response = await fetch(api + '/merchant/v1.0/merchants/' + encodeURIComponent(merchantId) + '/status', {
        headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(8000),
      });
      if (response.status === 401) {
        // Do not clear a newer token obtained concurrently by an order worker.
        if (this.token?.value === token) this.token = undefined;
        return { oauth: 'failed', access: 'denied', operations: [], error: 'unauthorized', httpStatus: 401 };
      }
      if (response.status === 403) {
        return { oauth: 'obtained', access: 'denied', operations: [], error: 'forbidden', httpStatus: 403 };
      }
      if (!response.ok) {
        return { oauth: 'obtained', access: 'failed', operations: [], error: 'status_failed', httpStatus: response.status };
      }
      const operations = decodeMerchantStatus(await response.json().catch(() => null));
      return { oauth: 'obtained', access: 'verified', operations: operations ?? [], httpStatus: response.status,
        ...(!operations && { error: 'invalid_status' as const }) };
    } catch {
      return { oauth: 'obtained', access: 'failed', operations: [], error: 'status_failed' };
    }
  }

  private async managedOrder(restaurantId: string, orderId: string) {
    const missing = () => new NotFoundException('Pedido indisponível para gestão nesta loja.');
    if (!pdvConfigured() || !IFOOD_UUID.test(orderId)) throw missing();
    const store = await this.stores.findOne({ _id: restaurantId, blocked: false })
      .select('_id ifoodWidgetMerchantId ifoodPdvSince ifoodManagedMerchantId logisticsMode').lean();
    if (!store?.ifoodPdvSince || !store.ifoodWidgetMerchantId) throw missing();
    const order = await this.orders.findOne({
      restaurantId: store._id, merchantId: store.ifoodWidgetMerchantId, orderId: orderId.toLowerCase(),
      placedAt: { $gte: store.ifoodPdvSince },
    }).lean();
    if (!order || !canManage(order, store)) throw missing();
    return { store, order, path: '/order/v1.0/orders/' + order.orderId };
  }

  private async reasons(path: string) {
    try {
      return cancellationReasons(await (await this.call(path + '/cancellationReasons')).json());
    } catch { throw new BadGatewayException('Não foi possível consultar os motivos de cancelamento no iFood.'); }
  }

  async cancelOptions(restaurantId: string, orderId: string) {
    const { order, path } = await this.managedOrder(restaurantId, orderId);
    if (!allowedActions(order).includes('requestCancellation')) throw new ConflictException('Pedido fora da etapa de cancelamento.');
    return this.reasons(path);
  }

  async submit(actor: { sub: string; restaurantId: string }, orderId: string, input: IfoodActionDto, pickup=false) {
    const { store, order, path } = await this.managedOrder(actor.restaurantId, orderId);
    const { action, eventId } = input;
    if(action==='dispatch'&&(order.logisticsChannel||this.logisticsSessions&&await this.logisticsSessions.blocksDispatch(order)))
      throw new ConflictException('Pedido reservado ao Logistics. Utilize a aba Entregadores.');
    if(action==='dispatch' && !isHomologationOrder(order) &&
       (pickup ? order.courierStage!=='PICKED' : !!order.courierStage || store.logisticsMode==='OWN'||automaticRouting()))
      throw new ConflictException('O despacho é registrado na retirada pelo entregador.');
    if (order.eventId !== eventId || !allowedActions(pickup ? {...order,courierStage:undefined} : order).includes(action)) {
      throw new ConflictException('Ação indisponível para o status atual. Atualize os pedidos.');
    }
    let body: string | undefined;
    if (action === 'requestCancellation') {
      const option = (await this.reasons(path)).find(reason => reason.code === input.cancellationCode);
      if (!option) throw new BadRequestException('Selecione um motivo válido do iFood.');
      body = JSON.stringify({ cancellationCode: option.code, reason: option.description });
    }
    // Compare and set on the event shown to the operator. A second tab or dyno
    // cannot submit another command while the provider processes this one.
    const key = { _id: order._id, restaurantId: store._id, merchantId: order.merchantId, eventId,
      ...(order.test === true ? { test: true } : {}) };
    // A detach receipt or absence of responsibility must remain the same
    // when the command is claimed. A stale browser cannot override logistics.
    const logisticsSnapshot = action === 'dispatch' || action==='requestCancellation' ? {
      courierStage: order.courierStage ?? null,
      logisticsChannel:order.logisticsChannel??null,
      rappidexStatus: order.rappidexStatus ?? null,
      rappidexDeliveryId: order.rappidexDeliveryId ?? null,
      rappidexSyncAfter: order.rappidexSyncAfter ?? null,
    } : {};
    const actionUntil = new Date(Date.now() + 90000);
    const claimed = await this.orders.updateOne({
      ...key, ...logisticsSnapshot, $or: [{ actionUntil: null }, { actionUntil: { $lte: new Date() } }],
    }, { $set: { actionUntil } });
    if (!claimed.modifiedCount) throw new ConflictException('Aguarde a atualização do iFood antes de continuar.');
    const release = () => this.orders.updateOne({ ...key, actionUntil }, { $unset: { actionUntil: 1 } });
    try {
      await this.audits.create({ actorId: actor.sub, targetType: 'IfoodOrder', targetId: order._id,
        action: order.test === true ? 'IFOOD_TEST_ACTION_REQUESTED' : 'IFOOD_ACTION_REQUESTED',
        metadata: { restaurantId: actor.restaurantId, action, eventId } });
      // The projection includes the exact merchant grant. Recheck it after remote reason lookup and claim.
      if (!await this.stores.exists({ ...store, blocked: false }) || !await this.orders.exists({ ...key, ...logisticsSnapshot, actionUntil }) ||
          (action==='dispatch'&&this.logisticsSessions&&await this.logisticsSessions.blocksDispatch(order))) {
        throw new ConflictException('O vínculo ou o pedido mudou. Atualize os pedidos.');
      }
    } catch (error) { await release(); throw error; }
    try {
      await this.call(path + '/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    } catch (error) {
      if (error instanceof IfoodHttpError && error.status >= 400 && error.status < 500 && error.status !== 408) {
        await release();
        throw new BadGatewayException('O iFood recusou a solicitação. Confira o status e as permissões do aplicativo.');
      }
      // A lost response is ambiguous. Never automatically repeat a command.
      throw new BadGatewayException('Sem confirmação do iFood. Confira o Gestor antes de tentar novamente.');
    }
    // Only successful PDV commands prove origin. The iFood event can arrive
    // before this HTTP response, so match the original order, not its event.
    if (order.orderType === 'DELIVERY' && order.deliveredBy === 'MERCHANT' &&
        (action === 'confirm' || action === 'readyToPickup')) {
      await this.orders.updateOne({
        _id: order._id, restaurantId: store._id, merchantId: order.merchantId, orderId: order.orderId,
      }, { $set: {
        ...(action === 'confirm' ? { acceptedInMenuFlow: true } : { readyInMenuFlow: true }),
        ...(!order.ownIntake && !order.rappidexLocalReserved && {rappidexSyncAfter: new Date()}), courierDue:new Date(),
      } });
    }
    return { submitted: true };
  }

  async poll() {
    if (this.running || !pdvConfigured() || eventMode() !== 'polling') return;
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
        try {
          const response = await this.call('/events/v1.0/events:polling', {
            headers: { 'x-polling-merchants': [...batch.keys()].join(',') },
          });
          if (response.status === 204) continue;
          const events = await response.json() as OrderEvent[];
          const accepted = [];
          for (const event of events) {
            if (!isOrderEvent(event)) continue;
            const store = batch.get(event.merchantId.toLowerCase());
            if (!store) continue;
            try {
              if (await this.receive(store, event)) accepted.push({ id: event.id });
            } catch { this.log.warn('Evento iFood pendente de nova tentativa.'); }
          }
          // This acknowledges persisted events only. It never accepts an order.
          if (accepted.length) await this.call('/events/v1.0/events/acknowledgment', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(accepted),
          });
        } catch {
          // Leave this batch unacknowledged for redelivery, continue with other stores.
          this.log.warn({ event: 'ifood.poll.batch_failed', batch: start / 100, count: batch.size });
        }
      }
    } finally { this.running = false; }
  }

  // Logistics uses its own authorized details endpoint and binding date.
  // The shared order projection and unique order identity prevent a second
  // order when both PDV and Logistics receive the same official event.
  async receive(store: Store, event: OrderEvent, logistics?: {details: Details; mode: OperationalMode}) {
    if (!isOrderEvent(event) || event.merchantId.toLowerCase() !== store.ifoodWidgetMerchantId) return false;
    const scope = logistics
      ? {_id:store._id,ifoodWidgetMerchantId:store.ifoodWidgetMerchantId,ifoodLogisticsMerchantId:store.ifoodWidgetMerchantId,
          ifoodLogisticsMode:logistics.mode,ifoodLogisticsSince:store.ifoodPdvSince,blocked:false}
      : {...store,blocked:false};
    const key = { restaurantId: store._id, merchantId: store.ifoodWidgetMerchantId, orderId: event.orderId.toLowerCase() };
    const eventAt = new Date(event.createdAt);
    if (eventAt < store.ifoodPdvSince) return false;
    const current = await this.orders.findOne(key).select('eventId eventAt placedAt status ownIntake courierStage rappidexNoLink rappidexLocalReserved logisticsChannel').lean();
    if (current && current.placedAt < store.ifoodPdvSince) return false;
    if (current && (current.eventId === event.id || current.eventAt > eventAt)) return true;
    const allowed = predecessors(statuses[event.fullCode]);
    if (current && !allowed.includes(current.status)) return true;
    // Terminal events are meaningful for an existing order, not a new delivery.
    if(logistics&&!current&&['CANCELLED','CONCLUDED','DISPATCHED'].includes(event.fullCode))return true;
    const order = logistics?.details ?? await (await this.call('/order/v1.0/orders/' + key.orderId)).json() as Details;
    const placedAt = new Date(order.createdAt);
    const amount = cents(order.total?.orderAmount);
    if (order.id?.toLowerCase() !== key.orderId || order.merchant?.id?.toLowerCase() !== key.merchantId ||
        !Number.isFinite(placedAt.getTime()) || placedAt < store.ifoodPdvSince ||
        amount == null || !Array.isArray(order.items) || !order.items.length ||
        order.items.some(item => !item.name?.trim() || !Number.isFinite(item.quantity) || item.quantity <= 0)) return false;
    if (!await this.stores.exists(scope)) return false;
    // Decide once, on first intake. Losing the transport configuration
    // later must never clear a prior lease or authorize a transfer.
    const ownIntake=current?current.ownIntake===true:
      !logistics && event.fullCode === 'PLACED' && standaloneIntake({ ...key, test: order.test===true||order.isTest===true }) &&
      !!await this.stores.exists({ ...store, logisticsMode: 'OWN' });
    const binding=current?null:await this.stores.findOne(scope)
      .select('+ifoodWidgetMerchantId +ifoodLogisticsMode +ifoodLogisticsMerchantId +ifoodLogisticsSince').lean();
    const officialTest=order.test===true||order.isTest===true;
    const logisticsChannel=current?.logisticsChannel??(binding&&['PLACED','CONFIRMED','PREPARATION_STARTED','READY_TO_PICKUP'].includes(event.fullCode)?channelFor(binding,{...key,test:officialTest,orderType:order.orderType,deliveredBy:order.delivery?.deliveredBy,placedAt},isHomologationOrder({test:officialTest,merchantId:key.merchantId})):undefined);
    // Never import a carrier delivery, a real order into TEST, or take over
    // a pre-existing order that was not explicitly routed to this channel.
    if(logistics&&(logisticsChannel!==logistics.mode || order.orderType!=='DELIVERY'||order.delivery?.deliveredBy!=='MERCHANT' ||
      (logistics.mode==='TEST'? !officialTest : isHomologationOrder({test:officialTest,merchantId:key.merchantId}))))return true;
    const values = {
      ...(logisticsChannel&&{logisticsChannel}),
      ownIntake,eventId: event.id, eventAt, status: statuses[event.fullCode], placedAt, test: order.test === true||order.isTest===true,
      orderType: order.orderType, deliveredBy: order.delivery?.deliveredBy,
      destination:destination(order,logisticsChannel==='TEST'),courierDue:new Date(),
      // Read-only tracking also covers orders accepted in Gestor. Only a
      // separate pair of PDV receipts authorizes a release.
      ...(order.orderType === 'DELIVERY' && order.delivery?.deliveredBy === 'MERCHANT' &&
        !ownIntake && !current?.courierStage && !current?.rappidexLocalReserved && event.fullCode !== 'PLACED' && { rappidexSyncAfter: new Date() }),
      displayId: String(order.displayId || key.orderId), totalCents: amount,
      subtotalCents: cents(order.total.subTotal), deliveryFeeCents: cents(order.total.deliveryFee),
      benefitsCents: cents(order.total.benefits), items: order.items.map(projectItem),
    };
    // An insert can lose to a simultaneous first event. Retry the conditional
    // update once against that winner, never against a different tenant.
    const clear: Record<string, 1> = { actionUntil: 1,logisticsError:1 };
    for (const field of ['subtotalCents', 'deliveryFeeCents', 'benefitsCents'] as const) {
      if (values[field] == null) clear[field] = 1;
    }
    // Once the official API marked an order as test, a later response that
    // omits that flag cannot turn it into a real delivery.
    const {test, ownIntake:_intake, logisticsChannel:_channel, ...eventValues} = values;
    // The channel is an immutable decision of the first successful insert.

    const advance = () => this.orders.updateOne({
      ...key, ...(eventValues.rappidexSyncAfter ? {courierStage:null}:{}), eventAt: { $lte: eventAt }, status: { $in: allowed },
    }, { $set: { ...eventValues, ...(test && {test:true}) }, $unset: clear }, { runValidators: true });
    if (!current) {
      try {
        await this.orders.create({ ...key, ...values });
        this.gateway.notifyIfoodChange(String(store._id));
        return true;
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error;
      }
    }
    const saved = await advance();
    if (saved.modifiedCount) this.gateway.notifyIfoodChange(String(store._id));
    if (saved.matchedCount) return true;
    return !!await this.orders.exists({ ...key, placedAt: { $gte: store.ifoodPdvSince },
      $or: [{ eventAt: { $gt: eventAt } }, { status: { $nin: allowed } }] });
  }
}
