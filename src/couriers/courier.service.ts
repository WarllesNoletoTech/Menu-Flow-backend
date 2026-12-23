import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { ClientSession, Connection, Model, Types } from 'mongoose';
import { randomInt,randomUUID } from 'node:crypto';
import { BillingPlan, Order, Restaurant, RestaurantSettings, User } from '../common/schemas';
import { Role } from '../common/roles';
import { OptionalIndexReadiness } from '../common/optional-index-readiness';
import { safeDeliveryMap } from '../common/delivery-map';
import { zonedDateRange } from '../common/date-range';
import { renderCourierPdf } from '../billing/billing-pdf';
import { effectiveRevenuePlan } from '../billing/billing-plan-selection';
import { OrdersGateway } from '../orders/orders.gateway';
import { OrdersService } from '../orders/orders.service';
import { IfoodOrder, IfoodOrders, canManage, pdvConfigured } from '../restaurants/ifood-orders';
import { statuses } from '../restaurants/ifood-actions';
import { IfoodLogisticsOperational } from '../restaurants/ifood-logistics-operational';
import { IfoodLogisticsClient,LogisticsHttpError } from '../restaurants/ifood-logistics-client';
import { confirmed,confirmations,logisticsConfigured,deliveryCodeError,verificationRejected,verifiedCode } from '../restaurants/ifood-logistics-trial-policy';
import { channelFor,nextOperation,stageAfter,canFinishOfficially,canReconcileFinalVerification,exactDetails,officialTerminal } from '../restaurants/ifood-logistics-operational-policy';
import { DETACHED, exclusiveWindow, hasRappidexTransport, isHomologationOrder, unclaimedIfoodRoute } from '../restaurants/ifood-logistics-policy';
import { NotificationsService } from '../notifications/notifications.service';
import { RappidexIntegrationService } from '../integrations/rappidex.service';
import { readBindings } from '../integrations/rappidex-binding';
import { RappidexArrivalNoticeService } from '../integrations/rappidex-arrival-notice.service';
import { dayKey, payout, remoteLocal, requirePrice, running, Stage, titles, Mode } from './policy';
import { Actor, Job, Entry, Event } from './records';
import { checkHandover, deliverySummary, handoverBlock, logisticsDriver, replacementRate } from './handover';
import type { CommandDto, ConfigDto, FilterDto } from './courier.controller';

type Id = Types.ObjectId;
type Shop = Restaurant & { _id: Id };
const id = (s: string) => {
  if (!/^[0-9a-f]{24}$/i.test(s)) throw new BadRequestException('Identificador inválido.');
  return new Types.ObjectId(s);
};
// User links exist as BSON ObjectId and legacy hex strings. $expr avoids
// schema casting both branches to a single type. Never match by driver alone.
const memberOf = (rid:Id) => ({$expr:{$in:['$restaurantId',[rid,String(rid)]]}});
const active = (j: Job) => running.some((s) => s === j.stage);
const courier = { role: Role.EMPLOYEE, employeePosition: 'COURIER' as const, deletedAt: null };
const conflict = () => new ConflictException('Entrega atualizada ou indisponível. Atualize a lista.');
const shopFields =
  'name tradeName phone address city state timezone logisticsMode ownAllowed autoRelease requireCode delayMinutes billingPlanMode billingPlanId +ifoodPdvSince +ifoodWidgetMerchantId +ifoodManagedMerchantId +courierConfigRevision +ifoodLogisticsMode +ifoodLogisticsMerchantId +ifoodLogisticsSince';
const runningStages = [...running];

