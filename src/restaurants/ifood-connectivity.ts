import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { IFOOD_UUID, Restaurant } from '../common/schemas';
import { eventMode, IfoodOrders, pdvConfigured } from './ifood-orders';
import { IfoodWebhookEvent } from './ifood-webhook';
import type { MerchantStatus } from './ifood-merchant-status';

@Injectable()
export class IfoodConnectivity {
  constructor(
    @InjectModel(Restaurant.name) private readonly stores: Model<Restaurant>,
    @InjectModel(IfoodWebhookEvent.name) private readonly events: Model<IfoodWebhookEvent>,
    private readonly orders: IfoodOrders,
  ) {}

  async check(restaurantId: string) {
    if (typeof restaurantId !== 'string' || !/^[a-f0-9]{24}$/i.test(restaurantId)) throw new NotFoundException();
    const store = await this.stores.findOne({ _id: restaurantId, blocked: false })
      .select('name tradeName ifoodStoreName ifoodWidgetMerchantId ifoodPdvSince ifoodRevision').lean();
    if (!store) throw new NotFoundException('Estabelecimento indisponível.');
    const merchantId = store.ifoodWidgetMerchantId;
    const linked = typeof merchantId === 'string' && IFOOD_UUID.test(merchantId);
    const enabled = linked && !!store.ifoodPdvSince;
    const configured = pdvConfigured();
    const mode = eventMode();
    const base = {
      restaurantId: String(store._id), restaurantName: store.tradeName || store.name,
      storeName: linked ? store.ifoodStoreName || null : null, merchantId: linked ? merchantId : null,
      enabled, configured, mode: mode === 'webhook' || mode === 'polling' ? mode : 'invalid',
    };
    const notChecked: MerchantStatus = { oauth: 'not_checked', access: 'not_checked', operations: [] };
    if (!enabled || !configured || !merchantId || !store.ifoodPdvSince) {
      return { ...base, ...notChecked, checkedAt: new Date().toISOString(), webhook: null };
    }
    const scope = { restaurantId: new Types.ObjectId(restaurantId), merchantId, since: store.ifoodPdvSince };
    const [status, webhook] = await Promise.all([
      this.orders.inspectMerchant(merchantId),
      mode === 'webhook' ? this.webhookHistory(scope) : Promise.resolve(null),
    ]);
    // The binding may have changed while awaiting the external API.
    if (!await this.stores.exists({ _id: store._id, blocked: false, ifoodWidgetMerchantId: merchantId,
      ifoodPdvSince: store.ifoodPdvSince, ifoodRevision: store.ifoodRevision ?? { $exists: false } })) {
      throw new ConflictException('O vínculo do iFood mudou. Atualize a página e tente novamente.');
    }
    return { ...base, ...status, webhook, checkedAt: new Date().toISOString() };
  }

  private async webhookHistory(scope: { restaurantId: Types.ObjectId; merchantId: string; since: Date }) {
    try {
      const [last, failed] = await Promise.all([
        this.events.findOne(scope).sort({ eventAt: -1 }).select('eventAt -_id').lean(),
        this.events.find({ ...scope, failedAt: { $type: 'date' } }).sort({ failedAt: -1 })
          .limit(5).select('failedAt attempts -_id').lean(),
      ]);
      return { available: true, lastEventAt: last?.eventAt ?? null,
        failures: failed.map(event => ({ failedAt: event.failedAt, attempts: event.attempts })) };
    } catch {
      // A local history error must not be reported as an iFood connection failure.
      return { available: false, lastEventAt: null, failures: [] };
    }
  }
}
