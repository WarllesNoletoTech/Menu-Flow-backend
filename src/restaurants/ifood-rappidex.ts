import { Body, Controller, HttpCode, Injectable, Logger, OnModuleDestroy, OnModuleInit, Post, UseGuards } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { IsMongoId, IsString, Matches } from 'class-validator';
import { Model, Types } from 'mongoose';
import { IFOOD_UUID, Restaurant } from '../common/schemas';
import { RappidexIntegrationGuard } from '../integrations/rappidex.guard';
import { OrdersGateway } from '../orders/orders.gateway';
import { statuses } from './ifood-actions';
import { canManage, IfoodOrder, pdvConfigured } from './ifood-orders';

class OriginDto {
  @IsMongoId() restaurantId!: string;
  @IsString() @Matches(IFOOD_UUID) merchantId!: string;
  @IsString() @Matches(IFOOD_UUID) orderId!: string;
}

const ownDelivery = { orderType: 'DELIVERY', deliveredBy: 'MERCHANT' };
const deliveryStages = new Set(['AGUARDANDO_LIBERACAO', 'PENDENTE', 'ACAMINHO', 'CHEGOU_ESTABELECIMENTO',
  'COLETADO', 'CHEGOU_DESTINO', 'AGUARDANDO_CODIGO', 'FINALIZADO', 'CANCELADO']);
const finished = (stage?: string) => stage === 'FINALIZADO' || stage === 'CANCELADO';

