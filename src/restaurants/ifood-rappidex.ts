import { Body, Controller, HttpCode, Injectable, Logger, OnModuleDestroy, OnModuleInit, Post, UseGuards } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { IsMongoId, IsString, Matches } from 'class-validator';
import { Model, Types } from 'mongoose';
import { IFOOD_UUID, Restaurant } from '../common/schemas';
import { RappidexIntegrationGuard } from '../integrations/rappidex.guard';
import { OrdersGateway } from '../orders/orders.gateway';
import { statuses } from './ifood-actions';
import { logisticsConfigured } from './ifood-logistics-trial-policy';
import { channelFor } from './ifood-logistics-operational-policy';
import { canManage, IfoodOrder, pdvConfigured } from './ifood-orders';
import { DETACHED, homologationMerchants, isHomologationOrder } from './ifood-logistics-policy';
import { localIfoodReceipt } from '../integrations/rappidex-binding';

class OriginDto {
  @IsMongoId() restaurantId!: string;
  @IsString() @Matches(IFOOD_UUID) merchantId!: string;
  @IsString() @Matches(IFOOD_UUID) orderId!: string;
}

const remoteCandidate = { owner:{$in:[null,'UNRESOLVED','RAPPIDEX'] as const},courierStage:null,
  ownIntake:{$ne:true},rappidexLocalReserved:{$ne:true},rappidexStatus:{$ne:DETACHED} };
const ownDelivery = { orderType: 'DELIVERY', deliveredBy: 'MERCHANT' };
const deliveryStages = new Set(['AGUARDANDO_LIBERACAO', 'PENDENTE', 'ACAMINHO', 'CHEGOU_ESTABELECIMENTO',
  'COLETADO', 'CHEGOU_DESTINO', 'AGUARDANDO_CODIGO', 'FINALIZADO', 'CANCELADO', DETACHED]);