@Injectable()
export class CourierService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(CourierService.name);
  private timer?: NodeJS.Timeout;
  private busy = false;
  private logisticsTimer?: NodeJS.Timeout;
  private logisticsBusy = false;
  private readonly logisticsIndex = new OptionalIndexReadiness(async () => {
    await this.jobs.createIndex({'logistics.pending.at':1},{sparse:true});
  }, () => this.log.error('Índice de recuperação Logistics indisponível; recuperação adiada.'));
  constructor(
    @InjectConnection() private db: Connection,
    @InjectModel(Order.name) private orders: Model<Order>,
    @InjectModel(IfoodOrder.name) private external: Model<IfoodOrder>,
    @InjectModel(User.name) private users: Model<User>,
    @InjectModel(Restaurant.name) private shops: Model<Restaurant>,
    @InjectModel(RestaurantSettings.name) private settings: Model<RestaurantSettings>,
    @InjectModel(BillingPlan.name) private plans: Model<BillingPlan>,
    private rappidex: RappidexIntegrationService,
    private orderService: OrdersService,
    private ifood: IfoodOrders,
    private gateway: OrdersGateway,
    private notices: NotificationsService,
    private whatsapp: RappidexArrivalNoticeService,
    private logistics:IfoodLogisticsOperational,
    private logisticsApi:IfoodLogisticsClient,
  ) {}
  private get jobs() {
    return this.db.db!.collection<Job>('courier_jobs');
  }
  private get entries() {
    return this.db.db!.collection<Entry>('courier_earnings');
  }
  private get events() {
    return this.db.db!.collection<Event>('courier_events');
  }

  async onModuleInit() {
    await Promise.all([
      this.jobs.createIndex({ restaurantId: 1, stage: 1, closed: -1 }),
      this.jobs.createIndex({ restaurantId: 1, driver: 1, stage: 1 }),
      this.jobs.createIndex({ delayAt: 1 }, { sparse: true }),
      this.jobs.createIndex({ restaurantId: 1, issueOpen: 1 }, { partialFilterExpression: { issueOpen: true } }),
      this.entries.createIndex({ key: 1 }, { unique: true }),
      this.entries.createIndex({ restaurantId: 1, at: -1 }),
      this.entries.createIndex({ restaurantId: 1, driver: 1, at: -1 }),
      this.events.createIndex({ restaurantId: 1, target: 1, at: -1 }),
      this.events.createIndex({ restaurantId: 1, users: 1, at: -1 }),
      this.events.createIndex({ due: 1 }, { sparse: true }),
    ]);
    this.timer = setInterval(
      () => void this.tick().catch(() => this.log.warn('Falha ao atualizar a fila de entregas próprias.')),
      3000,
    );
    this.timer.unref();
    // Recovery must not block normal orders, notifications or the core worker.
    if(logisticsConfigured()) {
      this.logisticsIndex.start();
      this.logisticsTimer = setInterval(() => void this.recoverLogistics(), 15000);
      this.logisticsTimer.unref();
    }
  }
  onModuleDestroy() {
    clearInterval(this.timer);
    clearInterval(this.logisticsTimer);
  }
  private async recoverLogistics(){
    if(this.logisticsBusy||!logisticsConfigured())return;
    this.logisticsBusy=true;
    try{
      this.logisticsIndex.start();
      if(!this.logisticsIndex.ready||!this.logistics.readyForRecovery())return;
      await this.drainLogisticsCommands();
      await this.recoverFinalVerifications();
    }catch{
      this.log.warn('Recuperação Logistics adiada; fila normal preservada.');
    }finally{
      this.logisticsBusy=false;
    }
  }
  private async shop(restaurantId: Id, session?: ClientSession) {
    const value = await this.shops
      .findOne({ _id: restaurantId, blocked: false })
      .select(shopFields)
      .session(session ?? null)
      .lean();
    if (!value) throw new NotFoundException('Loja indisponível.');
    return value;
  }
  private async config(store: Shop, session?: ClientSession) {
    let enabled = store.ownAllowed ?? undefined;
    if (enabled === undefined) {
      const plans = await this.plans
        .find({ active: true, $or: [{ isDefault: true }, { _id: store.billingPlanId ?? null }] })
        .session(session ?? null)
        .lean();
      const plan = effectiveRevenuePlan(
        {
          billingPlanMode: store.billingPlanMode,
          billingPlanId: plans.find((p) => p._id.equals(store.billingPlanId!)),
        },
        plans.find((p) => p.isDefault) ?? { tiers: [], ownAllowed: false },
      );
      enabled = plan.ownAllowed === true;
    }
    const legacy = !store.logisticsMode && await this.settings.collection.findOne(
      {restaurantId:{$in:[store._id,String(store._id)]},rappidexEnabled:true},{session,projection:{_id:1}});
    const chosen = store.logisticsMode ?? (legacy ? 'RAPPIDEX' : 'MANUAL');
    return {
      enabled,
      mode: chosen === 'OWN' && !enabled ? ('MANUAL' as const) : chosen,
      legacy: !store.logisticsMode,
      automatic:false,
      revision: store.courierConfigRevision ?? 0,
      autoRelease: store.autoRelease!==false,
      requireCode: !!store.requireCode,
      delayMinutes: store.delayMinutes ?? 45,
    };
  }
  private async audit(
    restaurantId: Id,
    target: Id,
    actor: string,
    action: string,
    from: string,
    to: string,
    session: ClientSession,
    text = '',
    users: string[] = [],
    merchant = false,
    details?: Event['details'],
  ) {
    const at = new Date();
    await this.events.insertOne(
      {
        _id: new Types.ObjectId(),
        restaurantId,
        target,
        actor,
        action,
        from,
        to,
        at,
        text,
        users,
        merchant,
        ...(details && { details }),
        ...(text ? { due: at } : {}),
      },
      { session },
    );
  }
  private async save(
    j: Job,
    from: string,
    actor: string,
    session: ClientSession,
    action: string = j.stage,
    previous?: Id,
    details?: Event['details'],
  ) {
    j.version++;
    await this.jobs.replaceOne({ _id: j._id, restaurantId: j.restaurantId }, j, { upsert: true, session });
    let users = j.driver ? [String(j.driver)] : [];
    if (previous)
      await this.audit(
        j.restaurantId,
        j._id,
        actor,
        'REPLACED',
        from,
        j.stage,
        session,
        '#' + j.number + ' • Entrega redistribuída',
        [String(previous)],
      );
    if (j.stage === 'FREE') {
      const rows = await this.users
        .find({ ...courier, ...memberOf(j.restaurantId), active: true, courierAvailable: true })
        .select('+courier +courierJobs')
        .session(session)
        .lean();
      users = rows
        .filter(
          (u) =>
            u.courier &&
            (u.courierJobs?.length ?? 0) < u.courier.limit &&
            (j.test||payout(u.courier, j.fee, j.neighborhood, j.manual) != null),
        )
        .map((u) => String(u._id));
    }
    const label =
      action === 'ISSUE' ? 'Problema informado pelo motoboy' :
      action === 'RESOLVE_ISSUE' ? 'Problema resolvido pela loja' :
      previous ? 'Entrega transferida a outro motoboy' :
      action === 'LATE' ? 'Entrega atrasada' : titles[j.stage];
    const text = '#' + j.number + ' • ' + label;
    await this.audit(
      j.restaurantId,
      j._id,
      actor,
      action,
      from,
      j.stage,
      session,
      text,
      users,
      !['FREE', 'WAITING', 'TRANSFERRED'].includes(j.stage),
      details,
    );
  }
  private async flag(restaurantId: Id, session: ClientSession) {
    await this.orders.updateMany(
      { restaurantId, fulfillment: 'DELIVERY', status: { $in: ['ACCEPTED', 'PREPARING', 'READY'] } },
      { $set: { courierDue: new Date() } },
      { session, timestamps: false },
    );
    await this.external.updateMany(
      { restaurantId, orderType: 'DELIVERY', deliveredBy: 'MERCHANT', status: statuses.READY_TO_PICKUP },
      { $set: { courierDue: new Date() } },
      { session, timestamps: false },
    );
  }
  private async configurationFor(rid:Id) {
    const store=await this.shop(rid);
    const cfg=await this.config(store);
    const [routing]=await readBindings([{restaurantId:String(store._id),merchantId:store.ifoodWidgetMerchantId}]);
    return {...cfg,routing};
  }
  async configuration(actor:Actor) {
    if(actor.role!==Role.RESTAURANT_ADMIN)throw new ForbiddenException();
    return this.configurationFor(id(actor.restaurantId));
  }
  private requirePlatformAdmin(actor:Actor) {
    if(actor.role!==Role.SUPER_ADMIN)throw new ForbiddenException('Configuração exclusiva da administração do Menu Flow.');
  }
  async adminConfiguration(actor:Actor,key:string) {
    this.requirePlatformAdmin(actor);
    return this.configurationFor(id(key));
  }
  async selectMode(actor:Actor,key:string,mode:Mode,revision:number){
    this.requirePlatformAdmin(actor);
    const cfg=await this.config(await this.shop(id(key)));
    if(cfg.revision!==revision)throw new ConflictException('Configuração alterada. Atualize a lista.');
    return this.configure(actor,key,{revision,mode,autoRelease:mode==='OWN'?true:cfg.autoRelease,
      requireCode:cfg.requireCode,delayMinutes:cfg.delayMinutes});
  }
  async configure(actor:Actor,key:string,data:ConfigDto) {
    this.requirePlatformAdmin(actor);
    const rid=id(key);
    const revision=data.revision===0?{$in:[0,null]}:data.revision;
    const match={_id:rid,blocked:false,courierConfigRevision:revision};
    const due=new Date();
    const preferences={
      autoRelease:data.autoRelease,requireCode:data.requireCode,delayMinutes:data.delayMinutes,
      courierConfigUpdatedBy:actor.sub,courierConfigUpdatedAt:due,courierConfigRevision:data.revision+1,
    };
    // Apply to future orders and still-unclaimed orders only. Existing
    // responsibility, remote reservations and courier assignments are immutable.
    await this.db.transaction(async session=>{
      const store=await this.shop(rid,session);
      const cfg=await this.config(store,session);
      if(data.mode==='OWN'&&!cfg.enabled)throw new ForbiddenException('Habilite entregadores próprios para esta loja antes de selecionar a modalidade.');
      if(data.mode==='RAPPIDEX'&&!hasRappidexTransport()&&cfg.mode!=='RAPPIDEX')
        throw new ConflictException('Configure a integração Rappidex antes de ativar.');
      const saved=await this.shops.updateOne(match,{$set:{...preferences,logisticsMode:data.mode,courierPreferencesDue:due},
        $inc:{logisticsRevision:1}},{session,runValidators:true});
      if(!saved.matchedCount)throw new ConflictException('Configuração alterada. Atualize os dados antes de salvar.');
      const opts={session,projection:{_id:1}};
      const existing=await this.settings.collection.findOne({restaurantId:rid},opts) ??
        await this.settings.collection.findOne({restaurantId:String(rid)},opts);
      // Existing legacy document can hold a string ID. Use the native
      // collection for that migration to avoid Mongoose casting filters.
      if(existing)await this.settings.collection.updateOne({_id:existing._id},
        {$set:{restaurantId:rid,rappidexEnabled:data.mode==='RAPPIDEX'}},{session});
      else await this.settings.updateOne({restaurantId:rid},
        {$set:{rappidexEnabled:data.mode==='RAPPIDEX'},$setOnInsert:{restaurantId:rid}},
        {upsert:true,session,setDefaultsOnInsert:true});
      const scopes=[
        ...(store.ifoodPdvSince?[{placedAt:{$gte:store.ifoodPdvSince}}]:[]),
        ...(store.ifoodLogisticsSince&&store.ifoodLogisticsMode!=='OFF'&&store.ifoodLogisticsMerchantId===store.ifoodWidgetMerchantId?
          [{placedAt:{$gte:store.ifoodLogisticsSince}}]:[]),
      ];
      if(store.ifoodWidgetMerchantId&&scopes.length){
        const pending={restaurantId:rid,merchantId:store.ifoodWidgetMerchantId,...unclaimedIfoodRoute,
          orderType:'DELIVERY',deliveredBy:'MERCHANT',$or:scopes};
        await this.external.updateMany({...pending,status:statuses.PLACED},
          {$set:{requestedMode:data.mode}},{session,timestamps:false});
        await this.external.updateMany({...pending,status:{$in:[statuses.CONFIRMED,statuses.PREPARATION_STARTED,statuses.READY_TO_PICKUP]}},
          {$set:{requestedMode:data.mode,rappidexSyncAfter:due,courierDue:due,logisticsError:'Verificando modalidade de entrega'}},{session,timestamps:false});
      }
      await this.audit(rid,rid,actor.sub,'MODE',cfg.mode,data.mode,session);
    });
    // The committed preference marker guarantees retry if the worker or
    // external synchronization fails. Do not return 500 for a saved change.
    try{await this.rearmPreferences(rid,due);await this.drain(rid);}
    catch{this.log.warn('Configuração salva; reconciliação será retomada pelo worker.');}
    return {ok:true};
  }
  async enable(actor: Actor, kind: string, key: string, enabled: boolean | null) {
    this.requirePlatformAdmin(actor);
    const target = id(key);
    await this.db.transaction(async (session) => {
      const isPlan = kind === 'plan';
      const change = enabled === null ? { $unset: { ownAllowed: 1 } } : { $set: { ownAllowed: enabled } };
      const before = isPlan
        ? await this.plans.findByIdAndUpdate(target, change, { session })
        : await this.shops.findByIdAndUpdate(target, change, { session });
      if (!before) throw new NotFoundException();
      const affected = isPlan
        ? await this.shops.find({ ownAllowed: null, logisticsMode:'OWN' }).select('_id').session(session).lean()
        : [{ _id: target }];
      for (const shop of affected) {
        const row = await this.shops.findById(shop._id).select(shopFields).session(session).lean();
        if (row?.logisticsMode === 'OWN' && !(await this.config(row, session)).enabled) {
          await this.shops.updateOne(
            { _id: row._id },
            { $set: { logisticsMode: 'MANUAL' }, $inc: { logisticsRevision: 1 } },
            { session },
          );
        }
        await this.flag(shop._id, session);
      }
      await this.audit(
        target,
        target,
        actor.sub,
        'ACCESS_' + kind,
        String(before.ownAllowed ?? 'plan'),
        String(enabled ?? 'plan'),
        session,
      );
    });
    return { ok: true };
  }

  private async releaseSeat(job: Job, session: ClientSession) {
    if (job.driver)
      await this.users.updateOne(
        { _id: job.driver, ...memberOf(job.restaurantId) },
        { $pull: { courierJobs: job._id } },
        { session },
      );
    delete job.delayAt;
  }
  private validExternal(order: IfoodOrder, shop: Shop) {
    return (
      (!order.owner||order.owner==='OWN') &&
      (order.logisticsChannel?this.operationalBinding(order,shop):
        pdvConfigured() && !!shop.ifoodPdvSince && order.placedAt >= shop.ifoodPdvSince &&
        shop.ifoodWidgetMerchantId === order.merchantId && canManage(order, shop)) &&
      (order.logisticsChannel==='TEST'?order.test===true&&order.rappidexTestIsolated===true&&
        (order.rappidexStatus===DETACHED||(order.rappidexLocalReserved===true&&order.rappidexNoLink===true&&
          !order.rappidexDeliveryId&&!order.rappidexStatus&&!order.rappidexSyncAfter)):!isHomologationOrder(order)) &&
      order.orderType === 'DELIVERY' &&
      order.deliveredBy === 'MERCHANT' &&
      (order.rappidexStatus === DETACHED ||
        ((order.ownIntake || (order.rappidexNoLink && (order.rappidexLocalReserved || !order.owner))) &&
          !order.rappidexDeliveryId &&
          !order.rappidexStatus &&
          !order.rappidexSyncAfter))
    );
  }

  private operationalBinding(order:IfoodOrder,shop:Shop){
    return !!order.logisticsChannel&&logisticsConfigured()&&channelFor(shop,order,isHomologationOrder(order))===order.logisticsChannel;
  }

  // Changes to the source and the job commit together. Every new event re-arms
  // courierDue. A crash before commit leaves a durable item for the next worker.
  private async reconcile(key: Id, external: boolean) {
    await this.db.transaction(async (session) => {
      const local = external ? null : await this.orders.findById(key).session(session).lean();
      const ext = external
        ? await this.external.findById(key).select('+destination').session(session).lean()
        : null;
      const src = local ?? ext;
      if (!src?.courierDue) return;
      const restaurantId = src.restaurantId;
      const filter = { _id: key, restaurantId };
      const job = await this.jobs.findOne(filter, { session });
      const now = new Date();
      const options = { session, timestamps: false };
      const unset = { $unset: { courierDue: 1 } };
      if (ext) await this.external.updateOne(filter, unset, options);
      else await this.orders.updateOne(filter, unset, options);
      if (job && ['DONE', 'CANCELLED'].includes(job.stage)) return;
      if(ext&&job?.logistics){
        await this.reconcileLogistics(job,ext,session);
        // Waiting jobs still follow normal release preferences. A terminal or
        // assigned job is exclusively owned by the Logistics state machine.
        if(!['WAITING','FREE'].includes(job.stage)||ext.status!==statuses.READY_TO_PICKUP)return;
      }
      if (local?.fulfillment && local.fulfillment !== 'DELIVERY') return;
      if (
        ['CANCELLED', 'REJECTED', statuses.CANCELLED].includes(src.status) ||
        (ext && ((isHomologationOrder(ext)&&ext.logisticsChannel!=='TEST') || ext.deliveredBy !== 'MERCHANT' || ext.orderType !== 'DELIVERY'))
      ) {
        if (job) {
          const old = job.stage;
          job.stage = 'CANCELLED';
          job.closed = now;
          await this.releaseSeat(job, session);
          await this.save(job, old, 'system', session);
        }
        return;
      }
      if (local?.rappidexSyncStatus === 'DETACHED')
        await this.audit(restaurantId, key, 'system', 'DETACH_CONFIRMED', 'RAPPIDEX', 'DETACHED', session);
      if (local && remoteLocal(local)) {
        if (
          local.rappidexDeliveryId &&
          !local.rappidexDetachAfter &&
          !local.rappidexCancelRequested &&
          ['ACCEPTED', 'PREPARING', 'READY'].includes(local.status) &&
          ['AGUARDANDO_LIBERACAO', 'PENDENTE'].includes(local.rappidexStatus ?? '') &&
          !local.rappidexMotoboyName &&
          !local.rappidexMotoboyPhone
        ) {
          const store = await this.shop(restaurantId, session);
          if (!local.logisticsOwner&&store.logisticsMode && store.logisticsMode !== 'RAPPIDEX') {
            await this.orders.updateOne(
              filter,
              { $set: { rappidexDetachAfter: now, rappidexReleaseRequested: false }, $inc: { __v: 1 } },
              options,
            );
            await this.audit(restaurantId, key, 'system', 'DETACH_REQUEST', 'RAPPIDEX', 'PENDING', session);
          }
        }
        return;
      }
      if (local && !['ACCEPTED', 'PREPARING', 'READY', 'OUT_FOR_DELIVERY'].includes(local.status)) return;
      if (!job && ext && ![statuses.CONFIRMED,statuses.PREPARATION_STARTED,statuses.READY_TO_PICKUP].includes(ext.status)) return;
      const shop = await this.shop(restaurantId, session);
      if (job && active(job)) {
        if (ext && this.validExternal(ext, shop)) {
          if ([statuses.DISPATCHED, statuses.CONCLUDED].includes(ext.status) && job.stage === 'PICKED') {
            delete job.error;
            await this.jobs.replaceOne(filter, job, { session });
          }
          if (ext.status === statuses.CONCLUDED && job.stage === 'VERIFYING')
            await this.finish(job, shop, 'ifood', session);
        }
        return;
      }
      const cfg = await this.config(shop, session);
      if (local && local.status === 'OUT_FOR_DELIVERY') return;
      // A preference edit must never transfer an open order or replace a job.
      if(local){
        if(local.logisticsOwner==='RAPPIDEX'||local.logisticsOwner==='MANUAL'||local.rappidexSyncRequested)return;
        if(!['OWN','OWN_PENDING','DETACHED'].includes(local.rappidexSyncStatus??''))return;
        if(cfg.mode!=='OWN'){
          // Hide an unclaimed job while the fleet is paused. Do not give
          // another system the delivery, or disturb an assigned driver.
          if(job?.stage==='FREE'){
            job.stage='WAITING';
            await this.save(job,'FREE','system',session);
            await this.orders.updateOne(filter,{$set:{courierStage:'WAITING'},$inc:{__v:1}},options);
          }
          return;
        }
      }
      if(ext){
        if(ext.owner&&ext.owner!=='OWN'){
          if(ext.owner==='UNRESOLVED'&&!ext.rappidexSyncAfter&&!ext.rappidexLocalReserved&&ext.rappidexStatus!==DETACHED)
            await this.external.updateOne(filter,{$set:{rappidexSyncAfter:now,logisticsError:'Responsabilidade logística pendente'}},options);
          return;
        }
        if(!ext.owner&&cfg.mode!=='OWN')return;
      }
      if(!cfg.enabled)return;
      if (local && local.rappidexSyncStatus !== 'OWN')
        await this.orders.updateOne(
          filter,
          {
            $set: { logisticsOwner:'OWN',rappidexSyncStatus: 'OWN', rappidexSyncRequested: false, rappidexReleaseRequested: false },
            $inc: { __v: 1 },
          },
          options,
        );
      if (local && !['ACCEPTED','PREPARING','READY'].includes(local.status)) return;
      if (
        ext &&
        !ext.ownIntake &&
        !ext.rappidexNoLink &&
        !ext.rappidexDeliveryId &&
        !ext.rappidexStatus &&
        !ext.rappidexSyncAfter &&
        !job
      ) {
        // Legacy records without a durable no-link receipt must be queried
        // again. Missing credentials must not turn them into local work.
        await this.external.updateOne(
          filter,
          { $set: { rappidexSyncAfter: now, logisticsError: 'Aguardando confirmação logística' } },
          options,
        );
        return;
      }
      if (
        ext &&
        (!this.validExternal(ext, shop) ||
          ![statuses.CONFIRMED,statuses.PREPARATION_STARTED,statuses.READY_TO_PICKUP].includes(ext.status))
      )
        return;
      if(ext?.logisticsChannel&&!job){
        const events=await this.logistics.events(ext,session);
        const terminal=officialTerminal(events);
        if(terminal==='CONFLICT'||events.some(e=>Object.values(confirmations).includes(e.code))){
          await this.external.updateOne(filter,{$set:{logisticsError:'Pedido com movimentação externa. Confira o iFood antes de atribuir.'}},options);
          return;
        }
        if(terminal){
          const event=events.find(e=>e.code===terminal);
          await this.external.updateOne(filter,{$set:{status:statuses[terminal],
            ...(event&&event.at>=ext.eventAt&&{eventAt:event.at,eventId:event.id})}},options);
          return;
        }
      }
      if(ext?.logisticsChannel&&!this.operationalBinding(ext,shop)){
        await this.external.updateOne(filter,{$set:{logisticsError:'Logistics indisponível para o vínculo deste pedido'}},options);
        return;
      }
      if (ext && (!ext.destination?.address || ext.destination.requiresExternalCode&&!ext.logisticsChannel)) {
        await this.external.updateOne(
          filter,
          {
            $set: {
              logisticsError: ext.destination?.requiresExternalCode
                ? 'Validar código no Gestor iFood'
                : 'Endereço indisponível no iFood',
            },
          },
          options,
        );
        return;
      }
      const ready=local?local.status==='READY':ext?.status===statuses.READY_TO_PICKUP;
      const stage = cfg.autoRelease&&ready ? 'FREE' : 'WAITING';
      if (job && (job.stage==='FREE'||job.stage===stage)) {
        if(job.stage==='WAITING'&&ready&&!job.readyConfirmed)
          await this.jobs.updateOne(filter,{$set:{readyConfirmed:true,ready:now}},{session});
        return;
      }
      const j: Job = {
        ...filter,
        stage,
        version: job?.version ?? 0,
        number: local?.orderNumber || ext?.displayId || String(key),
        source: local ? (local.checkoutSource ?? 'POS') : 'IFOOD',
        neighborhood: local?.address?.neighborhood || ext?.destination?.neighborhood || '',
        fee: ext?.logisticsChannel==='TEST'?0:src.deliveryFeeCents ?? 0,
        ...(ext?.logisticsChannel&&{logistics:job?.logistics??{mode:ext.logisticsChannel,step:0},test:ext.logisticsChannel==='TEST'}),
        readyConfirmed:ready,
        ready: local?.readyAt ?? ext?.eventAt ?? now,
        code: !!local && cfg.requireCode,
      };
      if (local)
        await this.orders.updateOne(
          filter,
          {
            $set: { courierStage: stage, ...(j.code && !job && { deliveryCode: String(randomInt(100000, 1000000)) }) },
            $inc: { __v: 1 },
          },
          options,
        );
      if (ext) await this.external.updateOne(filter, { $set: { courierStage: stage },$unset:{logisticsError:1} }, options);
      await this.save(j, job?.stage ?? 'READY', 'system', session);
    });
  }

  private async finish(j: Job, store: Shop, actor: string, session: ClientSession) {
    if (!j.driver || j.closed) throw conflict();
    requirePrice(j.price);
    const at = new Date(),
      from = j.stage;
    const base = {
      restaurantId: j.restaurantId,
      driver: j.driver,
      name: j.driverName || String(j.driver),
      job: j._id,
      number: j.number,
      at,
    };
    if (!j.test&&j.price)
      await this.entries.insertOne(
        { ...base, _id: new Types.ObjectId(), key: 'ride:' + j._id, type: 'RIDE', amount: j.price },
        { session },
      );
    if (!j.test&&j.daily) {
      const key = ['day', j.restaurantId, j.driver, dayKey(at, store.timezone)].join(':');
      await this.entries.updateOne(
        { key },
        { $setOnInsert: { ...base, key, type: 'DAILY', amount: j.daily } },
        { upsert: true, session },
      );
    }
    j.closed = at;
    j.stage = 'DONE';
    await this.releaseSeat(j, session);
    await this.save(j, from, actor, session);
    if (j.source === 'IFOOD')
      await this.external.updateOne(
        { _id: j._id, restaurantId: j.restaurantId },
        { $set: { courierStage: 'DONE' } },
        { session },
      );
  }
  async available(actor: Actor, value: boolean) {
    const restaurantId = id(actor.restaurantId);
    const row = await this.users.updateOne(
      { ...courier, _id: id(actor.sub), ...memberOf(restaurantId), active: true },
      { $set: { courierAvailable: value } },
    );
    if (!row.matchedCount) throw new ForbiddenException();
    this.gateway.courierChanged(actor.restaurantId, [actor.sub]);
    return { ok: true };
  }
  // The queue is independent of pagination and of the selected order tab. Never
  // return addresses, phone numbers, delivery codes or pay data to this feed.
  async orderBoard(actor: Actor) {
    const manage = actor.role === Role.RESTAURANT_ADMIN;
    if (!manage && (actor.role !== Role.EMPLOYEE || actor.employeePosition === 'COURIER' ||
        !actor.permissions?.includes('ORDERS_VIEW'))) throw new ForbiddenException();
    const rows = await this.jobs.find({
      restaurantId: id(actor.restaurantId),
      $or: [{ stage: { $in: runningStages } }, { issueOpen: true }],
      ...(!manage && { issue: { $exists: true } }),
    }, { projection: { number: 1, source: 1, stage: 1, driver: 1, driverName: 1, issue: 1, issueAt: 1,
      reportedBy: 1, closed: 1, version: 1, test: 1, logistics: 1, error: 1, ifoodDriverName: 1, ifoodDriverId: 1 } })
      .sort({ issueAt: -1, _id: -1 }).toArray();
    return rows.map(j => deliverySummary(j, manage));
  }

  async replacements(actor: Actor, key: string) {
    if (actor.role !== Role.RESTAURANT_ADMIN) throw new ForbiddenException();
    const restaurantId = id(actor.restaurantId);
    const j = await this.jobs.findOne({ _id: id(key), restaurantId });
    if (!j) throw conflict();
    const blocked = handoverBlock(j);
    if (blocked) throw new ConflictException(blocked);
    const users = await this.users.find({ ...courier, ...memberOf(restaurantId), active: true, courierAvailable: true,
      _id: { $ne: j.driver } }).select('name phone +courier +courierJobs').sort({ name: 1, _id: 1 }).lean();
    const options = users.flatMap(u => {
      const p = u.courier;
      const count = u.courierJobs?.length ?? 0;
      if (!p || count >= p.limit || u.courierJobs?.some(job => String(job) === key)) return [];
      if (j.logistics?.step === 0 && logisticsDriver(u).error) return [];
      const manual = !j.test && p.pay === 'MANUAL';
      const price = replacementRate(j, p);
      if (!manual && price == null) return [];
      return [{ id: String(u._id), name: u.name, plate: p.plate, count, limit: p.limit, price, manual,
        daily: !j.test && ['DAILY', 'MIXED'].includes(p.pay) ? p.daily : 0 }];
    });
    return { version: j.version, options };
  }

  async command(actor: Actor, key: string, input: CommandDto) {
    const restaurantId = id(actor.restaurantId);
    const filter = { restaurantId, _id: id(key) };
    const merchant = actor.role === Role.RESTAURANT_ADMIN;
    const { action } = input;
    const transfer = action === 'REASSIGN';
    const message = input.message?.trim();
    if ((transfer || action === 'RESOLVE_ISSUE') && !merchant) throw new ForbiddenException();
    if ((action === 'ISSUE' || transfer) && !message)
      throw new BadRequestException('Descreva o motivo para continuar.');
    if (!merchant && (actor.employeePosition !== 'COURIER' || input.driver != null || input.manual != null))
      throw new ForbiddenException();
    const result = await this.db.transaction(async (session) => {
      const j = await this.jobs.findOne(filter, { session });
      if (!j || j.version !== input.version) throw conflict();
      if (action === 'RESOLVE_ISSUE') {
        if (!j.issue) throw conflict();
        const description = j.issue;
        delete j.issue;
        delete j.reportedBy;
        delete j.reporterId;
        delete j.issueAt;
        delete j.issueOpen;
        await this.save(j, j.stage, actor.sub, session, action, undefined,
          { message: description + (message ? ' • Solução: ' + message : '') });
        return {};
      }
      if (j.closed || j.stage === 'TRANSFERRED') throw conflict();
      // A local incident must reach the store even if iFood is unreachable or
      // another command is awaiting confirmation. Never alter the movement.
      if (action === 'ISSUE') {
        if (merchant || String(j.driver) !== actor.sub || !active(j)) throw new ForbiddenException();
        if (j.issue === message && String(j.reporterId) === actor.sub) throw conflict();
        j.issue = message;
        j.issueAt = new Date();
        j.reportedBy = j.driverName;
        j.reporterId = j.driver;
        j.issueOpen = true;
        await this.save(j, j.stage, actor.sub, session, action, undefined, { message: message! });
        return {};
      }
      const from = j.stage;
      const store = await this.shop(restaurantId, session);
      const cfg = await this.config(store, session);
      const ext =
        j.source === 'IFOOD'
          ? await this.external.findOne(filter).select('+destination').session(session).lean()
          : null;
      const local =
        j.source === 'IFOOD'
          ? null
          : await this.orders.findOne(filter).select('+deliveryCode').session(session).lean();
      if (ext) {
        if (
          !this.validExternal(ext, store) ||
          (ext.destination?.requiresExternalCode&&!j.logistics) ||
          !ext.destination?.address ||
          !(j.logistics?[statuses.CONFIRMED,statuses.PREPARATION_STARTED,statuses.READY_TO_PICKUP,statuses.DISPATCHED,statuses.CONCLUDED]:
            [statuses.READY_TO_PICKUP,statuses.DISPATCHED,statuses.CONCLUDED]).includes(ext.status) ||
          (ext.actionUntil && ext.actionUntil > new Date())
        )
          throw conflict();
        if(j.logistics&&(!this.operationalBinding(ext,store)||ext.logisticsChannel!==j.logistics.mode))throw conflict();
        if(j.logistics&&ext.status===statuses.CONCLUDED)throw conflict();
        if (!active(j) && !(j.logistics?[statuses.CONFIRMED,statuses.PREPARATION_STARTED,statuses.READY_TO_PICKUP].includes(ext.status):ext.status===statuses.READY_TO_PICKUP)) throw conflict();
      } else if (
        !local ||
        local.rappidexSyncStatus !== 'OWN' ||
        remoteLocal(local) ||
        local.fulfillment !== 'DELIVERY' ||
        !['READY', 'OUT_FOR_DELIVERY'].includes(local.status)
      )
        throw conflict();
      let previous: Id | undefined;
      let details: Event['details'];
      if (transfer || ['RELEASE', 'ASSIGN', 'ACCEPT'].includes(action)) {
        if (!cfg.enabled) throw conflict();
        if (transfer) {
          if ((local && (local.logisticsOwner && local.logisticsOwner !== 'OWN' ||
              local.status !== (['OUT', 'ARRIVED'].includes(j.stage) ? 'OUT_FOR_DELIVERY' : 'READY'))) ||
              (ext && (ext.status !== (['PICKED', 'OUT', 'ARRIVED'].includes(j.stage) ?
                statuses.DISPATCHED : statuses.READY_TO_PICKUP) || !!ext.logisticsChannel !== !!j.logistics))) throw conflict();
          const events = ext && j.logistics ? await this.logistics.events(ext, session) : [];
          checkHandover(j, events, input.handoverConfirmed);
        } else if ((ext && ext.status !== statuses.READY_TO_PICKUP) ||
            (local && (cfg.mode !== 'OWN' || local.status !== 'READY'))) throw conflict();
        if(ext?.exclusiveUntil&&!j.driver&&!exclusiveWindow(String(restaurantId),ext.merchantId,ext.placedAt))
          throw new ConflictException('Exclusividade pendente. Confira a autorização para a frota própria.');
        if (action === 'ACCEPT' ? merchant || j.stage !== 'FREE' : !merchant) throw new ForbiddenException();
        // Serialize routing changes with the store's current mode, and
        // assignments with all other writes to this employee's seat list.
        await this.shops.updateOne(
          { _id: restaurantId },
          { $inc: { logisticsRevision: 1 } },
          { session, timestamps: false },
        );
        if (j.driver) delete j.manual;
        if (merchant && input.manual != null) j.manual = input.manual;
        if (action === 'RELEASE') {
          if (j.stage !== 'WAITING') throw conflict();
          j.stage = 'FREE';
        } else {
          if (!transfer && !['WAITING', 'FREE', 'ASSIGNED'].includes(j.stage)) throw conflict();
          if(!transfer && j.logistics && j.driver){
            if(ext)this.logisticsApi.recordDuplicateBlocked?.(ext.orderId);
            throw new ConflictException('Atribuição Logistics registrada. Use Trocar motoboy para transferir a corrida no Menu Flow.');
          }
          const driver = id(merchant ? (input.driver ?? '') : actor.sub);
          if (j.driver?.equals(driver)) throw conflict();
          const member = { _id: driver, ...memberOf(restaurantId), ...courier, active: true, courierAvailable: true };
          const user = await this.users
            .findOne(member)
            .select('name phone +courier +courierJobs')
            .session(session)
            .lean();
          const p = user?.courier;
          if (!p || !user || (user.courierJobs?.length ?? 0) >= p.limit)
            throw new ConflictException('Entregador indisponível ou no limite de entregas.');
          if (user.courierJobs?.some(job => String(job) === String(j._id))) throw conflict();
          if (transfer && j.logistics?.step === 0) {
            const { error } = logisticsDriver(user);
            if (error) throw new ConflictException(error);
          }
          const price = replacementRate(j, p, j.manual);
          requirePrice(price);
          const daily = !j.test && ['DAILY', 'MIXED'].includes(p.pay) ? p.daily : 0;
          if (transfer && ((input.expectedPrice != null && price !== input.expectedPrice) ||
              (input.expectedDaily != null && daily !== input.expectedDaily) ||
              (!j.test && input.manual != null && p.pay !== 'MANUAL')))
            throw new ConflictException('O repasse mudou. Feche e reabra a troca para conferir os valores.');
          const previousDeadline = j.delayAt;
          if (j.driver) {
            previous = j.driver;
            if (j.issue) j.reportedBy ??= j.driverName;
            if (j.logistics?.step) {
              j.ifoodDriverName ??= j.driverName;
              j.ifoodDriverId ??= previous;
            }
            details = { previous: String(previous), previousName: j.driverName, next: String(driver),
              nextName: user.name, localOnly: !!j.logistics?.step, message: message || 'Troca antes da retirada' };
            await this.releaseSeat(j, session);
          }
          const reserved = await this.users.updateOne(member, { $addToSet: { courierJobs: j._id } }, { session });
          if (!reserved.modifiedCount) throw conflict();
          Object.assign(j, {
            driver,
            driverName: user.name,
            stage: transfer ? from : 'ASSIGNED',
            assigned: transfer ? j.assigned ?? new Date() : new Date(),
            price,
            pay: p.pay,
            daily,
            ...(!j.late && { delayAt: transfer && previousDeadline ? previousDeadline :
              new Date((transfer && j.assigned ? +j.assigned : Date.now()) + cfg.delayMinutes * 60000) }),
          });
          if(j.logistics && !transfer){
            // Persist the assignment claim in the same transaction as the seat.
            const events=await this.logistics.events(ext!,session);
            if(officialTerminal(events)||events.some(e=>Object.values(confirmations).includes(e.code)))
              throw new ConflictException('Pedido já possui movimentação oficial. Confira o Gestor iFood.');
            j.logistics.pending={nonce:randomUUID(),action:'assignDriver',at:new Date()};
          }
        }
      } else {
        if (merchant || String(j.driver) !== actor.sub || !active(j)) throw new ForbiddenException();
        if(j.logistics){
          const operation=nextOperation(j.logistics,action);
          if(!operation||!ext)throw new ConflictException('Aguarde a confirmação oficial ou atualize a entrega.');
          if(operation==='dispatch'&&ext.status!==statuses.READY_TO_PICKUP)throw new ConflictException('Aguarde o pedido ficar pronto no iFood.');
          const events=await this.logistics.events(ext,session);
          if(officialTerminal(events)||events.some(e=>e.code===confirmations[operation]))throw conflict();
          if(operation==='verifyDeliveryCode'&&!/^\d{1,10}$/.test(input.code||''))throw new BadRequestException('Informe o código recebido do cliente iFood.');
          j.logistics.pending={nonce:randomUUID(),action:operation,at:new Date()};
          delete j.error;
        } else if (action === 'PICKED' && j.stage === 'ASSIGNED' && (!ext || ext.status === statuses.READY_TO_PICKUP)) {
          j.stage = 'PICKED';
          j.picked = new Date();
          if (ext) j.error = 'Aguardando evento de despacho do iFood';
        } else if (action === 'OUT' && j.stage === 'PICKED') {
          if (ext && ![statuses.DISPATCHED, statuses.CONCLUDED].includes(ext.status))
            throw new ConflictException('Aguarde a confirmação do despacho pelo iFood.');
          j.stage = 'OUT';
          delete j.error;
        } else if (action === 'ARRIVED' && j.stage === 'OUT') j.stage = 'ARRIVED';
        else if (action === 'DONE' && j.stage === 'ARRIVED') {
          if (
            j.code &&
            (!input.code ||
              !local?.deliveryCode ||
              input.code !== local.deliveryCode ||
              (j.retryAt && j.retryAt > new Date()))
          ) {
            if (!j.retryAt || j.retryAt <= new Date()) {
              j.failures = (j.failures ?? 0) + 1;
              if (j.failures % 5 === 0) j.retryAt = new Date(Date.now() + 300000);
              await this.jobs.replaceOne(filter, j, { session });
              await this.audit(restaurantId, j._id, actor.sub, 'INVALID_CODE', from, from, session);
            }
            return { invalid: true };
          }
          if (ext && ext.status !== statuses.CONCLUDED) j.stage = 'VERIFYING';
          else await this.finish(j, store, actor.sub, session);
        } else throw conflict();
      }
      if (j.stage !== 'DONE') await this.save(j, from, actor.sub, session, action, previous, details);
      if (ext) {
        await this.external.updateOne(filter, { $set: { courierStage: j.stage } }, { session });
        if (transfer) return {};
        if(j.logistics){
          if(j.logistics.pending)return {logistics:{order:ext,nonce:j.logistics.pending.nonce}};
          return {};
        }
        if (j.stage === 'PICKED') return { dispatch: ext };
      }
      if (local) {
        if (!transfer && (j.stage === 'OUT' || j.stage === 'DONE')) {
          await this.orderService.updateStatus(
            actor.restaurantId,
            key,
            j.stage === 'DONE' ? 'COMPLETED' : 'OUT_FOR_DELIVERY',
            actor.sub,
            undefined,
            j.stage === 'DONE' ? 'OUT_FOR_DELIVERY' : 'READY',
            session,
            true,
          );
        }
        await this.orders.updateOne(filter, { $set: { courierStage: j.stage }, $inc: { __v: 1 } }, { session });
        return { announce: !transfer };
      }
      return {};
    });
    if (result.invalid) throw new ConflictException('Código inválido. Após cinco erros, aguarde cinco minutos.');
    if (result.logistics)await this.sendLogistics(result.logistics.order,result.logistics.nonce,input.code);
    if (result.dispatch) await this.dispatch(actor, result.dispatch);
    if (result.announce) {
      const order = await this.orders.findOne(filter);
      if (order)
        this.gateway.publishOrderUpdated(actor.restaurantId, order.customerId?.toString(), order.toJSON());
    }
    // Notifications are committed in the outbox. Do not make the driver's
    // next step wait for the WhatsApp or OneSignal network.
    void this.flush().catch(() => this.log.warn('Notificações serão reprocessadas.'));
    return { ok: true };
  }
  private async reconcileLogistics(job:Job,ext:IfoodOrder,session:ClientSession){
    const state=job.logistics!,from=job.stage;
    const filter={_id:job._id,restaurantId:job.restaurantId};
    const events=await this.logistics.events(ext,session);
    const terminal=officialTerminal(events);
    if(terminal==='CONFLICT'||(terminal==='CANCELLED'&&ext.status===statuses.CONCLUDED)||
      (terminal==='CONCLUDED'&&ext.status===statuses.CANCELLED)){
      job.error='Eventos terminais divergentes no iFood. Confira a conciliação.';
      await this.save(job,from,'ifood',session);return;
    }
    const sourceTerminal=terminal==='CANCELLED'||ext.status===statuses.CANCELLED?'CANCELLED':
      terminal==='CONCLUDED'||ext.status===statuses.CONCLUDED?'CONCLUDED':undefined;
    if(sourceTerminal==='CANCELLED'||ext.deliveredBy!=='MERCHANT'||ext.orderType!=='DELIVERY'){
      job.stage='CANCELLED';job.closed=new Date();await this.releaseSeat(job,session);
      await this.save(job,from,'ifood',session);
      await this.external.updateOne(filter,{$set:{courierStage:job.stage,...(sourceTerminal&&{status:statuses.CANCELLED})}},{session});return;
    }
    let changed=false;
    if(!state.codeRequested&&events.some(e=>e.code==='DELIVERY_DROP_CODE_REQUESTED')){state.codeRequested=true;changed=true;}
    const receipt=state.pending?.sentAt?confirmed(state.pending,events):undefined;
    if(receipt){
      state.step++;delete state.pending;delete state.retryAt;delete job.error;
      job.stage=stageAfter(state.step);changed=true;
      if (state.step === 1) {
        job.ifoodDriverName = job.driverName;
        job.ifoodDriverId = job.driver;
      }
      if(state.step===4)job.picked=receipt.at;
    }
    // The separate Logistics webhook is also an official source for dispatch
    // and conclusion; keep the PDV status monotonic if its event is delayed.
    if(state.step>=4&&ext.status===statuses.READY_TO_PICKUP)
      await this.external.updateOne(filter,{$set:{status:statuses.DISPATCHED,courierStage:job.stage}},{session});
    if(sourceTerminal==='CONCLUDED'){
      const concluded=events.find(e=>e.code==='CONCLUDED');
      await this.external.updateOne(filter,{$set:{status:statuses.CONCLUDED,...(concluded&&concluded.at>=ext.eventAt&&{eventAt:concluded.at,eventId:concluded.id})}},{session});
      const concludedAt=concluded?.at??(ext.status===statuses.CONCLUDED?ext.eventAt:undefined);
      const sameScope=job.source==='IFOOD'&&ext.owner==='OWN'&&ext.logisticsChannel===state.mode&&
        (state.mode==='TEST'?job.test===true&&ext.test===true:!job.test&&!isHomologationOrder(ext));
      const recovered=!!concludedAt&&sameScope&&canReconcileFinalVerification(state,concludedAt,job.test===true);
      if(job.driver&&sameScope&&(canFinishOfficially(state,!!ext.destination?.requiresExternalCode)||recovered)){
        state.completionEvidence=recovered?'OFFICIAL_CONCLUSION':state.verified?'CODE_VERIFIED':'OFFICIAL_CONCLUSION';
        delete state.pending;delete state.retryAt;delete state.reconcileAfter;delete job.error;
        await this.finish(job,await this.shop(job.restaurantId,session),'ifood',session);return;
      }
      if(!job.driver){
        job.stage='CANCELLED';job.closed=new Date();job.error='Concluído no iFood sem corrida Menu Flow.';
        await this.releaseSeat(job,session);changed=true;
      }else if(!job.error||job.error!=='Conclusão externa sem comprovação das etapas. Confira o iFood.'){
        job.error='Conclusão externa sem comprovação das etapas. Confira o iFood.';changed=true;
      }
    }
    if(changed){
      await this.save(job,from,'ifood',session);
      await this.external.updateOne(filter,{$set:{courierStage:job.stage}},{session});
    }
  }

  private async sendLogistics(ext:IfoodOrder & {_id:Id},nonce:string,code?:string){
    const filter={restaurantId:ext.restaurantId,_id:ext._id,'logistics.pending.nonce':nonce};
    const job=await this.jobs.findOne(filter);
    if(!job?.logistics?.pending)return;
    const action=job.logistics.pending.action;
    let sent=false;
    if(job.logistics.pending.sentAt)return;
    const unsent={...filter,'logistics.pending.sentAt':{$exists:false}};
    try{
      const store=await this.shop(ext.restaurantId);
      const current=await this.external.findOne({_id:ext._id,restaurantId:ext.restaurantId}).select('+destination').lean();
      if(!current||!this.validExternal(current,store)||!this.operationalBinding(current,store)||
        current.logisticsChannel!==job.logistics.mode||[statuses.CANCELLED,statuses.CONCLUDED].includes(current.status))
        throw new ConflictException('Vínculo ou pedido alterado.');
      const evidence=await this.logistics.events(current);
      if(officialTerminal(evidence)||evidence.some(e=>e.code===confirmations[action]))throw new ConflictException('O iFood já registrou movimentação ou encerramento. Confira os eventos.');
      const details=await this.logisticsApi.details(current.orderId);
      if(!exactDetails(details,{...current,mode:job.logistics.mode}))throw new ConflictException('Detalhes oficiais incompatíveis com este pedido.');
      if(action==='dispatch'&&current.status!==statuses.READY_TO_PICKUP)throw new ConflictException('Aguarde o pedido ficar pronto no iFood.');
      if(action==='dispatch'&&details.orderTiming==='SCHEDULED'){
        const start=new Date(details.schedule?.deliveryDateTimeStart);
        if(!Number.isFinite(start.getTime())||start>new Date())throw new ConflictException('Aguarde a janela agendada do iFood.');
      }
      let payload:object|undefined;
      if(action==='assignDriver'){
        const driver=await this.users.findOne({...courier,_id:job.driver,...memberOf(job.restaurantId),active:true})
          .select({name:1,phone:1,courier:1}).lean();
        const assignment = logisticsDriver(driver);
        if (assignment.error) throw new ConflictException(assignment.error);
        payload = assignment.payload;
      }else if(action==='verifyDeliveryCode')payload={code};
      if(!await this.external.exists({_id:ext._id,restaurantId:ext.restaurantId,merchantId:ext.merchantId,
        logisticsChannel:job.logistics.mode,status:{$nin:[statuses.CANCELLED,statuses.CONCLUDED]}}))throw new ConflictException('Pedido encerrado ou alterado.');
      const claim=await this.jobs.updateOne({...unsent,closed:{$exists:false}},
        {$set:{'logistics.pending.sentAt':new Date()},$inc:{version:1}});
      if(!claim.modifiedCount)return;
      sent=true;
      const result=await this.logisticsApi.action(current.orderId,action,payload);
      // 202 is only acceptance, never evidence of completed movement.
      if(action==='verifyDeliveryCode'){
        const identity=(result.body as {orderId?:unknown})?.orderId;
        if(identity!=null&&identity!==current.orderId)throw new LogisticsHttpError(422);
        const failure=deliveryCodeError(result.body);
        if(failure==='already_verified')throw new LogisticsHttpError(409,0,false,true);
        if(failure==='invalid'||verificationRejected(result.body))
          throw new LogisticsHttpError(422,0,failure==='invalid');
      }
      if(action==='verifyDeliveryCode'&&result.status===200&&verifiedCode(result.body,current.orderId)){
        await this.jobs.updateOne(filter,{$set:{'logistics.step':6,'logistics.verified':true,stage:'VERIFYING'},
          $unset:{'logistics.pending':1,'logistics.retryAt':1,error:1},$inc:{version:1}});
      }else{
        await this.jobs.updateOne(filter,{$set:{'logistics.pending.http':result.status},$inc:{version:1}});
      }
    }catch(e){
      const status=e instanceof LogisticsHttpError?e.status:undefined;
      const invalidCode=sent&&action==='verifyDeliveryCode'&&e instanceof LogisticsHttpError&&e.invalidCode;
      const alreadyVerified=sent&&action==='verifyDeliveryCode'&&e instanceof LogisticsHttpError&&e.alreadyVerified;
      const rejected=!alreadyVerified&&(invalidCode||!sent||status!==undefined&&[400,401,403,404,412,422,429].includes(status));
      const delay=status===429&&e instanceof LogisticsHttpError?Math.max(e.retryMs,1000):invalidCode||status===422?30000:5000;
      const msg=invalidCode?'Código de entrega incorreto. Confira com o cliente e tente novamente.':
        action==='assignDriver'&&sent&&status===409?'Conflito na atribuição (HTTP 409). Confira o entregador no Gestor do iFood e aguarde o evento oficial.':
        alreadyVerified?'Código já validado pelo iFood. Aguardando confirmação da conclusão.':
        status===429?'Limite de tentativas atingido. Aguarde o prazo indicado.':
        rejected?(status?'O iFood não autorizou esta etapa. Confira o pedido com a loja.':e instanceof ConflictException?e.message:'Falha de comunicação com o iFood. Tente novamente em instantes.'):
        'Sem confirmação do iFood. Aguarde a atualização antes de tentar novamente.';
      if(rejected)await this.jobs.updateOne(sent?filter:unsent,{$set:{error:msg,'logistics.retryAt':new Date(Date.now()+delay)},
        $unset:{'logistics.pending':1},$inc:{version:1}});
      else await this.jobs.updateOne(filter,{$set:{error:msg},$inc:{version:1}});
      if(invalidCode)throw new UnprocessableEntityException(msg);
      throw new ConflictException(msg);
    }finally{
      await this.external.updateOne({_id:ext._id,restaurantId:ext.restaurantId},{$set:{courierDue:new Date()}},{timestamps:false});
      this.gateway.courierChanged(String(ext.restaurantId),job.driver?[String(job.driver)]:[]);
      this.gateway.notifyIfoodChange(String(ext.restaurantId));
    }
  }

  private async dispatch(actor: Actor, ext: IfoodOrder & { _id: Id }) {
    try {
      await this.ifood.submit(actor, ext.orderId, { action: 'dispatch', eventId: ext.eventId }, true);
    } catch {
      await this.jobs.updateOne(
        { _id: ext._id, restaurantId: ext.restaurantId, stage: 'PICKED' },
        { $set: { error: 'Despacho sem confirmação. Confira o Gestor antes de reenviar.' } },
      );
      throw new ConflictException('Retirada registrada. Confira o despacho no Gestor iFood.');
    }
  }
  async retry(actor: Actor, key: string) {
    const filter = { restaurantId: id(actor.restaurantId), _id: id(key) };
    const ext = await this.external
      .findOne({ ...filter, courierStage: 'PICKED', status: statuses.READY_TO_PICKUP })
      .lean();
    if (!ext || ext.logisticsChannel || !this.validExternal(ext, await this.shop(filter.restaurantId))) throw conflict();
    await this.dispatch(actor, ext);
    return { ok: true };
  }
  async pay(actor: Actor, key: string) {
    const restaurantId = id(actor.restaurantId),
      _id = id(key);
    await this.db.transaction(async (session) => {
      const entry = await this.entries.findOneAndUpdate(
        { _id, restaurantId, paidAt: { $exists: false } },
        { $set: { paidAt: new Date(), paidBy: id(actor.sub) } },
        { session },
      );
      if (!entry) throw new ConflictException('Pagamento indisponível ou já confirmado.');
      await this.audit(
        restaurantId,
        entry.job,
        actor.sub,
        'PAID:' + key,
        'PENDING',
        'PAID',
        session,
        'Recebimento registrado • #' + entry.number,
        [String(entry.driver)],
      );
    });
    return { ok: true };
  }

  private async rearmPreferences(restaurantId:Id,due:Date){
    await this.orders.updateMany({restaurantId,fulfillment:'DELIVERY',status:{$in:['ACCEPTED','PREPARING','READY']}},
      {$set:{courierDue:new Date()}},{timestamps:false});
    const inPreparation=[statuses.CONFIRMED,statuses.PREPARATION_STARTED,statuses.READY_TO_PICKUP];
    await this.external.updateMany({restaurantId,orderType:'DELIVERY',deliveredBy:'MERCHANT',status:{$in:inPreparation}},
      {$set:{courierDue:new Date()}},{timestamps:false});
    // A PDV import from before Logistics was available can lack its channel.
    // Replay only previously verified lifecycle events against the active
    // binding; the Logistics worker fetches the official details again.
    if(logisticsConfigured()){
      const store=await this.shop(restaurantId);
      if(store.ifoodLogisticsSince&&store.ifoodLogisticsMerchantId===store.ifoodWidgetMerchantId&&store.ifoodLogisticsMode!=='OFF'){
        const rows=await this.external.find({restaurantId,...unclaimedIfoodRoute,logisticsChannel:null,
          merchantId:store.ifoodLogisticsMerchantId,placedAt:{$gte:store.ifoodLogisticsSince},
          orderType:'DELIVERY',deliveredBy:'MERCHANT',status:{$in:inPreparation}}).limit(100).lean();
        for(const row of rows)await this.logistics.requeuePdv(row);
      }
    }
    await this.shops.updateOne({_id:restaurantId,courierPreferencesDue:due},{$unset:{courierPreferencesDue:1}},{timestamps:false});
  }
  async drain(restaurantId?: Id) {
    const due = { courierDue: { $lte: new Date() }, ...(restaurantId ? { restaurantId } : {}) };
    const batch = async (external: boolean) => {
      const rows = await (external ? this.external : this.orders).collection
        .find(due, { projection: { _id: 1 } })
        .sort({ courierDue: 1 })
        .limit(40)
        .toArray();
      for (const { _id } of rows) {
        try {
          await this.reconcile(_id, external);
          if(external){const row=await this.external.findById(_id).select('restaurantId logisticsChannel').lean();if(row)this.gateway.notifyIfoodChange(String(row.restaurantId));}
        } catch {
          this.log.warn('Reconciliação adiada para ' + _id);
          const delay = { $set: { courierDue: new Date(Date.now() + 30000) } };
          if (external) await this.external.updateOne({ _id, ...due }, delay, { timestamps: false });
          else await this.orders.updateOne({ _id, ...due }, delay, { timestamps: false });
        }
      }
    };
    await Promise.all([batch(false), batch(true)]);
  }
  // Re-arm terminal reconciliation for already-stuck deliveries and for
  // terminal-before-response races. Read the existing official projection /
  // event journal; never resend the customer's code or synthesize CONCLUDED.
  private async recoverFinalVerifications(){
    const now=new Date();
    const due={$or:[{'logistics.reconcileAfter':{$exists:false}},{'logistics.reconcileAfter':{$lte:now}}]};
    const filter={source:'IFOOD',stage:'ARRIVED' as const,closed:{$exists:false},
      'logistics.pending.action':'verifyDeliveryCode','logistics.pending.sentAt':{$exists:true},...due};
    const rows=await this.jobs.find(filter,{projection:{restaurantId:1,'logistics.mode':1,'logistics.pending.nonce':1}}).sort({'logistics.pending.at':1}).limit(20).toArray();
    for(const job of rows){
      const nonce=job.logistics?.pending?.nonce;
      if(!nonce)continue;
      const claim=await this.jobs.updateOne({_id:job._id,restaurantId:job.restaurantId,...filter,'logistics.pending.nonce':nonce},
        {$set:{'logistics.reconcileAfter':new Date(+now+60000)}});
      if(!claim.modifiedCount)continue;
      await this.external.updateOne({_id:job._id,restaurantId:job.restaurantId,owner:'OWN',
        logisticsChannel:job.logistics!.mode,courierDue:{$exists:false}},
        {$set:{courierDue:now}},{timestamps:false});
    }
  }
  private async drainLogisticsCommands(){
    if(!logisticsConfigured())return;
    const cutoff=new Date(Date.now()-30000);
    // Never store the customer's code. A pre-send crash can be retried by
    // entering it again, but a sent/ambiguous request remains reserved.
    await this.jobs.updateMany({'logistics.pending.action':'verifyDeliveryCode','logistics.pending.sentAt':{$exists:false},
      'logistics.pending.at':{$lte:cutoff},closed:{$exists:false}},
      {$unset:{'logistics.pending':1},$set:{error:'Informe novamente o código do cliente.'},$inc:{version:1}});
    const rows=await this.jobs.find({'logistics.pending.action':{$in:['assignDriver','goingToOrigin','arrivedAtOrigin','dispatch','arrivedAtDestination']},
      'logistics.pending.sentAt':{$exists:false},'logistics.pending.at':{$lte:cutoff},closed:{$exists:false}}).limit(12).toArray();
    for(let i=0;i<rows.length;i+=4)await Promise.all(rows.slice(i,i+4).map(async job=>{
      const ext=await this.external.findOne({_id:job._id,restaurantId:job.restaurantId}).lean();
      if(ext&&job.logistics?.pending)await this.sendLogistics(ext,job.logistics.pending.nonce).catch(()=>undefined);
    }));
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const detach = await this.orders
        .find({ rappidexDetachAfter: { $lte: new Date() } })
        .sort({ rappidexDetachAfter: 1 })
        .limit(12)
        .select('_id')
        .lean();
      for (let i = 0; i < detach.length; i += 4)
        await Promise.all(detach.slice(i, i + 4).map((o) => this.rappidex.detachUnassigned(o._id)));
      const preferences=await this.shops.find({courierPreferencesDue:{$type:'date'}}).select('+courierPreferencesDue').limit(15).lean();
      for(const s of preferences)if(s.courierPreferencesDue)try{await this.rearmPreferences(s._id,s.courierPreferencesDue);}
        catch{this.log.warn('Reconciliação de preferências pendente.');}
      await this.drain();
      const late = { delayAt: { $lte: new Date() } };
      for (const row of await this.jobs.find(late).limit(30).toArray()) {
        await this.db.transaction(async (session) => {
          const job = await this.jobs.findOne({ _id: row._id, ...late }, { session });
          if (!job || !active(job)) return;
          delete job.delayAt;
          job.late = true;
          await this.save(job, job.stage, 'system', session, 'LATE');
        });
      }
      await this.flush();
    } finally {
      this.busy = false;
    }
  }
  private async flush() {
    const now = new Date();
    for (let i = 0; i < 40; i++) {
      const e = await this.events.findOneAndUpdate(
        { due: { $lte: now } },
        { $inc: { attempts: 1 }, $set: { due: new Date(Date.now() + 60000) } },
        { sort: { due: 1 } },
      );
      if (!e) break;
      const rid = String(e.restaurantId);
      try {
        this.gateway.courierChanged(rid, e.users);
        // Official test orders are visible in the same queues, but never send real notifications.
        if(await this.jobs.findOne({_id:e.target,restaurantId:e.restaurantId,test:true},{projection:{_id:1}})){
          await this.events.updateOne({_id:e._id},{$unset:{due:1}});continue;
        }
        if (['FREE', 'WAITING'].includes(e.to)) {
          const order = await this.orders
            .findOne({ _id: e.target, restaurantId: e.restaurantId })
            .select('customerId')
            .lean();
          if (order?.customerId) this.gateway.courierTrackingChanged(String(order.customerId));
        }
        if (e.to === 'ARRIVED' && e.action === 'ARRIVED' && Date.now() - e.at.getTime() < 900000) {
          const order = await this.orders
            .findOne({ _id: e.target, restaurantId: e.restaurantId, courierStage: 'ARRIVED' })
            .lean();
          if (order) await this.whatsapp.enqueue(order);
        }
        if (e.merchant) await this.notices.notifyCourierEvent(rid, [], true, e.text, String(e._id));
        if (
          e.users.length &&
          ['FREE', 'ASSIGN', 'REASSIGN', 'RESOLVE_ISSUE', 'PAID', 'CANCELLED', 'REPLACED'].some((a) => e.action.startsWith(a) || e.to === a)
        ) {
          const offer = e.to === 'FREE';
          const current =
            offer || ['ASSIGN', 'REASSIGN', 'RESOLVE_ISSUE', 'REPLACED'].includes(e.action)
              ? await this.jobs.findOne({ _id: e.target, restaurantId: e.restaurantId })
              : undefined;
          if (
            offer
              ? current?.stage === 'FREE'
              : e.action === 'REPLACED' ? !e.users.includes(String(current?.driver))
              : !['ASSIGN', 'REASSIGN', 'RESOLVE_ISSUE'].includes(e.action) ||
                (current && active(current) && e.users.includes(String(current.driver)))
          ) {
            await this.notices.notifyCourierEvent(rid, e.users, false, e.text, String(e._id), offer);
          }
        }
        await this.events.updateOne({ _id: e._id }, { $unset: { due: 1 } });
      } catch {
        await this.events.updateOne(
          { _id: e._id },
          { $set: { due: new Date(Date.now() + Math.min(3600000, 60000 * 2 ** Math.min(6, e.attempts ?? 0))) } },
        );
      }
    }
  }
  async history(actor: Actor, key: string) {
    const restaurantId = id(actor.restaurantId);
    return this.events
      .find({ restaurantId, target: id(key) })
      .sort({ at: -1 })
      .toArray();
  }

  async view(actor: Actor, q: FilterDto) {
    const restaurantId = id(actor.restaurantId);
    const self = actor.role === Role.EMPLOYEE;
    if (self && actor.employeePosition !== 'COURIER') throw new ForbiddenException();
    const store = await this.shop(restaurantId);
    const cfg = await this.config(store);
    const today = dayKey(new Date(), store.timezone);
    const first = today.slice(0, 8) + '01';
    const start = q.start || first,
      end = q.end || today;
    const period = zonedDateRange(start, end, store.timezone);
    const range = { $gte: period.start, $lte: period.end };
    const monday = new Date(today + 'T12:00Z');
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    const week = monday.toISOString().slice(0, 10);
    const driver = self ? id(actor.sub) : q.driver ? id(q.driver) : undefined;
    const filter = { restaurantId, ...(driver ? { driver } : {}) };
    const people = await this.users
      .find({ ...courier, ...memberOf(restaurantId), ...(self ? { _id: driver, active: true } : {}) })
      .select('name phone email active courierAvailable +courier +courierJobs')
      .lean();
    const me = self ? people[0] : undefined;
    if (self && !me) throw new ForbiddenException();
    const available = !!me?.courierAvailable && (me.courierJobs?.length ?? 0) < (me?.courier?.limit ?? 0);
    const offset = ((q.page ?? 1) - 1) * 50;
    const date = (key: string) => zonedDateRange(key, today, store.timezone).start;
    // Preserve the combined response for older clients. Only load the requested driver tab.
    const tab=self?q.view:undefined;
    const [open, closed, entries, alerts, stats, gains, daily] = await Promise.all([
      tab && tab!=='active'?[]:
      this.jobs
        .find({
          restaurantId,
          $or: [
            { ...filter, stage: { $in: runningStages } },
            ...(!self
              ? [{ stage: { $in: ['FREE', 'WAITING'] as Stage[] } }]
              : available
                ? [{ stage: 'FREE' as const }]
                : []),
          ],
        })
        .sort({ ready: 1 })
        .toArray(),
      tab && tab!=='history'?[]:this.jobs
        .find({ ...filter, stage: q.stage ?? { $in: ['DONE', 'CANCELLED'] }, closed: range })
        .sort({ closed: -1 })
        .skip(offset)
        .limit(51)
        .toArray(),
      tab && tab!=='earnings'?[]:this.entries
        .find({ ...filter, at: range })
        .sort({ at: -1 })
        .skip(offset)
        .limit(51)
        .toArray(),
      tab && tab!=='alerts'?[]:this.events
        .find(
          { restaurantId, ...(self ? { users: actor.sub } : { merchant: true }) },
          { projection: { text: 1, at: 1 } },
        )
        .sort({ at: -1 })
        .limit(25)
        .toArray(),
      self?null:this.jobs
        .aggregate([
          { $match: { ...filter, test:{$ne:true},stage: 'DONE', closed: range } },
          {
            $group: {
              _id: null,
              fees: { $sum: '$fee' },
              total: { $sum: 1 },
              minutes: { $avg: { $divide: [{ $subtract: ['$closed', '$assigned'] }, 60000] } },
            },
          },
        ])
        .next(),
      tab && !['earnings','active'].includes(tab)?null:this.entries
        .aggregate([
          { $match: { ...filter, $or: [{ at: range }, { at: { $gte: date(week < first ? week : first) } }] } },
          {
            $group: {
              _id: null,
              ...Object.fromEntries(
                Object.entries({ day: today, week, month: first }).map(([k, v]) => [
                  k,
                  { $sum: { $cond: [{ $gte: ['$at', date(v)] }, '$amount', 0] } },
                ]),
              ),
              ...Object.fromEntries(
                ['amount', 'paid', 'pending'].map((k) => [
                  k,
                  {
                    $sum: {
                      $cond: [
                        {
                          $and: [
                            { $gte: ['$at', range.$gte] },
                            { $lte: ['$at', range.$lte] },
                            ...(k === 'amount'
                              ? []
                              : [{ $eq: [{ $type: '$paidAt' }, k === 'paid' ? 'date' : 'missing'] }]),
                          ],
                        },
                        '$amount',
                        0,
                      ],
                    },
                  },
                ]),
              ),
            },
          },
        ])
        .next(),
      tab && tab!=='active'?0:this.jobs.countDocuments({ ...filter, test:{$ne:true},stage: 'DONE', closed: { $gte: date(today) } }),
    ]);
    const visible = open.filter(
      (j) =>
        active(j) ||
        (cfg.enabled && (cfg.mode==='OWN'||j.source==='IFOOD') &&
          (!self || (me?.courier && (j.test||payout(me.courier, j.fee, j.neighborhood, j.manual) != null)))),
    );
    const mine = visible.filter((j) => active(j) && (!self || String(j.driver) === actor.sub));
    const [local, ext] = await Promise.all([
      !mine.some(j=>j.source!=='IFOOD')?[]:this.orders
        .find({
          restaurantId,
          _id: { $in: mine.filter((j) => j.source !== 'IFOOD').map((j) => j._id) },
          rappidexSyncStatus: 'OWN',
          status: { $in: ['READY', 'OUT_FOR_DELIVERY'] },
        })
        .select('phone address paymentMethod expectedChangeCents changeForCents totalCents needsChange')
        .lean(),
      !mine.some(j=>j.source==='IFOOD')?[]:this.external
        .find({
          restaurantId,
          _id: { $in: mine.filter((j) => j.source === 'IFOOD').map((j) => j._id) },
          status: { $ne: statuses.CANCELLED },
        })
        .select('+destination')
        .lean(),
    ]);
    const destinations = new Map<string, unknown>();
    for (const o of local) {
      const a = o.address ?? {};
      destinations.set(String(o._id), {
        phone: o.phone,
        payment: o.paymentMethod,
        collect: o.totalCents,
        change: o.needsChange ? o.changeForCents : undefined,
        mapUrl: safeDeliveryMap(a.mapUrl),
        address: [a.street, a.number, a.complement, a.neighborhood, a.city, a.state].filter(Boolean).join(', '),
        notes: a.reference,
      });
    }
    for (const o of ext) if (this.validExternal(o, store)) destinations.set(String(o._id), o.destination);
    const jobs = [...visible, ...closed.slice(0, 50)].map((j) => ({
      id: j._id,
      number: j.number,
      stage: j.stage,
      label: titles[j.stage],
      version: j.version,
      neighborhood: j.neighborhood,
      source: j.source,
      ready: j.ready,readyConfirmed:j.readyConfirmed,
      closed: j.closed,
      late: j.late,
      issue: j.issue,
      issueAt: j.issueAt,
      ...(!self && { reportedBy: j.reportedBy, handover: deliverySummary(j, true) }),
      code: j.code,
      error: self && j.error?.includes('HTTP ') ? 'A loja precisa conferir esta etapa com o iFood.' : j.error,
      price: j.test?0:j.price ?? (me?.courier ? payout(me.courier, j.fee, j.neighborhood, j.manual) : j.manual),
      test:j.test===true,
      logistics:j.logistics?{step:j.logistics.step,pending:j.logistics.pending?.action,pendingAt:j.logistics.pending?.at,
        codeRequested:j.logistics.codeRequested===true,retryAt:j.logistics.retryAt,verified:j.logistics.verified===true}:undefined,
      destination: destinations.get(String(j._id)),
      ...(!self && { driver: j.driver, driverName: j.driverName, fee: j.fee }),
    }));
    return {
      store: store.tradeName || store.name,
      ...(self && {storePhone:store.phone?.replace(/\D/g,'')}),
      pickup: [store.address, store.city, store.state].filter(Boolean).join(', '),
      ...(!self ? { config: cfg, stats } : { available: me?.courierAvailable }),
      gains,
      daily,
      jobs,
      alerts,
      start,
      end,
      hasMore: entries.length > 50 || closed.length > 50,
      entries: entries.slice(0, 50).map((e) => ({
        _id: e._id,
        number: e.number,
        type: e.type,
        at: e.at,
        name: e.name,
        amount: e.amount,
        paidAt: e.paidAt,
      })),
      people: tab && tab!=='profile'?[]:people.map((u) => ({
        id: u._id,
        name: u.name,
        phone: u.phone,
        active: u.active,
        available: u.courierAvailable,
        count: u.courierJobs?.length ?? 0,
        limit: u.courier?.limit,
        vehicle: u.courier?.vehicle,
        photo: u.courier?.photo,
        plate: u.courier?.plate,
        pay: u.courier?.pay,
        ...(self && { email: u.email, pix: u.courier?.pix, whatsapp: u.courier?.whatsapp }),
      })),
    };
  }
  async report(actor: Actor, q: FilterDto) {
    if (actor.role === Role.EMPLOYEE && actor.employeePosition !== 'COURIER') throw new ForbiddenException();
    const restaurantId = id(actor.restaurantId),
      shop = await this.shop(restaurantId);
    const driver = actor.role === Role.EMPLOYEE ? actor.sub : q.driver;
    const filter = { restaurantId, ...(driver ? { driver: id(driver) } : {}) };
    const period = zonedDateRange(q.start ?? '', q.end ?? '', shop.timezone);
    const range = { $gte: period.start, $lte: period.end };
    const entries = await this.entries
      .find({ ...filter, at: range })
      .sort({ at: 1 })
      .limit(5001)
      .toArray();
    if (entries.length > 5000) throw new BadRequestException('Reduza o período para até 5.000 lançamentos.');
    const totals =
      actor.role === Role.RESTAURANT_ADMIN
        ? await this.jobs
            .aggregate([
              { $match: { ...filter, test:{$ne:true},stage: 'DONE', closed: range } },
              { $group: { _id: null, fees: { $sum: '$fee' } } },
            ])
            .next()
        : null;
    return renderCourierPdf(
      shop.tradeName || shop.name,
      shop.timezone,
      period.start,
      period.end,
      entries,
      actor.role === Role.RESTAURANT_ADMIN ? (totals?.fees ?? 0) : undefined,
    );
  }
  async overview() {
    const [shops, plans, drivers, counts, local, external, linked] = await Promise.all([
      this.shops
        .find()
        .select('name tradeName billingPlanMode billingPlanId logisticsMode ownAllowed +courierConfigRevision')
        .sort({ name: 1 })
        .lean(),
      this.plans.find({ active: true }).select('name isDefault ownAllowed active tiers').lean(),
      this.users.aggregate([{ $match: courier }, { $group: { _id: '$restaurantId', count: { $sum: 1 } } }]),
      this.jobs
        .aggregate([
          {
            $group: {
              _id: '$restaurantId',
              active: { $sum: { $cond: [{ $in: ['$stage', runningStages] }, 1, 0] } },
              done: { $sum: { $cond: [{ $and:[{$eq:['$stage','DONE']},{$ne:[{$ifNull:['$test',false]},true]}] }, 1, 0] } },
              errors: { $sum: { $cond: ['$error', 1, 0] } },
            },
          },
        ])
        .toArray(),
      this.orders
        .find({
          $or: [
            { rappidexSyncStatus: { $in: ['FAILED', 'CANCEL_PENDING'] } },
            { rappidexDetachAfter: { $exists: true } },
          ],
        })
        .select('restaurantId orderNumber rappidexSyncStatus rappidexDetachAfter')
        .limit(100)
        .lean(),
      this.external
        .find({ logisticsError: { $gt: '' },status:{$nin:[statuses.CONCLUDED,statuses.CANCELLED]} })
        .select('restaurantId displayId logisticsError')
        .limit(100)
        .lean(),
      this.settings.distinct('restaurantId', { rappidexEnabled: true }),
    ]);
    const defaultPlan=plans.find(p=>p.isDefault);
    const shopRows=shops.map((s) => {
        const plan = effectiveRevenuePlan(
          { billingPlanMode: s.billingPlanMode, billingPlanId: plans.find((p) => p._id.equals(s.billingPlanId!)) },
          defaultPlan ?? { tiers: [], name: 'Padrão', ownAllowed: false },
        );
        const enabled = s.ownAllowed ?? !!plan.ownAllowed;
        return {
          id: s._id,
          name: s.tradeName || s.name,
          plan: plan.name,
          planId: '_id' in plan ? String(plan._id) : null,
          enabled,
          override: s.ownAllowed,
          revision:s.courierConfigRevision??0,
          mode:
            s.logisticsMode === 'OWN' && !enabled
              ? 'MANUAL'
              : (s.logisticsMode ?? (linked.some((r) => s._id.equals(r)) ? 'RAPPIDEX' : 'LEGACY')),
          drivers: drivers.find((d) => s._id.equals(d._id))?.count ?? 0,
          stats: counts.find((c) => s._id.equals(c._id)),
          failures: [
            ...local
              .filter((o) => s._id.equals(o.restaurantId))
              .map(
                (o) =>
                  '#' +
                  o.orderNumber +
                  ' • ' +
                  (o.rappidexDetachAfter ? 'Aguardando desvinculação' : o.rappidexSyncStatus),
              ),
            ...external
              .filter((o) => s._id.equals(o.restaurantId))
              .map((o) => 'iFood #' + o.displayId + ' • ' + o.logisticsError?.replaceAll('da Rappidex','do Rappidex')),
          ],
        };
      });
    const countsByPlan=new Map<string,number>();
    for(const shop of shopRows)if(shop.planId)countsByPlan.set(shop.planId,(countsByPlan.get(shop.planId)??0)+1);
    return {
      automatic:false,shops:shopRows,
      plans:plans.map(p=>({id:p._id,name:p.name,enabled:!!p.ownAllowed,isDefault:p.isDefault===true,
        shopCount:countsByPlan.get(String(p._id))??0,tierCount:p.tiers?.length??0})),
    };
  }
}
