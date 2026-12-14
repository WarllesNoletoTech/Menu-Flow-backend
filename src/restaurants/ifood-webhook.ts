import { consumeEnvelope } from './ifood-envelope';
import {
  BadRequestException, Controller, Get, Header, Headers, HttpCode, Injectable, Logger, OnModuleDestroy, OnModuleInit,
  Post, Req, ServiceUnavailableException, UnauthorizedException,
} from '@nestjs/common';
import { InjectModel, Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SkipThrottle } from '@nestjs/throttler';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Model, Types } from 'mongoose';
import { IFOOD_UUID, Restaurant } from '../common/schemas';
import { eventMode, IfoodOrders, isOrderEvent, pdvConfigured, supportedOrderCode } from './ifood-orders';

// Store only the references needed to fetch a verified order, never the raw request.
@Schema()
export class IfoodWebhookEvent {
  @Prop({ required: true }) merchantId!: string;
  @Prop({ required: true }) eventId!: string;
  @Prop({ required: true }) orderId!: string;
  @Prop({ required: true }) eventAt!: Date;
  @Prop({ required: true }) fullCode!: string;
  @Prop({ required: true, type: Types.ObjectId }) restaurantId!: Types.ObjectId;
  @Prop({ required: true }) since!: Date;
  @Prop({ default: 0 }) attempts!: number;
  @Prop() nextAttemptAt?: Date;
  @Prop() expiresAt?: Date;
  @Prop() receivedAt?: Date;
  @Prop() projectedAt?: Date;
  @Prop() failedAt?: Date;
}
export const IfoodWebhookEventSchema = SchemaFactory.createForClass(IfoodWebhookEvent);
IfoodWebhookEventSchema.index({ merchantId: 1, eventId: 1 }, { unique: true });
IfoodWebhookEventSchema.index({ nextAttemptAt: 1 }, { sparse: true });
IfoodWebhookEventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