const finished = (stage?: string) => stage === 'FINALIZADO' || stage === 'CANCELADO' || stage === DETACHED;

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
      $or:[{ifoodPdvSince:{$type:'date'}},{ifoodLogisticsMerchantId:merchantId,ifoodLogisticsMode:{$in:['TEST','LIVE']},ifoodLogisticsSince:{$type:'date'}}] })
      .select('ifoodWidgetMerchantId ifoodPdvSince ifoodManagedMerchantId logisticsMode +ifoodLogisticsMerchantId +ifoodLogisticsMode +ifoodLogisticsSince').lean();
  }

  async origin(data: OriginDto) {
    if (!pdvConfigured()) return false;
    const store = await this.store(data.restaurantId, data.merchantId);
    if (!store?.ifoodPdvSince) return false;
    const key = { ...data, restaurantId: store._id, ...ownDelivery, placedAt: { $gte: store.ifoodPdvSince } };
    const read = () => this.orders.findOne(key).select('owner requestedMode test merchantId acceptedInMenuFlow actionUntil status rappidexStatus courierStage ownIntake rappidexNoLink').lean();
    let order = await read();
    // The Logistics import can race with the response to confirm.
    for (let i = 0; i < 5 && order?.status === statuses.PLACED && order.actionUntil &&
        order.actionUntil > new Date() && !order.acceptedInMenuFlow; i++) {
      await new Promise(resolve => setTimeout(resolve, 150));
      order = await read();
    }
    return (!order?.requestedMode || order.requestedMode==='RAPPIDEX') && !order?.courierStage && !order?.ownIntake && !order?.rappidexNoLink && order?.acceptedInMenuFlow === true && order.rappidexStatus !== DETACHED && !isHomologationOrder(order) && canManage(order, store);
  }

  onModuleInit() {
    if ((!pdvConfigured()&&!logisticsConfigured()) || !process.env.RAPPIDEX_API_URL || !process.env.RAPPIDEX_INTEGRATION_SECRET) return;
    this.timer = setInterval(() => void this.tick().catch(() => this.log.warn('Falha ao consultar a fila iFood da Rappidex.')), 3000);
    this.timer.unref();
  }
  onModuleDestroy() { clearInterval(this.timer); }

  async tick() {
    const base = process.env.RAPPIDEX_API_URL?.trim().replace(/\/+$/, '').replace(/\/api$/, '');
    const secret = process.env.RAPPIDEX_INTEGRATION_SECRET?.trim();
    if (this.running || (!pdvConfigured()&&!logisticsConfigured()) || !base || !secret) return;
    this.running = true;
    try {
      // Reserve work before network I/O. A new event invalidates the lease,
      // and a crashed worker leaves the order eligible for another attempt.
      // Old releases removed the retry date on a generic "not linked" reply
      // but left a logistics status on the order. Recover these records too.
      const due = await this.orders.find({ ...ownDelivery, ...remoteCandidate, $or: [
        {rappidexSyncAfter: { $lte: new Date() }},
        {rappidexSyncAfter:null,rappidexStatus:{$in:[...deliveryStages].filter(s=>!finished(s))}},
        {rappidexSyncAfter:null,rappidexStatus:null,rappidexDeliveryId:{$type:'string'}},
        {rappidexSyncAfter:null,rappidexStatus:null,
          status:{$in:[statuses.CONFIRMED,statuses.PREPARATION_STARTED,statuses.READY_TO_PICKUP,statuses.DISPATCHED]},
          $or:[{test:true},{merchantId:{$in:homologationMerchants()}}]},
      ] })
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
      _id: candidate._id, eventId: candidate.eventId, rappidexSyncAfter: candidate.rappidexSyncAfter ?? null, ...ownDelivery,...remoteCandidate,
    }, { $set: { rappidexSyncAfter: lease } }, { new: true, timestamps: false }).lean();
    if (!order) return;
    const key = { _id: order._id, eventId: order.eventId, rappidexSyncAfter: lease,requestedMode:order.requestedMode??null,...remoteCandidate };
    const age = Date.now() - order.eventAt.getTime();
    const closed = [statuses.CONCLUDED, statuses.CANCELLED].includes(order.status);
    const expired = age > (closed ? 30 * 60_000 : 24 * 60 * 60_000);
    const restaurantId = String(order.restaurantId);
    const { merchantId, orderId, rappidexDeliveryId: deliveryId } = order;
    const store = await this.store(restaurantId, merchantId);
    const test = isHomologationOrder(order);
    const knownDelivery = !!deliveryId || !!order.rappidexStatus;
    if ((expired && !knownDelivery && !test) || finished(order.rappidexStatus)) {
      await this.orders.updateOne(key, { $unset: { rappidexSyncAfter: 1 } }, { timestamps: false });
      return;
    }
    const operational=!!order.logisticsChannel&&store?.ifoodLogisticsMerchantId===merchantId&&
      store.ifoodLogisticsMode===order.logisticsChannel&&!!store.ifoodLogisticsSince&&order.placedAt>=store.ifoodLogisticsSince;
    if (!store || (!operational&&(!pdvConfigured()||!store.ifoodPdvSince||order.placedAt<store.ifoodPdvSince))) {
      // Park an inaccessible historical link instead of selecting it again
      // every three seconds and starving currently active stores.
      await this.orders.updateOne(key, knownDelivery || test
        ? { $set: { rappidexSyncAfter: new Date(Date.now()+60*60_000) } }
        : { $unset: { rappidexSyncAfter:1 } }, { timestamps:false });
      return;
    }
    // An official ready event can also come from Gestor. Release only an
    // existing remote delivery in that case, never manufacture a PDV action.
    const explicitRemote=order.requestedMode==='RAPPIDEX'&&!!deliveryId&&order.owner==='RAPPIDEX';
    const managed=!!store.ifoodPdvSince&&pdvConfigured()&&canManage(order,store)&&
      order.acceptedInMenuFlow&&order.readyInMenuFlow;
    const ready = !test && !order.courierStage && !order.ownIntake && !order.rappidexNoLink &&
      (!order.requestedMode||order.requestedMode==='RAPPIDEX') && (managed||explicitRemote) &&
      order.status === statuses.READY_TO_PICKUP && (!order.actionUntil || order.actionUntil <= new Date()) &&
      (!order.rappidexStatus || order.rappidexStatus === 'AGUARDANDO_LIBERACAO');
    if (ready && !await this.orders.exists({ ...key, status: statuses.READY_TO_PICKUP,
      actionUntil: order.actionUntil ?? null })) return;
    const mode=order.requestedMode??store.logisticsMode;
    const localOwner=mode==='OWN'?'OWN':mode==='MANUAL'?'MANUAL':'UNRESOLVED';
    if(mode==='OWN'&&!order.logisticsChannel&&!knownDelivery&&!closed&&logisticsConfigured()&&
      channelFor(store,order,test)){
      // An older PDV-only projection must receive its official Logistics
      // details before claiming the local fleet. Reconciliation attaches
      // the channel; do not accidentally resolve it to manual in the meantime.
      await this.orders.updateOne(key,{$set:{rappidexSyncAfter:new Date(Date.now()+15000),
        logisticsError:'Aguardando importação dos dados de entrega do iFood'}},{timestamps:false});
      return;
    }
    const confirmedTestLocal=order.test===true&&order.logisticsChannel==='TEST'&&operational&&!knownDelivery&&!closed&&
      (mode==='OWN'||mode==='MANUAL');
    let remoteHttp:number|undefined;
    try {
      const request=async(action:'ISOLATE_TEST'|'STATUS'|'READY',reserveLocal:boolean)=>{
        const response=await fetch(base+'/api/integrations/menuflow/ifood/sync',{
          method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
          headers:{'Content-Type':'application/json',Authorization:'Bearer '+secret},
          body:JSON.stringify({restaurantId,merchantId,orderId,deliveryId,action,reserveLocal}),
        });
        remoteHttp=response.status;
        if(!response.ok||response.status===202)throw new Error('remote request not confirmed');
        return await response.json();
      };
      let result:any;
      let attemptedReservation=false;
      try{
        result=await request(test?'ISOLATE_TEST':ready?'READY':'STATUS',
          order.requestedMode!=='RAPPIDEX'&&!test&&!closed&&(operational&&[statuses.CONFIRMED,statuses.PREPARATION_STARTED,statuses.READY_TO_PICKUP].includes(order.status)||
            order.acceptedInMenuFlow===true&&canManage(order,store)));
      }catch(error){
        // Separate apps can deny the remote provider lookup of a test order.
        // The existing durable reservation endpoint is a safe alternative,
        // not a bypass: it only succeeds if no remote link can compete.
        if(!confirmedTestLocal||![400,403,404,409,422,500,502,503,504].includes(remoteHttp??0))throw error;
        attemptedReservation=true;
        result=await request('STATUS',true);
      }
      if(!attemptedReservation&&confirmedTestLocal&&result?.found===false&&result.linked===false&&result.isolated!==true&&
        !localIfoodReceipt(result,restaurantId,merchantId,orderId))
        result=await request('STATUS',true);
      const checked={rappidexCheckedAt:new Date()};
      if (result?.found === false) {
        // Only a positive receipt for the exact test order may authorize
        // direct dispatch when no Logistics record has ever been observed.
        if (test && !knownDelivery && result.isolated === true && result.linked===false &&
            result.orderId === orderId && result.merchantId === merchantId) {
          const owner=mode==='RAPPIDEX'?'UNRESOLVED':mode==='MANUAL'?'MANUAL':
            order.logisticsChannel?'OWN':'MANUAL';
          const saved = await this.orders.updateOne(key, {
            $set: {...checked,owner,...(owner==='UNRESOLVED'?{logisticsError:'Selecione o app Menu Flow ou entrega manual para esta operação isolada.',
              rappidexSyncAfter:new Date(Date.now()+300000)}:
              {rappidexStatus:DETACHED,rappidexTestIsolated:true,courierDue:new Date()})},
            ...(owner!=='UNRESOLVED'&&{$unset:{rappidexSyncAfter:1,logisticsError:1}}),
          }, {timestamps:false});
          if (saved.modifiedCount) this.gateway.notifyIfoodChange(restaurantId);
          return;
        }
        if(confirmedTestLocal&&localIfoodReceipt(result,restaurantId,merchantId,orderId)){
          const saved=await this.orders.updateOne(key,{$set:{...checked,owner:localOwner,courierDue:new Date(),
            rappidexNoLink:true,rappidexLocalReserved:true,rappidexTestIsolated:true},
            $unset:{rappidexSyncAfter:1,logisticsError:1}},{timestamps:false});
          if(saved.modifiedCount)this.gateway.notifyIfoodChange(restaurantId);
          return;
        }
        // A generic no-link response cannot clear an existing delivery.
        // It might be assigned, orphaned, or awaiting the new backend.
        if (!localIfoodReceipt(result,restaurantId,merchantId,orderId) || knownDelivery || test || mode==='RAPPIDEX') await this.orders.updateOne(key, { $set: {
          ...checked,logisticsError:'Responsabilidade logística pendente',rappidexSyncAfter: new Date(Date.now() + (age < 120_000 ? 5000 : 60_000)),
        } }, { timestamps: false });
        else {
          const saved = await this.orders.updateOne(key, { $set:{...checked,owner:localOwner,courierDue:new Date(),rappidexNoLink:true,rappidexLocalReserved:true}, $unset: { rappidexSyncAfter: 1, logisticsError:1 } }, { timestamps: false });
          if (saved.modifiedCount) this.gateway.notifyIfoodChange(restaurantId);
        }
        return;
      }
      if (result?.found !== true || result.orderId !== orderId || result.merchantId !== merchantId ||
          typeof result.deliveryId !== 'string' || !IFOOD_UUID.test(result.deliveryId) || (deliveryId && result.deliveryId !== deliveryId) ||
          !deliveryStages.has(result.status)) throw new Error();
      const progression=[...deliveryStages];
      if(order.rappidexStatus&&progression.indexOf(result.status)<progression.indexOf(order.rappidexStatus))
        throw new Error('Regressão de status remoto');
      const saved = await this.orders.updateOne(key, {
        $set: { ...checked,owner:result.status===DETACHED?localOwner:'RAPPIDEX', ...(result.status===DETACHED && {courierDue:new Date(),...(test&&{rappidexTestIsolated:true})}),rappidexNoLink:false,rappidexLocalReserved:false,logisticsError:'',rappidexDeliveryId: result.deliveryId, rappidexStatus: result.status,
          ...(!finished(result.status) && { rappidexSyncAfter: new Date(Date.now() + 10000) }) },
        ...(finished(result.status) && { $unset: { rappidexSyncAfter: 1 } }),
      }, { timestamps: false });
      if (saved.modifiedCount && order.rappidexStatus !== result.status) this.gateway.notifyIfoodChange(restaurantId);
    } catch {
      const message=remoteHttp===401?'Autenticação do Rappidex não confirmada (HTTP 401)':
        remoteHttp===403?'Acesso negado pelo Rappidex (HTTP 403)':
        remoteHttp===404?'Rota de integração do Rappidex não encontrada (HTTP 404)':
        remoteHttp&&remoteHttp>=400?'Sem confirmação do Rappidex (HTTP '+remoteHttp+')':
        'Sem confirmação do Rappidex';
      await this.orders.updateOne(key,{$set:{logisticsError:message}},{timestamps:false});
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