@Injectable()
export class IfoodRappidexSync implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(IfoodRappidexSync.name);
  private running = false;
  private timer?: NodeJS.Timeout;

  constructor(
    @InjectModel(Restaurant.name) private readonly stores: Model<Restaurant>,
    @InjectModel(IfoodOrder.name) private readonly orders: Model<IfoodOrder>,
    private readonly gateway: OrdersGateway,
  ) {}

  private store(restaurantId: string, merchantId: string) {
    return this.stores.findOne({ _id: restaurantId, blocked: false, ifoodWidgetMerchantId: merchantId,
      ifoodPdvSince: { $type: 'date' } }).select('ifoodWidgetMerchantId ifoodPdvSince ifoodManagedMerchantId').lean();
  }

  async origin(data: OriginDto) {
    if (!pdvConfigured()) return false;
    const store = await this.store(data.restaurantId, data.merchantId);
    if (!store) return false;
    const key = { ...data, restaurantId: store._id, ...ownDelivery, placedAt: { $gte: store.ifoodPdvSince } };
    const read = () => this.orders.findOne(key).select('test acceptedInMenuFlow actionUntil status').lean();
    let order = await read();
    // The Logistics import can race with the response to confirm.
    for (let i = 0; i < 5 && order?.status === statuses.PLACED && order.actionUntil &&
        order.actionUntil > new Date() && !order.acceptedInMenuFlow; i++) {
      await new Promise(resolve => setTimeout(resolve, 150));
      order = await read();
    }
    return order?.acceptedInMenuFlow === true && canManage(order, store);
  }

  onModuleInit() {
    if (!pdvConfigured() || !process.env.RAPPIDEX_API_URL || !process.env.RAPPIDEX_INTEGRATION_SECRET) return;
    this.timer = setInterval(() => void this.tick().catch(() => this.log.warn('Falha ao consultar a fila iFood da Rappidex.')), 3000);
    this.timer.unref();
  }
  onModuleDestroy() { clearInterval(this.timer); }

  async tick() {
    const base = process.env.RAPPIDEX_API_URL?.trim().replace(/\/+$/, '').replace(/\/api$/, '');
    const secret = process.env.RAPPIDEX_INTEGRATION_SECRET?.trim();
    if (this.running || !pdvConfigured() || !base || !secret) return;
    this.running = true;
    try {
      // Reserve work before network I/O. A new event invalidates the lease,
      // and a crashed worker leaves the order eligible for another attempt.
      const due = await this.orders.find({ ...ownDelivery, rappidexSyncAfter: { $lte: new Date() } })
        .select('_id eventId rappidexSyncAfter').sort({ rappidexSyncAfter: 1 }).limit(30).lean();
      for (let start = 0; start < due.length; start += 6) {
        await Promise.all(due.slice(start, start + 6).map(candidate => this.syncOne(candidate, base, secret)));
      }
    } finally { this.running = false; }
  }

  private async syncOne(candidate: Pick<IfoodOrder, 'eventId' | 'rappidexSyncAfter'> & { _id: Types.ObjectId },
    base: string, secret: string) {
    const lease = new Date(Date.now() + 30000);
    const order = await this.orders.findOneAndUpdate({
      _id: candidate._id, eventId: candidate.eventId, rappidexSyncAfter: candidate.rappidexSyncAfter, ...ownDelivery,
    }, { $set: { rappidexSyncAfter: lease } }, { new: true, timestamps: false }).lean();
    if (!order) return;
    const key = { _id: order._id, eventId: order.eventId, rappidexSyncAfter: lease };
    const age = Date.now() - order.eventAt.getTime();
    const closed = [statuses.CONCLUDED, statuses.CANCELLED].includes(order.status);
    const expired = age > (closed ? 30 * 60_000 : 24 * 60 * 60_000);
    const restaurantId = String(order.restaurantId);
    const { merchantId, orderId, rappidexDeliveryId: deliveryId } = order;
    const store = await this.store(restaurantId, merchantId);
    if (expired || finished(order.rappidexStatus) || !store?.ifoodPdvSince || order.placedAt < store.ifoodPdvSince) {
      await this.orders.updateOne(key, { $unset: { rappidexSyncAfter: 1 } }, { timestamps: false });
      return;
    }
    const ready = order.acceptedInMenuFlow && order.readyInMenuFlow && canManage(order, store) &&
      order.status === statuses.READY_TO_PICKUP && (!order.actionUntil || order.actionUntil <= new Date()) &&
      (!order.rappidexStatus || order.rappidexStatus === 'AGUARDANDO_LIBERACAO');
    if (ready && !await this.orders.exists({ ...key, status: statuses.READY_TO_PICKUP,
      actionUntil: order.actionUntil ?? null })) return;
    try {
      const response = await fetch(base + '/api/integrations/menuflow/ifood/sync', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + secret },
        body: JSON.stringify({ restaurantId, merchantId, orderId, deliveryId, action: ready ? 'READY' : 'STATUS' }),
      });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (result?.found === false) {
        // The Logistics event may arrive after the PDV event.
        if (result.linked === true) await this.orders.updateOne(key, { $set: {
          rappidexSyncAfter: new Date(Date.now() + (age < 120_000 ? 5000 : 60_000)),
        } }, { timestamps: false });
        else await this.orders.updateOne(key, { $unset: { rappidexSyncAfter: 1 } }, { timestamps: false });
        return;
      }
      if (result?.found !== true || result.orderId !== orderId || result.merchantId !== merchantId ||
          typeof result.deliveryId !== 'string' || !IFOOD_UUID.test(result.deliveryId) || (deliveryId && result.deliveryId !== deliveryId) ||
          !deliveryStages.has(result.status)) throw new Error();
      const saved = await this.orders.updateOne(key, {
        $set: { rappidexDeliveryId: result.deliveryId, rappidexStatus: result.status,
          ...(!finished(result.status) && { rappidexSyncAfter: new Date(Date.now() + 10000) }) },
        ...(finished(result.status) && { $unset: { rappidexSyncAfter: 1 } }),
      }, { timestamps: false });
      if (saved.modifiedCount && order.rappidexStatus !== result.status) this.gateway.notifyIfoodChange(restaurantId);
    } catch {
      this.log.warn('Falha na sincronização de entrega iFood. Nova tentativa após a reserva expirar.');
    }
  }
}

@Controller('integrations/rappidex/ifood')
@UseGuards(RappidexIntegrationGuard)
export class IfoodRappidexController {
  constructor(private readonly sync: IfoodRappidexSync) {}

  @Post('origin')
  @HttpCode(200)
  async origin(@Body() data: OriginDto) {
    return { accepted: await this.sync.origin(data) };
  }
}
