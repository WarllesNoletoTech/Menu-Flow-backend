import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Order, Restaurant } from '../common/schemas';
import { OrdersGateway } from '../orders/orders.gateway';
import { rappidexDue, rappidexRetryDelayMs } from './rappidex-retry';
import { automaticRouting,localOrderReceipt } from './rappidex-binding';
import { RappidexArrivalNoticeService } from './rappidex-arrival-notice.service';

type RappidexCreateResponse = {
  accepted?: boolean;
  created?: boolean;
  reason?: string;
  message?: string;
  delivery?: { id?: string; status?: string };
  localOwner?:boolean; restaurantId?:string; orderId?:string;
};

type RappidexReleaseResponse = {
  found?: boolean;
  released?: boolean;
  alreadyReleased?: boolean;
  finished?: boolean;
  cancelled?: boolean;
  delivery?: { id?: string; status?: string };
};

type RappidexCancelResponse = {
  found?: boolean;
  cancelled?: boolean;
  locked?: boolean;
  finished?: boolean;
  status?: string;
  deliveryId?: string;
};

type RappidexStatusEvent = {
  orderId: string;
  deliveryId: string;
  status: string;
  statusLabel?: string;
  eventId?: string;
  updatedAt?: string;
  motoboyName?: string;
  motoboyPhone?: string;
  reason?: string;
};

const RAPPIDEX_ASSIGNED_STATUSES = new Set([
  'ACAMINHO',
  'CHEGOU_ESTABELECIMENTO',
  'COLETADO',
  'CHEGOU_DESTINO',
  'AGUARDANDO_CODIGO',
]);

const RAPPIDEX_STATUS_RANK: Record<string, number> = {
  AGUARDANDO_LIBERACAO: 0,
  PENDENTE: 1,
  ACAMINHO: 2,
  CHEGOU_ESTABELECIMENTO: 3,
  COLETADO: 4,
  CHEGOU_DESTINO: 5,
  AGUARDANDO_CODIGO: 6,
  FINALIZADO: 7,
};

const RAPPIDEX_STATUS_LABELS: Record<string, string> = {
  AGUARDANDO_LIBERACAO: 'Aguardando liberação',
  PENDENTE: 'Aguardando motoboy',
  ACAMINHO: 'Motoboy indo até o estabelecimento',
  CHEGOU_ESTABELECIMENTO: 'Motoboy chegou ao estabelecimento',
  COLETADO: 'Motoboy a caminho do cliente',
  CHEGOU_DESTINO: 'Motoboy chegou ao destino',
  AGUARDANDO_CODIGO: 'Aguardando código de entrega',
  FINALIZADO: 'Entrega concluída',
  CANCELADO: 'Entrega cancelada',
};

