import { ifoodSigningKey, sharedIfoodApplication } from './ifood-application-mode';
import { IfoodLogisticsOperational } from './ifood-logistics-operational';
import { IfoodLogisticsClient } from './ifood-logistics-client';
import { IfoodLogisticsSessions } from './ifood-logistics-sessions';
import { IfoodLogisticsTrial } from './ifood-logistics-trial';
import { acceptedEvents, logisticsConfigured } from './ifood-logistics-trial-policy';
import { consumeEnvelope } from './ifood-envelope';
import {
  BadRequestException, Controller, Get, Header, Headers, HttpCode, Injectable, Logger, OnModuleDestroy, OnModuleInit,
  Post, Req, Res, ServiceUnavailableException, UnauthorizedException,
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

// How long an exhausted webhook event may keep being reopened for reprocessing.
const REOPEN_WINDOW_MS = 6 * 3600000;

@Injectable()
export class IfoodWebhook implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(IfoodWebhook.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private sharedTimer?:NodeJS.Timeout;
  private sharedPolling=false;

  constructor(
    @InjectModel(Restaurant.name) private readonly stores: Model<Restaurant>,
    @InjectModel(IfoodWebhookEvent.name) private readonly events: Model<IfoodWebhookEvent>,
    private readonly orders: IfoodOrders,
    private readonly operational:IfoodLogisticsOperational,
    private readonly logisticsClient:IfoodLogisticsClient,
    private readonly sessions:IfoodLogisticsSessions,
    private readonly trial:IfoodLogisticsTrial,
  ) {}

  onModuleInit() {
    if (!pdvConfigured()) return;
    // Drain already acknowledged work even if the installation returns to polling.
    const tick = () => void this.drain().catch(() => this.log.warn('Falha ao processar a fila do webhook iFood.'));
    this.timer = setInterval(tick, eventMode() === 'webhook'||sharedIfoodApplication() ? 2000 : 60000);
    this.timer.unref();
    tick();
    if(sharedIfoodApplication()&&eventMode()==='polling'){
      this.sharedTimer=setInterval(()=>void this.pollShared().catch(()=>this.log.warn('Polling iFood compartilhado adiado.')),30000);
      this.sharedTimer.unref();
    }
  }
  onModuleDestroy() { clearInterval(this.timer);clearInterval(this.sharedTimer); }

  async accept(body: unknown,reportPersistence=false) {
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
    if(reportPersistence)return {persisted:true as const};
  }

  // Both module inboxes must be persisted before returning success or ACK.
  // The projection keeps its existing unique merchant/order identity.
  async acceptShared(body:unknown,source:'WEBHOOK'|'POLLING'='WEBHOOK'){
    if(!sharedIfoodApplication()||!pdvConfigured()||!logisticsConfigured())throw new ServiceUnavailableException();
    if(!body||typeof body!=='object'||Array.isArray(body))throw new BadRequestException();
    const event=body as Record<string,unknown>;
    if(event.code==='KEEPALIVE'||event.fullCode==='KEEPALIVE')return this.accept(body);
    if(typeof event.fullCode!=='string'||!event.fullCode)throw new BadRequestException();
    let persisted=false;
    if(supportedOrderCode(event.fullCode)){
      const pdv=await this.accept(body,true);
      persisted=!!(pdv&&'persisted' in pdv&&pdv.persisted);
    }
    if(acceptedEvents.has(event.fullCode)){
      const legacy=await this.sessions.active();
      if(legacy&&typeof event.merchantId==='string'&&event.merchantId.toLowerCase()===legacy.merchantId){
        // Historical sessions are webhook-only; do not ACK a polling event
        // unless a durable receipt can be proven.
        if(source==='POLLING')return;
        await this.trial.accept(body);
      }else{
        const logistics=await this.operational.accept(body,source);
        persisted=persisted||!!(logistics&&'persisted' in logistics&&logistics.persisted);
      }
    }
    if(source==='POLLING'&&persisted)return {persisted:true as const};
  }

  // Single consumer per shared application, partitioned by merchant. The
  // same merchant is never polled by separate PDV and Logistics workers.
  // PDV presence is enabled only for explicitly PDV-bound merchants.
  async pollShared(){
    if(this.sharedPolling||!sharedIfoodApplication()||!pdvConfigured()||!logisticsConfigured()||eventMode()!=='polling')return;
    this.sharedPolling=true;
    try{
      const candidates=await this.stores.find({blocked:false,ifoodWidgetMerchantId:{$type:'string'},
        $or:[{ifoodPdvSince:{$type:'date'}},{ifoodLogisticsMode:'TEST',ifoodLogisticsSince:{$type:'date'}}]})
        .select('+ifoodWidgetMerchantId +ifoodPdvSince +ifoodLogisticsMode +ifoodLogisticsSince +ifoodLogisticsMerchantId').lean();
      const pdv:string[]=[],logistics:string[]=[];
      for(const store of candidates){
        const merchant=store.ifoodWidgetMerchantId;
        if(!merchant||!IFOOD_UUID.test(merchant))continue;
        const hasPdv=!!store.ifoodPdvSince;
        const hasLogistics=store.ifoodLogisticsMode==='TEST'&&store.ifoodLogisticsMerchantId===merchant&&!!store.ifoodLogisticsSince;
        if(!hasPdv&&!hasLogistics)continue;
        const now=new Date();
        const claimed=await this.stores.updateOne({_id:store._id,blocked:false,ifoodWidgetMerchantId:merchant,
          ...(hasPdv?{ifoodPdvSince:store.ifoodPdvSince}:{ifoodPdvSince:null,ifoodLogisticsMode:'TEST',ifoodLogisticsMerchantId:merchant,ifoodLogisticsSince:store.ifoodLogisticsSince}),
          $or:[{ifoodPollAfter:null},{ifoodPollAfter:{$lte:now}}]},
          {$set:{ifoodPollAfter:new Date(+now+30000)}},{timestamps:false});
        if(claimed.modifiedCount)(hasPdv?pdv:logistics).push(merchant);
      }
      for(const [merchants,excludeHeartbeat] of [[pdv,false],[logistics,true]] as const){
        for(let i=0;i<merchants.length;i+=100){
          const batch=merchants.slice(i,i+100);
          try {
            const events=await this.logisticsClient.poll(batch,excludeHeartbeat);
            const ack=new Set<string>();
            for(const event of events){
              if(typeof event?.id!=='string'||!IFOOD_UUID.test(event.id)||typeof event?.merchantId!=='string'||!batch.includes(event.merchantId.toLowerCase()))continue;
              try{
                const result=await this.acceptShared(event,'POLLING');
                if(result&&'persisted' in result&&result.persisted)ack.add(event.id);
              }catch{this.log.warn('Evento compartilhado não persistido. ACK retido.');}
            }
            if(ack.size)await this.logisticsClient.acknowledge([...ack]);
          } catch {
            this.log.warn({event:'ifood.shared_poll.batch_failed',batch:i/100,count:batch.length,excludeHeartbeat});
          }
        }
      }
    }finally{this.sharedPolling=false;}
  }

  async drain() {
    if (!pdvConfigured() || this.running) return;
    this.running = true;
    try {
      // Reopen exhausted work in small batches, including records left by
      // previous versions. Keep dead letters identifiable between attempts.
      // Only recent work is reopened. An event that cannot be projected (an order
      // placed before activation, one the order API no longer returns, ...) used to
      // be reopened every 15 minutes forever, because reopening also cleared its
      // expiry. That kept hitting the iFood order API and could trigger rate
      // limits shared with the delivery calls. Older records now age out through
      // the existing 7-day TTL.
      const recent=new Date(Date.now()-REOPEN_WINDOW_MS);
      const overdue=await this.events.find({nextAttemptAt:null,failedAt:{$lte:new Date(Date.now()-900000)},
        $or:[{receivedAt:{$gte:recent}},{receivedAt:null,eventAt:{$gte:recent}}]})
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
  constructor(private readonly webhook: IfoodWebhook,private readonly evidenceClient:IfoodLogisticsClient) {}

  @Get('webhook')
  @Header('Cache-Control', 'no-store')
  info() {
    return { message: 'Webhook iFood do Menu Flow. Acesse o iFood Developer e clique em Testar conexão para enviar um POST assinado.' };
  }

  @Post('webhook')
  @HttpCode(202)
  @SkipThrottle()
  async receive(@Req() req: { rawBody?: Buffer; body: unknown }, @Headers('x-ifood-signature') signature: string|undefined,
    @Res() response:{status:(code:number)=>{end:()=>unknown;json:(value:unknown)=>unknown}}) {
    const started=Date.now();
    if (!pdvConfigured() || eventMode() !== 'webhook') throw new ServiceUnavailableException();
    if (!req.rawBody || !signature || !/^[a-f0-9]{64}$/i.test(signature)) throw new UnauthorizedException();
    // If a dedicated signing key is set, never also accept the OAuth secret.
    const signingKey = ifoodSigningKey('PDV');
    const mac = createHmac('sha256', signingKey).update(req.rawBody).digest();
    if (!timingSafeEqual(mac, Buffer.from(signature, 'hex'))) throw new UnauthorizedException();
    try {
      const shared=sharedIfoodApplication();
      const result=await consumeEnvelope(req.body,event=>shared?this.webhook.acceptShared(event):this.webhook.accept(event));
      // Set the actual transport status after durable writes. Standalone
      // PDV retains its established 202 contract; shared Logistics uses 200.
      const reply=response.status(shared?200:202);
      const sent=result===undefined?reply.end():reply.json(result);
      if(shared)this.evidenceClient.recordWebhook('/integrations/ifood/webhook',started);
      return sent;
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw new ServiceUnavailableException();
    }
  }
}