@Injectable()
export class IfoodWebhook implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(IfoodWebhook.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @InjectModel(Restaurant.name) private readonly stores: Model<Restaurant>,
    @InjectModel(IfoodWebhookEvent.name) private readonly events: Model<IfoodWebhookEvent>,
    private readonly orders: IfoodOrders,
  ) {}

  onModuleInit() {
    if (!pdvConfigured()) return;
    // Drain already acknowledged work even if the installation returns to polling.
    const tick = () => void this.drain().catch(() => this.log.warn('Falha ao processar a fila do webhook iFood.'));
    this.timer = setInterval(tick, eventMode() === 'webhook' ? 2000 : 60000);
    this.timer.unref();
    tick();
  }
  onModuleDestroy() { clearInterval(this.timer); }

  async accept(body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException();
    const event = body as Record<string, unknown>;
    if (event.code === 'KEEPALIVE' || event.fullCode === 'KEEPALIVE') {
      const ids = event.merchantIds ?? (event.metadata as { merchantIds?: unknown } | undefined)?.merchantIds;
      // Global presence has no list. Only explicitly requested merchants may be disclosed.
      if (ids == null) return;
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !IFOOD_UUID.test(id))) {
        throw new BadRequestException();
      }
      if (!ids.length) return { merchantIds: [] };
      const merchantIds = await this.stores.distinct('ifoodWidgetMerchantId', {
        blocked: false, ifoodPdvSince: { $type: 'date' }, ifoodWidgetMerchantId: { $in: ids.map(id => id.toLowerCase()) },
      });
      return { merchantIds };
    }
    if (typeof event.fullCode !== 'string' || !event.fullCode) throw new BadRequestException();
    if (!supportedOrderCode(event.fullCode)) return;
    if (!isOrderEvent(event)) throw new BadRequestException();
    const merchantId = event.merchantId.toLowerCase();
    const eventAt = new Date(event.createdAt);
    const store = await this.stores.findOne({
      blocked: false, ifoodWidgetMerchantId: merchantId, ifoodPdvSince: { $lte: eventAt },
    }).select('_id ifoodPdvSince').lean();
    if (!store?.ifoodPdvSince) return;

    const key = { merchantId, eventId: event.id.toLowerCase() };
    try {
      await this.events.updateOne(key, { $setOnInsert: {
        ...key, restaurantId: store._id, since: store.ifoodPdvSince, eventAt,receivedAt:new Date(),
        fullCode: event.fullCode, orderId: event.orderId.toLowerCase(), nextAttemptAt: new Date(),
      } }, { upsert: true });
    } catch (error) {
      if ((error as { code?: number }).code !== 11000 || !await this.events.exists(key)) throw error;
    }
    if(!await this.events.exists({...key,restaurantId:store._id,since:store.ifoodPdvSince,eventAt,
      fullCode:event.fullCode,orderId:event.orderId.toLowerCase()}))throw new BadRequestException('Evento divergente.');
  }

  async drain() {
    if (!pdvConfigured() || this.running) return;
    this.running = true;
    try {
      // Reopen exhausted work in small batches, including records left by
      // previous versions. Keep dead letters identifiable between attempts.
      const overdue=await this.events.find({nextAttemptAt:null,failedAt:{$lte:new Date(Date.now()-900000)}})
        .select('_id').limit(10).lean();
      if(overdue.length)await this.events.updateMany({_id:{$in:overdue.map(e=>e._id)},nextAttemptAt:null,failedAt:{$exists:true}},
        {$set:{nextAttemptAt:new Date(),attempts:0},$unset:{expiresAt:1}});
      for (let i = 0; i < 25; i++) {
        // An atomic lease lets another dyno resume after a restart.
        const job = await this.events.findOneAndUpdate({ nextAttemptAt: { $lte: new Date() } }, {
          $set: { nextAttemptAt: new Date(Date.now() + 60000) }, $inc: { attempts: 1 },
        }, { sort: { nextAttemptAt: 1 }, new: true }).lean();
        if (!job) return;
        const store = { _id: job.restaurantId, ifoodWidgetMerchantId: job.merchantId, ifoodPdvSince: job.since };
        let done = false;
        try {
          done = !await this.stores.exists({ ...store, blocked: false }) || await this.orders.receive(store, {
            id: job.eventId, merchantId: job.merchantId, orderId: job.orderId,
            fullCode: job.fullCode, createdAt: job.eventAt.toISOString(),
          });
        } catch { /* Temporary OAuth, order API or database failure. */ }
        const retry = !done&&job.attempts<10;
        if(done&&job.receivedAt)this.log.log({event:'ifood.pdv.projection',elapsedMs:Date.now()-job.receivedAt.getTime(),attempt:job.attempts});
        if (!done && job.attempts%10===0) this.log.warn({ event: 'ifood.webhook.exhausted', jobId: String(job._id), attempts: job.attempts });
        await this.events.updateOne({ _id: job._id, attempts: job.attempts }, retry
          ? { $set: { failedAt:new Date(), nextAttemptAt: new Date(Date.now() + Math.min(300000, 2000 * 2 ** Math.min(job.attempts,8))) } }
          : { $unset: { nextAttemptAt: 1,...(done&&{failedAt:1}) }, $set: { ...(done?{projectedAt:new Date()}:{failedAt:new Date()}),expiresAt: new Date(Date.now() + 7 * 86400000) } });
      }
    } finally { this.running = false; }
  }
}

@Controller('integrations/ifood')
export class IfoodWebhookController {
  constructor(private readonly webhook: IfoodWebhook) {}

  @Get('webhook')
  @Header('Cache-Control', 'no-store')
  info() {
    return { message: 'Webhook iFood do Menu Flow. Acesse o iFood Developer e clique em Testar conexão para enviar um POST assinado.' };
  }

  @Post('webhook')
  @HttpCode(202)
  @SkipThrottle()
  async receive(@Req() req: { rawBody?: Buffer; body: unknown }, @Headers('x-ifood-signature') signature?: string) {
    if (!pdvConfigured() || eventMode() !== 'webhook') throw new ServiceUnavailableException();
    if (!req.rawBody || !signature || !/^[a-f0-9]{64}$/i.test(signature)) throw new UnauthorizedException();
    // If a dedicated signing key is set, never also accept the OAuth secret.
    const signingKey = process.env.IFOOD_WEBHOOK_SECRET?.trim() || process.env.IFOOD_CLIENT_SECRET!.trim();
    const mac = createHmac('sha256', signingKey).update(req.rawBody).digest();
    if (!timingSafeEqual(mac, Buffer.from(signature, 'hex'))) throw new UnauthorizedException();
    try {
      return await consumeEnvelope(req.body,event=>this.webhook.accept(event));
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw new ServiceUnavailableException();
    }
  }
}