@Injectable()
export class RappidexIntegrationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RappidexIntegrationService.name);
  private retryTimer?: NodeJS.Timeout;
  private retryRunning = false;

  constructor(
    @InjectModel(Order.name) private readonly orders: Model<Order>,
    @InjectModel(Restaurant.name) private readonly restaurants: Model<Restaurant>,
    private readonly config: ConfigService,
    private readonly gateway: OrdersGateway,
    private readonly arrivalNotices?: RappidexArrivalNoticeService,
  ) {}

  onModuleInit() {
    this.retryTimer = setInterval(() => void this.retryPending(), 60_000);
    this.retryTimer.unref?.();
    setTimeout(() => void this.retryPending(), 5_000).unref?.();
  }

  onModuleDestroy() {
    if (this.retryTimer) clearInterval(this.retryTimer);
  }

  isDeliveryAssignedStatus(status?: string) {
    return Boolean(status && RAPPIDEX_ASSIGNED_STATUSES.has(status));
  }

  queueOrder(orderId: string) {
    void this.activateOrderSync(orderId).catch((error) => {
      this.logger.warn(
        `Menu Flow -> Rappidex falhou no envio após aceite orderId=${orderId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  handleOrderStatusChange(orderId: string, status: string) {
    if (status === 'ACCEPTED') {
      this.queueOrder(orderId);
      return;
    }

    if (status === 'READY') {
      void this.requestRelease(orderId).catch((error) => {
        this.logger.warn(
          `Menu Flow -> Rappidex falhou ao liberar entrega orderId=${orderId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      return;
    }

    if (!['REJECTED', 'CANCELLED'].includes(status)) return;
    void this.requestCancellation(orderId).catch((error) => {
      this.logger.warn(
        `Menu Flow -> Rappidex falhou ao solicitar cancelamento orderId=${orderId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  /**
   * Confirma o cancelamento na Rappidex antes de o Menu Flow gravar o pedido
   * como CANCELLED. Isso evita divergencia entre os sistemas e preserva a
   * regra de que uma entrega ja assumida por motoboy nao pode ser cancelada
   * pelo Menu Flow, mesmo quando o webhook da Rappidex ainda nao chegou.
   */
  async cancelDeliveryBeforeMenuFlowCancel(orderId: string) {
    if (!Types.ObjectId.isValid(orderId)) return;
    const order = await this.orders.findById(orderId).lean();
    if (!order || order.fulfillment !== 'DELIVERY') return;

    if (this.isDeliveryAssignedStatus(order.rappidexStatus)) {
      throw new ConflictException(
        'A entrega já foi assumida por um motoboy. O cancelamento deve ser feito pela Rappidex.',
      );
    }

    const integrationWasCreated = Boolean(
      order.rappidexDeliveryId || order.rappidexSyncStatus === 'SYNCED',
    );
    if (!integrationWasCreated) {
      await this.orders.updateOne(
        { _id: order._id },
        {
          $set: {
            rappidexSyncRequested: false,
            rappidexReleaseRequested: false,
            rappidexCancelRequested: false,
          },
        },
      );
      return;
    }

    try {
      await this.requestCancellation(orderId, false);
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new ConflictException(
        `Não foi possível confirmar o cancelamento na Rappidex. O pedido continua ativo no Menu Flow. ${detail}`,
      );
    }
  }

  async applyStatusUpdate(event: RappidexStatusEvent) {
    if (!Types.ObjectId.isValid(event.orderId)) {
      throw new NotFoundException('Pedido Menu Flow não encontrado.');
    }

    const order = await this.orders.findById(event.orderId);
    if (!order) throw new NotFoundException('Pedido Menu Flow não encontrado.');
    if (order.fulfillment !== 'DELIVERY') {
      throw new ConflictException('Pedido de retirada não possui entrega Rappidex.');
    }
    if(order.rappidexDetachedId && order.rappidexDetachedId===event.deliveryId)
      return {ok:true,stale:true,orderId:event.orderId};
    if (['OWN','MANUAL','DETACHED'].includes(order.rappidexSyncStatus||'')) throw new ConflictException('Este pedido não pertence à Rappidex.');
    if (!event.deliveryId?.trim() || !Object.hasOwn(RAPPIDEX_STATUS_LABELS, event.status)) {
      throw new ConflictException('Evento de entrega inválido.');
    }
    // The integration only creates deliveries after merchant acceptance. An
    // unsolicited event cannot accept or complete a pending Menu Flow order.
    if (order.status === 'PENDING' && !order.rappidexDeliveryId) {
      throw new ConflictException('Pedido ainda não aceito para integração Rappidex.');
    }
    if (order.rappidexDeliveryId && order.rappidexDeliveryId !== event.deliveryId) {
      throw new ConflictException('A entrega Rappidex informada não corresponde a este pedido.');
    }

    // The cancellation webhook can beat the response to a logistics-only
    // cancellation. The exact receipt, not the webhook, authorizes transfer.
    if(order.rappidexDetachAfter && event.status==='CANCELADO' && order.rappidexDeliveryId===event.deliveryId)
      return {ok:true,stale:true,orderId:event.orderId};
    if (event.eventId && order.rappidexLastEventId === event.eventId) {
      // Resume enqueue if the webhook was committed before a transient queue failure.
      if (order.rappidexArrivalAt) await this.arrivalNotices?.enqueue(order);
      return {
        ok: true,
        duplicate: true,
        orderId: order._id.toString(),
        orderNumber: order.orderNumber,
        menuFlowStatus: order.status,
        rappidexStatus: order.rappidexStatus,
      };
    }

    const parsedDate = event.updatedAt ? new Date(event.updatedAt) : new Date();
    const effectiveDate = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;
    const currentUpdateAt = order.rappidexLastUpdateAt
      ? new Date(order.rappidexLastUpdateAt)
      : undefined;

    if (currentUpdateAt && effectiveDate.getTime() < currentUpdateAt.getTime()) {
      this.logger.warn(
        `Rappidex -> Menu Flow ignorou evento antigo order=${order.orderNumber || order._id.toString()} incoming=${event.status} incomingAt=${effectiveDate.toISOString()} current=${order.rappidexStatus || 'N/A'} currentAt=${currentUpdateAt.toISOString()}`,
      );
      return {
        ok: true,
        stale: true,
        orderId: order._id.toString(),
        orderNumber: order.orderNumber,
        menuFlowStatus: order.status,
        rappidexStatus: order.rappidexStatus,
      };
    }

    if (
      (order.status === 'CANCELLED' && event.status !== 'CANCELADO') ||
      (order.status === 'COMPLETED' && event.status !== 'FINALIZADO') ||
      order.status === 'REJECTED'
    ) {
      return {
        ok: true,
        stale: true,
        orderId: order._id.toString(),
        orderNumber: order.orderNumber,
        menuFlowStatus: order.status,
        rappidexStatus: order.rappidexStatus,
      };
    }

    const currentRank = order.rappidexStatus
      ? RAPPIDEX_STATUS_RANK[order.rappidexStatus]
      : undefined;
    const incomingRank = RAPPIDEX_STATUS_RANK[event.status];
    if (
      event.status !== 'CANCELADO' &&
      event.status !== 'FINALIZADO' &&
      currentRank !== undefined &&
      incomingRank !== undefined &&
      incomingRank < currentRank
    ) {
      this.logger.warn(
        `Rappidex -> Menu Flow ignorou regressão order=${order.orderNumber || order._id.toString()} current=${order.rappidexStatus} incoming=${event.status}`,
      );
      return {
        ok: true,
        stale: true,
        orderId: order._id.toString(),
        orderNumber: order.orderNumber,
        menuFlowStatus: order.status,
        rappidexStatus: order.rappidexStatus,
      };
    }

    if(RAPPIDEX_ASSIGNED_STATUSES.has(event.status)||event.status==='FINALIZADO')order.rappidexDetachAfter=undefined;
    order.rappidexDeliveryId = event.deliveryId;
    order.rappidexStatus = event.status;
    if (event.status === 'CHEGOU_DESTINO' && !order.rappidexArrivalAt) order.rappidexArrivalAt = effectiveDate;
    order.rappidexStatusLabel =
      event.statusLabel?.trim() || RAPPIDEX_STATUS_LABELS[event.status] || event.status;
    order.rappidexLastEventId = event.eventId;
    order.rappidexLastUpdateAt = effectiveDate;
    order.rappidexSyncedAt = order.rappidexSyncedAt ?? new Date();
    order.rappidexSyncRequested = false;
    order.rappidexSyncStatus = event.status === 'CANCELADO' ? 'CANCELLED' : 'SYNCED';
    if (event.status !== 'AGUARDANDO_LIBERACAO') order.rappidexReleaseRequested = false;
    if (event.status === 'CANCELADO' || event.status === 'FINALIZADO') {
      order.rappidexCancelRequested = false;
      order.rappidexCancelNextAttemptAt = undefined;
    }
    order.rappidexSyncError = '';
    if (event.motoboyName !== undefined) order.rappidexMotoboyName = event.motoboyName;
    if (event.motoboyPhone !== undefined) order.rappidexMotoboyPhone = event.motoboyPhone;

    const isTerminal = ['COMPLETED', 'REJECTED', 'CANCELLED'].includes(order.status);

    if (event.status === 'CANCELADO' && !isTerminal) {
      this.setMenuFlowStatus(order, 'CANCELLED', effectiveDate);
      order.cancelledAt = effectiveDate;
      order.cancellationReason = event.reason?.trim() || 'Entrega cancelada pela Rappidex.';
    } else if (event.status === 'FINALIZADO' && !isTerminal) {
      this.advanceToOutForDelivery(order, effectiveDate);
      this.setMenuFlowStatus(order, 'COMPLETED', effectiveDate);
      order.completedAt = effectiveDate;
    } else if (RAPPIDEX_ASSIGNED_STATUSES.has(event.status) && !isTerminal) {
      this.advanceToOutForDelivery(order, effectiveDate);
    }

    await order.save();
    const json = order.toJSON();
    this.gateway.publishOrderUpdated(
      order.restaurantId.toString(),
      order.customerId?.toString(),
      json,
    );

    if (order.rappidexArrivalAt) await this.arrivalNotices?.enqueue(order);

    this.logger.log(
      `Rappidex -> Menu Flow order=${order.orderNumber || order._id.toString()} deliveryId=${event.deliveryId} rappidexStatus=${event.status} menuFlowStatus=${order.status}`,
    );

    return {
      ok: true,
      orderId: order._id.toString(),
      orderNumber: order.orderNumber,
      menuFlowStatus: order.status,
      rappidexStatus: order.rappidexStatus,
      rappidexStatusLabel: order.rappidexStatusLabel,
    };
  }

  private setMenuFlowStatus(order: any, status: string, changedAt: Date) {
    if (order.status === status) return;
    order.status = status;
    if (!Array.isArray(order.statusHistory)) order.statusHistory = [];
    order.statusHistory.push({ status, changedAt });
  }

  private advanceToOutForDelivery(order: any, changedAt: Date) {
    const sequence = ['PENDING', 'ACCEPTED', 'PREPARING', 'READY', 'OUT_FOR_DELIVERY'];
    const currentIndex = sequence.indexOf(order.status);
    const targetIndex = sequence.indexOf('OUT_FOR_DELIVERY');
    if (currentIndex < 0 || currentIndex >= targetIndex) return;

    for (let index = currentIndex + 1; index <= targetIndex; index += 1) {
      const status = sequence[index];
      this.setMenuFlowStatus(order, status, changedAt);
      if (status === 'ACCEPTED' && !order.acceptedAt) order.acceptedAt = changedAt;
      if (status === 'PREPARING' && !order.preparingAt) order.preparingAt = changedAt;
      if (status === 'READY' && !order.readyAt) order.readyAt = changedAt;
      if (status === 'OUT_FOR_DELIVERY' && !order.outForDeliveryAt) {
        order.outForDeliveryAt = changedAt;
      }
    }
  }

  private async activateOrderSync(orderId: string) {
    if (!Types.ObjectId.isValid(orderId)) return;
    const order = await this.orders.findById(orderId).lean();
    if (!order || order.fulfillment !== 'DELIVERY') return;
    if (!['ACCEPTED', 'PREPARING', 'READY'].includes(order.status)) return;
    if (order.rappidexDeliveryId || (order.logisticsOwner && order.logisticsOwner!=='RAPPIDEX')) return;

    const activated = await this.orders.updateOne(
      {
        _id: order._id,
        status: { $in: ['ACCEPTED', 'PREPARING', 'READY'] },
        rappidexDeliveryId: { $in: [null, ''] },
        rappidexCancelRequested: { $ne: true },
        rappidexSyncRequested: { $ne: true },
        logisticsOwner:{$in:[null,'RAPPIDEX']},rappidexSyncStatus: { $in: [null, 'WAITING_ACCEPTANCE'] },
      },
      {
        $set: {
          rappidexSyncRequested: true,
          rappidexSyncStatus: 'PENDING',
          rappidexSyncNextAttemptAt: new Date(),
          rappidexSyncError: '',
        },
      },
    );
    if (activated.matchedCount || order.rappidexSyncRequested) await this.syncOrder(orderId);
  }

  private async syncOrder(orderId: string) {
    if (!Types.ObjectId.isValid(orderId)) return;
    const order = await this.orders.findById(orderId).lean();
    if (!order || order.fulfillment !== 'DELIVERY' || !order.rappidexSyncRequested ||
        (order.logisticsOwner&&order.logisticsOwner!=='RAPPIDEX')) return;
    if (!['ACCEPTED', 'PREPARING', 'READY'].includes(order.status)) return;

    if (order.rappidexDeliveryId) {
      await this.orders.updateOne(
        { _id: order._id, rappidexCancelRequested: { $ne: true }, rappidexSyncStatus: { $ne: 'CANCELLED' } },
        { $set: { rappidexSyncRequested: false, rappidexSyncStatus: 'SYNCED' } },
      );
      return;
    }

    const now = new Date();
    const nextAttemptAt = new Date(now.getTime() + rappidexRetryDelayMs(order.rappidexSyncAttempts ?? 0));
    const claimed = await this.orders.updateOne(
      {
        _id: order._id,
        status: { $in: ['ACCEPTED', 'PREPARING', 'READY'] },
        rappidexDeliveryId: { $in: [null, ''] },
        rappidexSyncRequested: true,
        logisticsOwner: {$in:[null,'RAPPIDEX']}, courierStage:null,
        rappidexCancelRequested: { $ne: true },
        rappidexSyncStatus: { $in: [null, 'PENDING', 'FAILED'] },
        $or: rappidexDue('rappidexSyncNextAttemptAt', now),
        $and: [{ $or: [{ rappidexLastAttemptAt: null }, { rappidexLastAttemptAt: { $lt: new Date(now.getTime() - 20_000) } }] }],
      },
      {
        $set: { rappidexLastAttemptAt: now, rappidexSyncStatus: 'PENDING', rappidexSyncNextAttemptAt: nextAttemptAt },
        $inc: { rappidexSyncAttempts: 1, __v: 1 },
      },
    );
    if (!claimed.matchedCount) return;

    try {
      const restaurant = await this.restaurants.findById(order.restaurantId).lean();
      if (!restaurant) throw new Error('Estabelecimento Menu Flow não encontrado.');
      const response = await this.request<RappidexCreateResponse>('/integrations/menuflow/deliveries', {
        method: 'POST',
        body: JSON.stringify({
          orderId: order._id.toString(),
          orderNumber: order.orderNumber || order._id.toString(),
          restaurantId: order.restaurantId.toString(),
          restaurantName: restaurant.tradeName || restaurant.name,
          customerName: order.customerName,
          customerPhone: order.phone,
          address: order.address || {},
          subtotalCents: order.subtotalCents ?? Math.round(Number(order.subtotal || 0) * 100),
          deliveryFeeCents: order.deliveryFeeCents ?? Math.round(Number(order.deliveryFee || 0) * 100),
          customerServiceFeeCents: order.customerServiceFeeCents ?? 0,
          discountCents: order.discountCents ?? Math.round(Number(order.discount || 0) * 100),
          // The courier collects the checkout total. Courier payout uses Rappidex's own delivery rate.
          totalCents: order.totalCents ?? Math.round(Number(order.total || 0) * 100),
          paymentMethod: order.paymentMethod,
          needsChange: order.needsChange,
          changeForCents: order.changeForCents,
          expectedChangeCents: order.expectedChangeCents,
          items: (order.items || []).map((item: any) => ({
            productName: item.productName,
            quantity: item.quantity,
            unitPriceCents: item.unitPriceCents ?? Math.round(Number(item.unitPrice || 0) * 100),
            observation: item.observation,
            addons: (item.addons || []).map((addon: any) => ({
              name: addon.name,
              groupName: addon.groupName,
              priceCents: addon.priceCents ?? Math.round(Number(addon.price || 0) * 100),
            })),
          })),
          createdAt: (order as any).createdAt,
        }),
      });

      if (response?.accepted === false) {
        const reason = String(response.reason || 'REFUSED').trim() || 'REFUSED';
        const local=localOrderReceipt(response,String(order.restaurantId),String(order._id));
        if(automaticRouting()&&!local)throw new Error('Sem recibo definitivo de responsabilidade logística Rappidex.');
        await this.orders.updateOne(
          { _id: order._id, rappidexSyncStatus: { $ne: 'CANCELLED' }, rappidexCancelRequested: { $ne: true }, rappidexDeliveryId: { $in: [null, ''] } },
          {
            $set: {
              rappidexSyncRequested: false,
              rappidexReleaseRequested: false,
              rappidexCancelRequested: false,
              ...(local&&{logisticsOwner:'UNRESOLVED'}),
              rappidexSyncStatus: local?'OWN_PENDING':['OWN','MANUAL','DETACHED','WAITING_ACCEPTANCE','PENDING'].includes(reason)?'REFUSED':reason,
              courierDue:new Date(),
              rappidexSyncError: response.message || '',
              rappidexLastUpdateAt: new Date(),
            },
          },
        );
        const fresh=await this.orders.findById(order._id).lean();
        if(fresh)this.gateway.publishOrderUpdated(String(fresh.restaurantId),fresh.customerId?.toString(),fresh);
        this.logger.log(
          `Menu Flow -> Rappidex ignorado order=${order.orderNumber || order._id} reason=${reason}`,
        );
        return;
      }

      const deliveryId = String(response?.delivery?.id || '').trim();
      if (!deliveryId) throw new Error('A Rappidex não retornou o identificador da entrega.');

      const linked = await this.orders.updateOne(
        { _id: order._id, rappidexSyncStatus: { $ne: 'CANCELLED' }, rappidexDeliveryId: { $in: [null, ''] } },
        {
          $set: {
            rappidexSyncRequested: false,
            rappidexDeliveryId: deliveryId,
            rappidexStatus: response?.delivery?.status || 'AGUARDANDO_LIBERACAO',
            rappidexStatusLabel:
              RAPPIDEX_STATUS_LABELS[response?.delivery?.status || 'AGUARDANDO_LIBERACAO'] ||
              response?.delivery?.status ||
              'Aguardando liberação',
            rappidexSyncedAt: new Date(),
            rappidexSyncStatus: 'SYNCED',courierDue:new Date(),
            rappidexSyncError: '',
          },
        },
      );
      if (!linked.matchedCount) {
        await this.orders.updateOne(
          { _id: order._id, rappidexSyncStatus: 'CANCELLED', rappidexDeliveryId: { $in: [null, ''] } },
          { $set: { rappidexDeliveryId: deliveryId, rappidexSyncedAt: new Date() } },
        );
      }

      this.logger.log(
        `Menu Flow -> Rappidex order=${order.orderNumber || order._id} deliveryId=${deliveryId}`,
      );
    } catch (error) {
      await this.markFailure(order._id, now, error instanceof Error ? error.message : String(error));
      throw error;
    }

    const fresh = await this.orders.findById(order._id).lean();
    if (!fresh) return;
    this.gateway.publishOrderUpdated(fresh.restaurantId.toString(), fresh.customerId?.toString(), fresh);
    if (fresh.rappidexCancelRequested || ['CANCELLED', 'REJECTED'].includes(fresh.status)) {
      await this.requestCancellation(orderId);
    } else if (fresh.rappidexReleaseRequested || fresh.status === 'READY') {
      await this.requestRelease(orderId);
    }
  }

  private async requestRelease(orderId: string) {
    if (!Types.ObjectId.isValid(orderId)) return;
    const order = await this.orders.findById(orderId).lean();
    if (!order || order.fulfillment !== 'DELIVERY') return;
    if (order.rappidexDetachAfter || order.rappidexCancelRequested || ['COMPLETED', 'REJECTED', 'CANCELLED'].includes(order.status)) return;

    if (!order.rappidexDeliveryId) {
      if (order.rappidexSyncRequested || ['PENDING', 'FAILED'].includes(order.rappidexSyncStatus || '')) {
        await this.orders.updateOne(
          { _id: order._id, rappidexSyncStatus:{$in:['PENDING','FAILED']} },
          { $set: { rappidexReleaseRequested: true } },
        );
        if (order.rappidexSyncRequested) await this.syncOrder(orderId);
      }
      return;
    }

    if (order.rappidexStatus && order.rappidexStatus !== 'AGUARDANDO_LIBERACAO') {
      await this.orders.updateOne(
        { _id: order._id },
        { $set: { rappidexReleaseRequested: false } },
      );
      return;
    }

    const now = new Date();
    const nextAttemptAt = new Date(now.getTime() + rappidexRetryDelayMs(order.rappidexReleaseAttempts ?? 0));
    const claimed = await this.orders.updateOne(
      { _id: order._id, rappidexDeliveryId: order.rappidexDeliveryId, rappidexDetachAfter:null,
        status: { $in: ['READY', 'OUT_FOR_DELIVERY'] },
        rappidexCancelRequested: { $ne: true },
        rappidexStatus: { $in: [null, 'AGUARDANDO_LIBERACAO'] },
        $or: rappidexDue('rappidexReleaseNextAttemptAt', now) },
      { $set: { rappidexReleaseRequested: true, rappidexReleaseNextAttemptAt: nextAttemptAt, rappidexSyncError: '' },
        $inc: { rappidexReleaseAttempts: 1 } },
    );
    if (!claimed.matchedCount) return;

    try {
      const response = await this.requestDeliveryAction<RappidexReleaseResponse>(
        order,
        'release',
      );
      if (response?.found === false) throw new Error('Entrega não encontrada na Rappidex para liberação.');
      const nextStatus = response?.delivery?.status;
      // Do not overwrite an event that arrived while the HTTP release was in flight.
      await this.orders.updateOne(
        { _id: order._id },
        {
          $set: {
            rappidexReleaseRequested: false,
            rappidexSyncError: '',
          },
        },
      );
      // Only the free status is safe as a provisional response; assigned/terminal statuses are delivered by webhook.
      if (nextStatus === 'PENDENTE') {
        await this.orders.updateOne(
          { _id: order._id, rappidexStatus: 'AGUARDANDO_LIBERACAO' },
          { $set: { rappidexStatus: nextStatus, rappidexStatusLabel: RAPPIDEX_STATUS_LABELS[nextStatus] } },
        );
      }
      const fresh = await this.orders.findById(order._id).lean();
      if (fresh) this.gateway.publishOrderUpdated(fresh.restaurantId.toString(), fresh.customerId?.toString(), fresh);
    } catch (error) {
      await this.orders.updateOne(
        { _id: order._id, rappidexReleaseRequested: true, rappidexCancelRequested: { $ne: true }, rappidexReleaseNextAttemptAt: nextAttemptAt },
        {
          $set: {
            rappidexSyncError: (error instanceof Error ? error.message : String(error)).slice(0, 1000),
          },
        },
      );
      throw error;
    }
  }

  private async requestCancellation(orderId: string, retryOnFailure = true, readyAt?: Date) {
    if (!Types.ObjectId.isValid(orderId)) return;
    const order = await this.orders.findById(orderId).lean();
    if (!order || order.fulfillment !== 'DELIVERY') return;

    if (
      order.rappidexSyncStatus === 'CANCELLED' ||
      ['CANCELADO', 'FINALIZADO'].includes(order.rappidexStatus ?? '')
    ) {
      await this.orders.updateOne(
        { _id: order._id },
        {
          $set: {
            rappidexSyncRequested: false,
            rappidexReleaseRequested: false,
            rappidexCancelRequested: false,
          },
          $unset: { rappidexCancelNextAttemptAt: 1 },
        },
      );
      if (order.rappidexStatus === 'FINALIZADO')
        throw new ConflictException('A entrega já foi finalizada na Rappidex e não pode ser cancelada pelo Menu Flow.');
      return;
    }

    const creationMayHaveReachedRappidex = Boolean(order.rappidexLastAttemptAt) &&
      ['PENDING', 'FAILED', 'CANCEL_PENDING'].includes(order.rappidexSyncStatus ?? '');
    if (!order.rappidexDeliveryId && order.rappidexSyncStatus !== 'SYNCED' && !creationMayHaveReachedRappidex) {
      await this.orders.updateOne(
        { _id: order._id },
        {
          $set: {
            rappidexSyncRequested: false,
            rappidexReleaseRequested: false,
            rappidexCancelRequested: false,
          },
        },
      );
      return;
    }

    const attemptAt = new Date();
    const delayMinutes = Math.min(30, 2 ** Math.min(order.rappidexCancelAttempts ?? 0, 5));
    const nextAttemptAt = new Date(attemptAt.getTime() + delayMinutes * 60_000);
    const cancellation = await this.orders.updateOne(
      {
        _id: order._id,
        rappidexStatus: { $nin: ['CANCELADO', 'FINALIZADO'] },
        rappidexSyncStatus: { $ne: 'CANCELLED' },
        ...(readyAt ? {
          rappidexCancelRequested: true,
          $or: rappidexDue('rappidexCancelNextAttemptAt', readyAt),
        } : {
          $or: [
            { rappidexCancelRequested: { $ne: true } },
            ...rappidexDue('rappidexCancelNextAttemptAt', attemptAt),
          ],
        }),
      },
      {
        $inc: { rappidexCancelAttempts: 1 },
        $set: {
          rappidexSyncRequested: false,
          rappidexReleaseRequested: false,
          rappidexCancelRequested: true,
          rappidexSyncStatus: 'CANCEL_PENDING',
          rappidexCancelNextAttemptAt: nextAttemptAt,
        },
      },
    );
    if (!cancellation.matchedCount) {
      // An interactive cancellation must not report success while another worker
      // still owns the remote request. The caller may only commit CANCELLED after
      // a confirmed response; background jobs can simply leave the durable retry.
      if (!retryOnFailure) throw new ConflictException('O cancelamento da entrega está em andamento. Aguarde a confirmação antes de tentar novamente.');
      return;
    }
    const cancellationAttempt = {
      _id: order._id,
      rappidexCancelRequested: true,
      rappidexCancelNextAttemptAt: nextAttemptAt,
      rappidexSyncStatus: { $ne: 'CANCELLED' },
      rappidexStatus: { $nin: ['CANCELADO', 'FINALIZADO'] },
    };

    try {
      const response = await this.requestDeliveryAction<RappidexCancelResponse>(
        order,
        'cancel',
      );
      const responseStatus = String(response?.status || '').trim();

      if (response?.locked) {
        // A webhook can overtake this HTTP response. Only apply the response's
        // provisional status when the snapshot used for the request is unchanged.
        // In particular a late ACAMINHO response cannot undo FINALIZADO/COLETADO.
        if (RAPPIDEX_ASSIGNED_STATUSES.has(responseStatus) &&
            RAPPIDEX_STATUS_RANK[responseStatus] >= (RAPPIDEX_STATUS_RANK[order.rappidexStatus ?? ''] ?? -1)) {
          await this.orders.updateOne(
            { ...cancellationAttempt,
              rappidexStatus: order.rappidexStatus ?? null,
              rappidexLastUpdateAt: order.rappidexLastUpdateAt ?? null },
            { $set: {
              rappidexStatus: responseStatus,
              rappidexStatusLabel: RAPPIDEX_STATUS_LABELS[responseStatus],
              // Only webhooks supply an authoritative remote event timestamp.
            } },
          );
        }
        await this.orders.updateOne(
          cancellationAttempt,
          {
            $set: {
              rappidexCancelRequested: false,
              rappidexSyncStatus: 'SYNCED',
              rappidexSyncError:
                'A entrega já foi assumida por um motoboy e não pode mais ser cancelada pelo Menu Flow.',
            },
            $unset: { rappidexCancelNextAttemptAt: 1 },
          },
        );
        throw new ConflictException(
          'A entrega já foi assumida por um motoboy. O cancelamento deve ser feito pela Rappidex.',
        );
      }

      if (response?.finished) {
        const message = 'A entrega já foi finalizada na Rappidex e não pode ser cancelada pelo Menu Flow.';
        await this.orders.updateOne(
          cancellationAttempt,
          {
            $set: {
              rappidexCancelRequested: false, rappidexSyncStatus: 'SYNCED',
              rappidexStatus: 'FINALIZADO', rappidexStatusLabel: RAPPIDEX_STATUS_LABELS.FINALIZADO,
              rappidexSyncError: message,
            },
            $unset: { rappidexCancelNextAttemptAt: 1 },
          },
        );
        throw new ConflictException(message);
      }

      const remoteCancelled =
        response?.cancelled === true || responseStatus === 'CANCELADO';
      if (!remoteCancelled) {
        throw new Error(
          response?.found === false
            ? 'A entrega vinculada ao pedido não foi encontrada na Rappidex.'
            : 'A Rappidex não confirmou o cancelamento da entrega.',
        );
      }

      const cancelled = await this.orders.updateOne(
        cancellationAttempt,
        {
          $set: {
            rappidexSyncRequested: false,
            rappidexReleaseRequested: false,
            rappidexCancelRequested: false,
            rappidexSyncStatus: 'CANCELLED',
            rappidexSyncError: '',
            rappidexStatus: 'CANCELADO',
            rappidexStatusLabel: RAPPIDEX_STATUS_LABELS.CANCELADO,
            // Preserve the webhook cursor: HTTP receipt time is not remote event time.
          },
          $unset: { rappidexCancelNextAttemptAt: 1 },
        },
      );
      if (!cancelled.matchedCount && !retryOnFailure) {
        // A stale HTTP response cannot authorize the caller's local CANCELLED
        // write. Only another already-confirmed cancellation is equivalent.
        const fresh = await this.orders.findById(order._id).lean();
        const confirmed = fresh && fresh.rappidexStatus !== 'FINALIZADO' &&
          (fresh.rappidexSyncStatus === 'CANCELLED' || fresh.rappidexStatus === 'CANCELADO');
        if (!confirmed) throw new ConflictException('O estado da entrega mudou durante o cancelamento. Atualize o pedido antes de tentar novamente.');
      }
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      await this.orders.updateOne(
        { _id: order._id, rappidexCancelRequested: true, rappidexCancelNextAttemptAt: nextAttemptAt },
        {
          $set: {
            rappidexCancelRequested: retryOnFailure,
            rappidexSyncStatus: retryOnFailure
              ? 'CANCEL_PENDING'
              : order.rappidexSyncStatus || 'SYNCED',
            rappidexSyncError: (error instanceof Error ? error.message : String(error)).slice(0, 1000),
          },
          ...(!retryOnFailure ? { $unset: { rappidexCancelNextAttemptAt: 1 } } : {}),
        },
      );
      throw error;
    }
  }

  /**
   * As versoes da integracao Rappidex ja usaram tanto o ID remoto da entrega
   * quanto o ID do pedido Menu Flow na rota. Tentamos primeiro o ID remoto
   * (fonte autoritativa) e fazemos fallback para o ID do pedido quando a API
   * responder que nao encontrou o registro. Assim release/cancel continuam
   * compativeis e um `found: false` nunca e tratado como sucesso silencioso.
   */
  private async requestDeliveryAction<T extends { found?: boolean }>(
    order: any,
    action: 'release' | 'cancel',
  ): Promise<T> {
    const identifiers = [
      String(order.rappidexDeliveryId || '').trim(),
      order._id.toString(),
    ].filter((value, index, values) => value && values.indexOf(value) === index);

    let lastResponse: T | undefined;
    let lastError: unknown;

    for (let index = 0; index < identifiers.length; index += 1) {
      const identifier = identifiers[index];
      const hasFallback = index < identifiers.length - 1;
      try {
        const response = await this.request<T>(
          `/integrations/menuflow/deliveries/${encodeURIComponent(identifier)}/${action}`,
          { method: 'POST' },
        );
        lastResponse = response;
        if (response?.found === false && hasFallback) continue;
        return response;
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        if (hasFallback && /(?:404|nao encontr|não encontr|not found)/i.test(message)) {
          continue;
        }
        throw error;
      }
    }

    if (lastResponse?.found === false) {
      throw new Error(
        `A entrega vinculada ao pedido não foi encontrada na Rappidex para ${action === 'cancel' ? 'cancelamento' : 'liberação'}.`,
      );
    }
    if (lastResponse) return lastResponse;
    throw lastError instanceof Error
      ? lastError
      : new Error('A Rappidex não respondeu à operação solicitada.');
  }

  // A local order and a delivery are different records. The partner's
  // cancel endpoint compares status and empty courier fields atomically.
  async detachUnassigned(orderId:Types.ObjectId){
    const lease=new Date(Date.now()+60000);
    const order=await this.orders.findOneAndUpdate({
      _id:orderId,rappidexDetachAfter:{$lte:new Date()},rappidexCancelRequested:{$ne:true},
      status:{$in:['ACCEPTED','PREPARING','READY']},rappidexStatus:{$in:['AGUARDANDO_LIBERACAO','PENDENTE']},
      rappidexDeliveryId:{$type:'string',$ne:''},
    },{$set:{rappidexDetachAfter:lease},$inc:{__v:1}},{new:true}).lean();
    if(!order)return;
    const key={_id:orderId,restaurantId:order.restaurantId,rappidexDetachAfter:lease,rappidexDeliveryId:order.rappidexDeliveryId,
      rappidexStatus:{$in:['AGUARDANDO_LIBERACAO','PENDENTE']}};
    try{
      const receipt=await this.requestDeliveryAction<RappidexCancelResponse>(order,'cancel');
      if(receipt.found===true && receipt.locked && this.isDeliveryAssignedStatus(receipt.status)){
        await this.orders.updateOne(key,{$unset:{rappidexDetachAfter:1},$inc:{__v:1},$set:{rappidexSyncError:'Entrega assumida na Rappidex. Aguardando evento.'}});
        return;
      }
      if(receipt.found!==true||receipt.cancelled!==true||receipt.deliveryId!==order.rappidexDeliveryId||receipt.locked||receipt.finished)throw new Error();
      await this.orders.updateOne(key,{$set:{rappidexDetachedId:receipt.deliveryId,logisticsOwner:'UNRESOLVED',rappidexSyncStatus:'DETACHED',courierDue:new Date(),
        rappidexSyncRequested:false,rappidexReleaseRequested:false,rappidexSyncError:''},$inc:{__v:1},
        $unset:{rappidexDetachAfter:1,rappidexDeliveryId:1,rappidexStatus:1,rappidexStatusLabel:1,rappidexMotoboyName:1,rappidexMotoboyPhone:1}});
    }catch{
      await this.orders.updateOne(key,{$set:{rappidexSyncError:'Desvinculação sem confirmação. A entrega permanece na Rappidex.'}});
    }
  }

  private async retryPending() {
    if (this.retryRunning) return;
    this.retryRunning = true;
    try {
      const readyAt = new Date();
      const live = ['ACCEPTED', 'PREPARING', 'READY'];
      // Repair legacy orders that were accepted just before a restart. NOT_LINKED and
      // other explicit remote refusals are not reset to PENDING.
      const recoverable = ['ACCEPTED', 'PREPARING', 'READY'];
      const oldNoLink=automaticRouting()?['WAITING_ACCEPTANCE','NOT_LINKED','INTEGRATION_DISABLED']:['WAITING_ACCEPTANCE'];
      const unqueued = await this.orders.find({
        fulfillment: 'DELIVERY', status: { $in: recoverable },
        rappidexDeliveryId: { $in: [null, ''] }, rappidexSyncRequested: { $ne: true },
        rappidexCancelRequested: { $ne: true }, logisticsOwner:{$in:[null,'RAPPIDEX']}, courierStage:null, rappidexStatus:null, rappidexSyncStatus:{$in:oldNoLink},
      }).select('_id').sort({ createdAt: 1, _id: 1 }).limit(20).lean();
      if (unqueued.length) await this.orders.updateMany({
        _id: { $in: unqueued.map(order => order._id) }, fulfillment: 'DELIVERY', status: { $in: recoverable },
        rappidexDeliveryId: { $in: [null, ''] }, rappidexSyncRequested: { $ne: true },
        rappidexCancelRequested: { $ne: true }, logisticsOwner:{$in:[null,'RAPPIDEX']}, courierStage:null, rappidexStatus:null, rappidexSyncStatus:{$in:oldNoLink},
      }, { $set: { rappidexSyncRequested: true, rappidexSyncStatus: 'PENDING', rappidexSyncNextAttemptAt: readyAt }, $inc: { __v: 1 } });

      const [cancellations, releases, creations] = await Promise.all([
        this.orders.find({
          rappidexCancelRequested: true,
          $or: rappidexDue('rappidexCancelNextAttemptAt', readyAt),
        }).select('_id').sort({ rappidexCancelNextAttemptAt: 1, createdAt: 1, _id: 1 }).limit(20).lean(),
        this.orders.find({
          fulfillment: 'DELIVERY', status: { $in: ['READY', 'OUT_FOR_DELIVERY'] },
          rappidexDetachAfter:null, rappidexDeliveryId: { $exists: true, $nin: [null, ''] },
          rappidexCancelRequested: { $ne: true },
          $and: [
            { $or: [{ rappidexReleaseRequested: true }, { status: 'READY', rappidexStatus: 'AGUARDANDO_LIBERACAO' }] },
            { $or: rappidexDue('rappidexReleaseNextAttemptAt', readyAt) },
          ],
        }).select('_id').sort({ rappidexReleaseNextAttemptAt: 1, createdAt: 1, _id: 1 }).limit(20).lean(),
        this.orders.find({
          rappidexSyncRequested: true, logisticsOwner: {$in:[null,'RAPPIDEX']}, courierStage:null, fulfillment: 'DELIVERY', status: { $in: live },
          rappidexCancelRequested: { $ne: true }, rappidexSyncStatus: { $in: [null, 'PENDING', 'FAILED'] },
          $or: rappidexDue('rappidexSyncNextAttemptAt', readyAt),
          $and: [{ $or: [{ rappidexLastAttemptAt: null }, { rappidexLastAttemptAt: { $lt: new Date(readyAt.getTime() - 20_000) } }] }],
        }).select('_id').sort({ rappidexSyncNextAttemptAt: 1, createdAt: 1, _id: 1 }).limit(20).lean(),
      ]);
      // Distinct operations have independent quotas; each remote call is leased in MongoDB.
      await Promise.allSettled(cancellations.map(item => this.requestCancellation(item._id.toString(), true, readyAt)));
      await Promise.allSettled(creations.map(item => this.syncOrder(item._id.toString())));
      await Promise.allSettled(releases.map(item => this.requestRelease(item._id.toString())));
    } catch (error) {
      this.logger.warn(`Fila Rappidex: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.retryRunning = false;
    }
  }

  private async markFailure(orderId: Types.ObjectId, attemptAt: Date, message: string) {
    await this.orders.updateOne(
      { _id: orderId, rappidexSyncRequested: true, rappidexCancelRequested: { $ne: true }, rappidexLastAttemptAt: attemptAt },
      {
        $set: {
          rappidexSyncStatus: 'FAILED',
          rappidexSyncError: String(message).slice(0, 1000),
        },
      },
    );
  }

  private async request<T = unknown>(path: string, init: RequestInit): Promise<T> {
    const rawBase = String(this.config.get<string>('RAPPIDEX_API_URL') || '').trim();
    const secret = String(this.config.get<string>('RAPPIDEX_INTEGRATION_SECRET') || '').trim();
    if (!rawBase || !secret) {
      throw new Error('RAPPIDEX_API_URL e RAPPIDEX_INTEGRATION_SECRET precisam estar configurados no backend do Menu Flow.');
    }

    const cleanBase = rawBase.replace(/\/+$/, '');
    const base = cleanBase.endsWith('/api') ? cleanBase : `${cleanBase}/api`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(`${base}${path}`, {
        ...init,
        redirect:'error',signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${secret}`,
          ...(init.headers || {}),
        },
      });
      const text = await response.text();
      let body: any = null;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
      if (!response.ok) {
        const detail = body?.message || body?.error || text || `HTTP ${response.status}`;
        throw new Error(`Rappidex respondeu ${response.status}: ${Array.isArray(detail) ? detail.join(', ') : detail}`);
      }
      return body as T;
    } finally {
      clearTimeout(timeout);
    }
  }
}
