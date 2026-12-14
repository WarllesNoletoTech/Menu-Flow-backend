import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { ClientSession, Connection, Model, Types } from 'mongoose';
import { randomInt } from 'node:crypto';
import { BillingPlan, Order, Restaurant, RestaurantSettings, User } from '../common/schemas';
import { Role } from '../common/roles';
import { safeDeliveryMap } from '../common/delivery-map';
import { zonedDateRange } from '../common/date-range';
import { renderCourierPdf } from '../billing/billing-pdf';
import { effectiveRevenuePlan } from '../billing/billing-plan-selection';
import { OrdersGateway } from '../orders/orders.gateway';
import { OrdersService } from '../orders/orders.service';
import { IfoodOrder, IfoodOrders, canManage, pdvConfigured } from '../restaurants/ifood-orders';
import { statuses } from '../restaurants/ifood-actions';
import { DETACHED, hasRappidexTransport, isHomologationOrder } from '../restaurants/ifood-logistics-policy';
import { NotificationsService } from '../notifications/notifications.service';
import { RappidexIntegrationService } from '../integrations/rappidex.service';
import { automaticRouting,readBindings } from '../integrations/rappidex-binding';
import { RappidexArrivalNoticeService } from '../integrations/rappidex-arrival-notice.service';
import { dayKey, payout, remoteLocal, requirePrice, running, Stage, titles } from './policy';
import { Actor, Job, Entry, Event } from './records';
import type { CommandDto, ConfigDto, FilterDto } from './courier.controller';

type Id = Types.ObjectId;
type Shop = Restaurant & { _id: Id };
const id = (s: string) => {
  if (!/^[0-9a-f]{24}$/i.test(s)) throw new BadRequestException('Identificador inválido.');
  return new Types.ObjectId(s);
};
const active = (j: Job) => running.some((s) => s === j.stage);
const courier = { role: Role.EMPLOYEE, employeePosition: 'COURIER', deletedAt: null };
const conflict = () => new ConflictException('Entrega atualizada ou indisponível. Atualize a lista.');
const shopFields =
  'name tradeName address city state timezone logisticsMode ownAllowed autoRelease requireCode delayMinutes billingPlanMode billingPlanId +ifoodPdvSince +ifoodWidgetMerchantId +ifoodManagedMerchantId +courierConfigRevision';
const runningStages = [...running];

@Injectable()
export class CourierService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(CourierService.name);
  private timer?: NodeJS.Timeout;
  private busy = false;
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
  }
  onModuleDestroy() {
    clearInterval(this.timer);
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
    const automatic=automaticRouting();
    const chosen = automatic?(enabled?'OWN':'MANUAL'):(store.logisticsMode ?? 'RAPPIDEX');
    return {
      enabled,
      mode: chosen === 'OWN' && !enabled ? ('MANUAL' as const) : chosen,
      legacy: !automatic&&!store.logisticsMode,
      automatic,
      revision: store.courierConfigRevision ?? 0,
      autoRelease: !!store.autoRelease,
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
        .find({ ...courier, restaurantId: j.restaurantId, active: true, courierAvailable: true })
        .select('+courier +courierJobs')
        .session(session)
        .lean();
      users = rows
        .filter(
          (u) =>
            u.courier &&
            (u.courierJobs?.length ?? 0) < u.courier.limit &&
            payout(u.courier, j.fee, j.neighborhood, j.manual) != null,
        )
        .map((u) => String(u._id));
    }
    const label =
      action === 'ISSUE' ? 'Problema informado' : action === 'LATE' ? 'Entrega atrasada' : titles[j.stage];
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
    if(automaticRouting()){
      // Rappidex remains the sole authority for its binding. The platform
      // administrator controls access and local preferences, not a second
      // switch that could silently take over a remotely reserved order.
      await this.shop(rid);
      const saved=await this.shops.updateOne(match,{$set:{...preferences,courierPreferencesDue:due},
        $inc:{logisticsRevision:1}},{runValidators:true});
      if(!saved.matchedCount)throw new ConflictException('Configuração alterada. Atualize os dados antes de salvar.');
      try{await this.rearmPreferences(rid,due);}
      catch{this.log.warn('Preferências salvas; reconciliação da fila pendente.');}
      void this.drain(rid).catch(()=>this.log.warn('Reconciliação será retomada pelo worker.'));
      return {ok:true};
    }
    // Legacy installations retain explicit administrative modality selection.
    // No store-level write is authorized from the merchant panel.
    await this.db.transaction(async session=>{
      const cfg=await this.config(await this.shop(rid,session),session);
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
        ? await this.shops.find({ ownAllowed: null, ...(!automaticRouting()&&{logisticsMode:'OWN'}) }).select('_id').session(session).lean()
        : [{ _id: target }];
      for (const shop of affected) {
        const row = await this.shops.findById(shop._id).select(shopFields).session(session).lean();
        if (!automaticRouting() && row?.logisticsMode === 'OWN' && !(await this.config(row, session)).enabled) {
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
        { _id: job.driver, restaurantId: job.restaurantId },
        { $pull: { courierJobs: job._id } },
        { session },
      );
    delete job.delayAt;
  }
  private validExternal(order: IfoodOrder, shop: Shop) {
    return (
      pdvConfigured() &&
      shop.ifoodPdvSince &&
      order.placedAt >= shop.ifoodPdvSince &&
      shop.ifoodWidgetMerchantId === order.merchantId &&
      canManage(order, shop) &&
      !isHomologationOrder(order) &&
      order.orderType === 'DELIVERY' &&
      order.deliveredBy === 'MERCHANT' &&
      (order.rappidexStatus === DETACHED ||
        ((order.ownIntake || order.rappidexNoLink) &&
          !order.rappidexDeliveryId &&
          !order.rappidexStatus &&
          !order.rappidexSyncAfter))
    );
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
      if (local?.fulfillment && local.fulfillment !== 'DELIVERY') return;
      if (
        ['CANCELLED', 'REJECTED', statuses.CANCELLED].includes(src.status) ||
        (ext && (isHomologationOrder(ext) || ext.deliveredBy !== 'MERCHANT' || ext.orderType !== 'DELIVERY'))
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
          if (!automaticRouting()&&store.logisticsMode && store.logisticsMode !== 'RAPPIDEX') {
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
      if (!job && ext && ext.status !== statuses.READY_TO_PICKUP) return;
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
      if(local&&cfg.automatic&&!job){
        if(['NOT_LINKED','INTEGRATION_DISABLED'].includes(local.rappidexSyncStatus??'')){
          // Old generic refusals did not reserve ownership. Recheck safely with
          // the new idempotent remote contract before making a local job.
          await this.orders.updateOne(filter,{$set:{rappidexSyncRequested:true,rappidexSyncStatus:'PENDING',
            rappidexSyncNextAttemptAt:now,rappidexReleaseRequested:local.status==='READY'},$inc:{__v:1}},options);
          return;
        }
        if(local.rappidexSyncRequested||!['OWN','MANUAL','OWN_PENDING','DETACHED'].includes(local.rappidexSyncStatus??''))return;
        // Preserve already accepted explicit manual orders. New orders always
        // resolve ownership through the authenticated Rappidex request.
        if(local.rappidexSyncStatus==='MANUAL')return;
      }
      if(ext&&cfg.automatic&&!job&&ext.rappidexStatus!==DETACHED&&!ext.rappidexLocalReserved&&!ext.ownIntake){
        if(!ext.rappidexSyncAfter&&!ext.rappidexStatus&&!ext.rappidexDeliveryId)
          await this.external.updateOne(filter,{$set:{rappidexSyncAfter:now,logisticsError:'Aguardando confirmação logística Rappidex'}},options);
        return;
      }
      if (local?.rappidexDetachedId && cfg.mode === 'RAPPIDEX') {
        // createDelivery is idempotent by original ID and would return the cancelled row.
        cfg.mode = 'MANUAL';
      }
      if (
        local &&
        cfg.mode === 'RAPPIDEX' &&
        ['NOT_LINKED', 'INTEGRATION_DISABLED'].includes(local.rappidexSyncStatus ?? '')
      )
        return;
      if (local && cfg.mode === 'RAPPIDEX' && !['MANUAL', 'OWN'].includes(local.rappidexSyncStatus ?? '')) return;
      if (cfg.mode !== 'OWN') {
        if (job && job.stage !== 'TRANSFERRED') {
          const old = job.stage;
          job.stage = 'TRANSFERRED';
          await this.save(job, old, 'system', session);
        }
        if (ext && job)
          await this.external.updateOne(
            filter,
            {
              $unset: { courierStage: 1 },
              ...(cfg.mode === 'RAPPIDEX' && {
                $set: { rappidexSyncAfter: now, ownIntake: false, rappidexNoLink: false },
              }),
            },
            options,
          );
        if (local && local.rappidexSyncStatus !== cfg.mode) {
          await this.orders.updateOne(
            filter,
            {
              $unset: { courierStage: 1, deliveryCode: 1 },
              $inc: { __v: 1 },
              $set: {
                rappidexSyncRequested: cfg.mode === 'RAPPIDEX',
                rappidexSyncStatus: cfg.mode === 'MANUAL' ? 'MANUAL' : 'PENDING',
                rappidexSyncNextAttemptAt: now,
                rappidexReleaseRequested: cfg.mode === 'RAPPIDEX' && local.status === 'READY',
              },
            },
            options,
          );
        }
        return;
      }
      if (local && local.rappidexSyncStatus !== 'OWN')
        await this.orders.updateOne(
          filter,
          {
            $set: { rappidexSyncStatus: 'OWN', rappidexSyncRequested: false, rappidexReleaseRequested: false },
            $inc: { __v: 1 },
          },
          options,
        );
      if (local && local.status !== 'READY') return;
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
          ext.status !== statuses.READY_TO_PICKUP ||
          !ext.acceptedInMenuFlow ||
          !ext.readyInMenuFlow)
      )
        return;
      if (ext && (!ext.destination?.address || ext.destination.requiresExternalCode)) {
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
      if (job && (job.stage === 'FREE' || (job.stage === 'WAITING' && !cfg.autoRelease))) return;
      const stage = cfg.autoRelease ? 'FREE' : 'WAITING';
      const j: Job = {
        ...filter,
        stage,
        version: job?.version ?? 0,
        number: local?.orderNumber || ext?.displayId || String(key),
        source: local ? (local.checkoutSource ?? 'POS') : 'IFOOD',
        neighborhood: local?.address?.neighborhood || ext?.destination?.neighborhood || '',
        fee: src.deliveryFeeCents ?? 0,
        ready: local?.readyAt ?? ext?.eventAt ?? now,
        code: !!local && cfg.requireCode,
      };
      if (local)
        await this.orders.updateOne(
          filter,
          {
            $set: { courierStage: stage, ...(j.code && { deliveryCode: String(randomInt(100000, 1000000)) }) },
            $inc: { __v: 1 },
          },
          options,
        );
      if (ext) await this.external.updateOne(filter, { $set: { courierStage: stage } }, options);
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
    if (j.price)
      await this.entries.insertOne(
        { ...base, _id: new Types.ObjectId(), key: 'ride:' + j._id, type: 'RIDE', amount: j.price },
        { session },
      );
    if (j.daily) {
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
      { ...courier, _id: id(actor.sub), restaurantId, active: true },
      { $set: { courierAvailable: value } },
    );
    if (!row.matchedCount) throw new ForbiddenException();
    this.gateway.courierChanged(actor.restaurantId, [actor.sub]);
    return { ok: true };
  }
  async command(actor: Actor, key: string, input: CommandDto) {
    const restaurantId = id(actor.restaurantId);
    const filter = { restaurantId, _id: id(key) };
    const merchant = actor.role === Role.RESTAURANT_ADMIN;
    const { action } = input;
    if (!merchant && (actor.employeePosition !== 'COURIER' || input.driver != null || input.manual != null))
      throw new ForbiddenException();
    const result = await this.db.transaction(async (session) => {
      const j = await this.jobs.findOne(filter, { session });
      if (!j || j.version !== input.version || j.closed || j.stage === 'TRANSFERRED') throw conflict();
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
          ext.destination?.requiresExternalCode ||
          !ext.destination?.address ||
          ![statuses.READY_TO_PICKUP, statuses.DISPATCHED, statuses.CONCLUDED].includes(ext.status) ||
          (ext.actionUntil && ext.actionUntil > new Date() && action !== 'ISSUE')
        )
          throw conflict();
        if (!active(j) && ext.status !== statuses.READY_TO_PICKUP) throw conflict();
      } else if (
        !local ||
        local.rappidexSyncStatus !== 'OWN' ||
        remoteLocal(local) ||
        local.fulfillment !== 'DELIVERY' ||
        !['READY', 'OUT_FOR_DELIVERY'].includes(local.status)
      )
        throw conflict();
      let previous: Id | undefined;
      if (['RELEASE', 'ASSIGN', 'ACCEPT'].includes(action)) {
        if (cfg.mode !== 'OWN') throw conflict();
        if (action === 'ACCEPT' ? merchant || j.stage !== 'FREE' : !merchant) throw new ForbiddenException();
        // Serialize routing changes with the store's current mode, and
        // assignments with all other writes to this employee's seat list.
        await this.shops.updateOne(
          { _id: restaurantId },
          { $inc: { logisticsRevision: 1 } },
          { session, timestamps: false },
        );
        if (merchant && input.manual != null) j.manual = input.manual;
        if (action === 'RELEASE') {
          if (j.stage !== 'WAITING') throw conflict();
          j.stage = 'FREE';
        } else {
          if (!['WAITING', 'FREE', 'ASSIGNED'].includes(j.stage)) throw conflict();
          const driver = id(merchant ? (input.driver ?? '') : actor.sub);
          if (j.driver?.equals(driver)) throw conflict();
          const member = { _id: driver, restaurantId, ...courier, active: true, courierAvailable: true };
          const user = await this.users
            .findOne(member)
            .select('name +courier +courierJobs')
            .session(session)
            .lean();
          const p = user?.courier;
          if (!p || !user || (user.courierJobs?.length ?? 0) >= p.limit)
            throw new ConflictException('Entregador indisponível ou no limite de entregas.');
          const price = payout(p, j.fee, j.neighborhood, j.manual);
          requirePrice(price);
          if (j.driver) {
            previous = j.driver;
            await this.releaseSeat(j, session);
          }
          await this.users.updateOne(member, { $addToSet: { courierJobs: j._id } }, { session });
          Object.assign(j, {
            driver,
            driverName: user.name,
            stage: 'ASSIGNED',
            assigned: new Date(),
            price,
            pay: p.pay,
            daily: ['DAILY', 'MIXED'].includes(p.pay) ? p.daily : 0,
            delayAt: new Date(Date.now() + cfg.delayMinutes * 60000),
          });
        }
      } else {
        if (merchant || String(j.driver) !== actor.sub || !active(j)) throw new ForbiddenException();
        if (action === 'ISSUE' && input.message?.trim()) {
          if (j.issue === input.message.trim()) throw conflict();
          j.issue = input.message.trim();
          await this.save(j, from, actor.sub, session, 'ISSUE');
          return {};
        }
        if (action === 'PICKED' && j.stage === 'ASSIGNED' && (!ext || ext.status === statuses.READY_TO_PICKUP)) {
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
      if (j.stage !== 'DONE') await this.save(j, from, actor.sub, session, action, previous);
      if (ext) {
        await this.external.updateOne(filter, { $set: { courierStage: j.stage } }, { session });
        if (j.stage === 'PICKED') return { dispatch: ext };
      }
      if (local) {
        if (j.stage === 'OUT' || j.stage === 'DONE') {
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
        return { announce: true };
      }
      return {};
    });
    if (result.invalid) throw new ConflictException('Código inválido. Após cinco erros, aguarde cinco minutos.');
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
    if (!ext || !this.validExternal(ext, await this.shop(filter.restaurantId))) throw conflict();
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
    await this.external.updateMany({restaurantId,orderType:'DELIVERY',deliveredBy:'MERCHANT',status:statuses.READY_TO_PICKUP},
      {$set:{courierDue:new Date()}},{timestamps:false});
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
          ['FREE', 'ASSIGN', 'PAID', 'CANCELLED', 'REPLACED'].some((a) => e.action.startsWith(a) || e.to === a)
        ) {
          const offer = e.to === 'FREE';
          const current =
            offer || e.action === 'ASSIGN'
              ? await this.jobs.findOne({ _id: e.target, restaurantId: e.restaurantId })
              : undefined;
          if (
            offer
              ? current?.stage === 'FREE'
              : e.action !== 'ASSIGN' ||
                (current?.stage === 'ASSIGNED' && e.users.includes(String(current.driver)))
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
      .find({ ...courier, restaurantId, ...(self ? { _id: driver, active: true } : {}) })
      .select('name phone email active courierAvailable +courier +courierJobs')
      .lean();
    const me = self ? people[0] : undefined;
    if (self && !me) throw new ForbiddenException();
    const available = !!me?.courierAvailable && (me.courierJobs?.length ?? 0) < (me?.courier?.limit ?? 0);
    const offset = ((q.page ?? 1) - 1) * 50;
    const date = (key: string) => zonedDateRange(key, today, store.timezone).start;
    const [open, closed, entries, alerts, stats, gains, daily] = await Promise.all([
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
      this.jobs
        .find({ ...filter, stage: q.stage ?? { $in: ['DONE', 'CANCELLED'] }, closed: range })
        .sort({ closed: -1 })
        .skip(offset)
        .limit(51)
        .toArray(),
      this.entries
        .find({ ...filter, at: range })
        .sort({ at: -1 })
        .skip(offset)
        .limit(51)
        .toArray(),
      this.events
        .find(
          { restaurantId, ...(self ? { users: actor.sub } : { merchant: true }) },
          { projection: { text: 1, at: 1 } },
        )
        .sort({ at: -1 })
        .limit(25)
        .toArray(),
      this.jobs
        .aggregate([
          { $match: { ...filter, stage: 'DONE', closed: range } },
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
      this.entries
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
      this.jobs.countDocuments({ ...filter, stage: 'DONE', closed: { $gte: date(today) } }),
    ]);
    const visible = open.filter(
      (j) =>
        active(j) ||
        (cfg.mode === 'OWN' &&
          (!self || (me?.courier && payout(me.courier, j.fee, j.neighborhood, j.manual) != null))),
    );
    const mine = visible.filter((j) => active(j) && (!self || String(j.driver) === actor.sub));
    const [local, ext] = await Promise.all([
      this.orders
        .find({
          restaurantId,
          _id: { $in: mine.filter((j) => j.source !== 'IFOOD').map((j) => j._id) },
          rappidexSyncStatus: 'OWN',
          status: { $in: ['READY', 'OUT_FOR_DELIVERY'] },
        })
        .select('phone address paymentMethod expectedChangeCents changeForCents totalCents needsChange')
        .lean(),
      this.external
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
      ready: j.ready,
      closed: j.closed,
      late: j.late,
      issue: j.issue,
      code: j.code,
      error: j.error,
      price: j.price ?? (me?.courier ? payout(me.courier, j.fee, j.neighborhood, j.manual) : j.manual),
      destination: destinations.get(String(j._id)),
      ...(!self && { driver: j.driver, driverName: j.driverName, fee: j.fee }),
    }));
    return {
      store: store.tradeName || store.name,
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
      people: people.map((u) => ({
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
              { $match: { ...filter, stage: 'DONE', closed: range } },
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
        .select('name tradeName billingPlanMode billingPlanId logisticsMode ownAllowed')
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
              done: { $sum: { $cond: [{ $eq: ['$stage', 'DONE'] }, 1, 0] } },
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
        .find({ logisticsError: { $gt: '' } })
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
              .map((o) => 'iFood #' + o.displayId + ' • ' + o.logisticsError),
          ],
        };
      });
    const countsByPlan=new Map<string,number>();
    for(const shop of shopRows)if(shop.planId)countsByPlan.set(shop.planId,(countsByPlan.get(shop.planId)??0)+1);
    return {
      automatic:automaticRouting(),shops:shopRows,
      plans:plans.map(p=>({id:p._id,name:p.name,enabled:!!p.ownAllowed,isDefault:p.isDefault===true,
        shopCount:countsByPlan.get(String(p._id))??0,tierCount:p.tiers?.length??0})),
    };
  }
}
