import { ifoodApplicationMode, sharedIfoodApplication } from './ifood-application-mode';
import {BadRequestException,ConflictException,Injectable,Logger,NotFoundException,OnModuleDestroy,OnModuleInit,ServiceUnavailableException} from '@nestjs/common';
import {InjectConnection,InjectModel} from '@nestjs/mongoose';
import {ClientSession,Connection,Model,Types} from 'mongoose';
import {OptionalIndexReadiness} from '../common/optional-index-readiness';
import {IFOOD_UUID,Restaurant} from '../common/schemas';
import {IfoodOrder,IfoodOrders,eventMode,pdvConfigured,supportedOrderCode} from './ifood-orders';
import {statuses} from './ifood-actions';
import {IfoodLogisticsClient,LogisticsHttpError} from './ifood-logistics-client';
import {acceptedEvents,logisticsConfigured,TrialEvent} from './ifood-logistics-trial-policy';
import {IfoodLogisticsSessions} from './ifood-logistics-sessions';
import {LogisticsMode,OperationalMode} from './ifood-logistics-operational-policy';
import {exclusiveWindow,hasRappidexTransport,homologationMerchants} from './ifood-logistics-policy';

type Evidence=TrialEvent&{receivedAt?:Date;source?:'WEBHOOK'|'POLLING'|'PDV_REPLAY';restaurantId:Types.ObjectId;merchantId:string;orderId:string;intakeDue?:Date;attempts?:number;intakeDoneAt?:Date;intakeError?:string};
@Injectable()
export class IfoodLogisticsOperational implements OnModuleInit,OnModuleDestroy{
  constructor(@InjectConnection() private db:Connection,
    @InjectModel(Restaurant.name) private stores:Model<Restaurant>,
    @InjectModel(IfoodOrder.name) private orders:Model<IfoodOrder>,
    private client:IfoodLogisticsClient,private legacy:IfoodLogisticsSessions,private readonly pdv:IfoodOrders){}
  private get journal(){return this.db.db!.collection<Evidence>('ifood_logistics_operational_events');}
  private readonly log = new Logger(IfoodLogisticsOperational.name);
  private readonly indexes = new OptionalIndexReadiness(async () => {
    await this.journal.createIndex({merchantId:1,id:1},{unique:true});
    await this.journal.createIndex({restaurantId:1,merchantId:1,orderId:1,at:1});
    await this.journal.createIndex({intakeDue:1},{sparse:true});
  }, () => this.log.error('Índices Logistics indisponíveis; operações oficiais bloqueadas até nova tentativa.'));
  private timer?:NodeJS.Timeout;
  private pollTimer?:NodeJS.Timeout;
  private draining=false;
  private polling=false;
  onModuleInit(){
    if(!logisticsConfigured())return;
    this.indexes.start();
    this.timer=setInterval(()=>void this.drainIntake().catch(()=>this.log.warn('Entrada Logistics adiada.')),2000);
    this.timer.unref();
    // Shared credentials already have a single consumer in IfoodWebhook.
    // Independent webhook stores only need the slower reconciliation cycle.
    if(!sharedIfoodApplication()&&process.env.IFOOD_LOGISTICS_POLLING_ENABLED!=='false'){
      this.pollTimer=setInterval(()=>void this.poll().catch(()=>this.log.warn('Polling Logistics adiado.')),eventMode()==='polling'?30000:300000);
      this.pollTimer.unref();
    }
  }
  onModuleDestroy(){clearInterval(this.timer);clearInterval(this.pollTimer);}
  readyForRecovery(){ this.indexes.start(); return this.indexes.ready; }
  private async requireIndexes(){
    if(!await this.indexes.wait())throw new ServiceUnavailableException('iFood Logistics temporariamente indisponível. Tente novamente.');
  }
  async config(){
    const rows=await this.stores.find({blocked:false})
      .select('name tradeName logisticsMode autoRelease +ifoodWidgetMerchantId +ifoodStoreName +ifoodPdvSince +ifoodLogisticsMode +ifoodLogisticsMerchantId +ifoodLogisticsSince').sort({name:1,_id:1}).lean();
    // Summaries contain no customer data. Group by both tenant and merchant
    // so an old binding cannot populate a new merchant's diagnosis.
    const ids=rows.map(r=>r._id);
    const key={restaurantId:'$restaurantId',merchantId:'$merchantId'};
    const scope={restaurantId:{$in:ids}};
    const countIf=(field:string)=>({$sum:{$cond:[{$ifNull:[field,false]},1,0]}});
    const [orders,logistics,pdv,drivers]=await Promise.all([
      this.orders.aggregate([{$match:scope},{$group:{_id:key,count:{$sum:1},last:{$max:'$createdAt'},
        lastPdv:{$max:'$pdvImportedAt'},lastLogistics:{$max:'$logisticsImportedAt'},lastRemote:{$max:'$rappidexCheckedAt'},
        unresolved:{$sum:{$cond:[{$and:[{$eq:['$owner','UNRESOLVED']},{$not:[{$in:['$status',['Concluído','Cancelado']]}]}]},1,0]}}}}]),
      this.journal.aggregate([{$match:scope},{$group:{_id:key,last:{$max:'$at'},pending:countIf('$intakeDue'),errors:countIf('$intakeError')}}]).toArray(),
      this.db.model('IfoodWebhookEvent').aggregate([{$match:scope},{$group:{_id:key,last:{$max:'$eventAt'},pending:countIf('$nextAttemptAt'),errors:countIf('$failedAt')}}]),
      this.db.model('User').aggregate([{$match:{role:'EMPLOYEE',employeePosition:'COURIER',active:true,deletedAt:null}},
        {$group:{_id:{$toString:'$restaurantId'},count:{$sum:1}}}]),
    ]);
    const index=(values:Record<string,any>[])=>new Map(values.map(row=>[String(row._id.restaurantId)+':'+row._id.merchantId,row]));
    const stats=index(orders),events=index(logistics),queue=index(pdv);
    const fleet=new Map(drivers.map(row=>[row._id,row.count]));
    return {configured:logisticsConfigured(),pdvConfigured:pdvConfigured(),rappidexAvailable:hasRappidexTransport(),
      applicationMode:ifoodApplicationMode(),sharedApplication:sharedIfoodApplication(),
      eventMode:eventMode(),polling:sharedIfoodApplication()?eventMode()==='polling':process.env.IFOOD_LOGISTICS_POLLING_ENABLED!=='false',
      stores:rows.map(r=>{
        const id=String(r._id),merchantId=r.ifoodWidgetMerchantId||'',k=id+':'+merchantId;
        const stat=stats.get(k),event=events.get(k),inbox=queue.get(k);
        return {id,name:r.tradeName||r.name,merchantId,logisticsMode:r.logisticsMode,autoRelease:r.autoRelease!==false,
        drivers:fleet.get(id)??0,exclusiveUntil:exclusiveWindow(id,merchantId,new Date()),
        received:stat?.count??0,lastImport:stat?.last,lastPdv:stat?.lastPdv,lastLogistics:stat?.lastLogistics,lastRemote:stat?.lastRemote,
        unresolved:stat?.unresolved??0,lastEvent:event?.last,lastWebhook:inbox?.last,
        pending:(event?.pending??0)+(inbox?.pending??0),errors:(event?.errors??0)+(inbox?.errors??0),
        storeName:r.ifoodStoreName||r.tradeName||r.name,pdvEnabled:!!r.ifoodPdvSince,
        mode:r.ifoodLogisticsMerchantId===r.ifoodWidgetMerchantId?r.ifoodLogisticsMode??'OFF':'OFF'};})};
  }
  async configure(id:string,mode:LogisticsMode,productionApproved:boolean,merchantId?:string,storeName?:string){
    if(!/^[a-f0-9]{24}$/i.test(id))throw new BadRequestException('Loja inválida.');
    if(mode!=='OFF'&&!logisticsConfigured())
      throw new ServiceUnavailableException('Configure as credenciais do aplicativo Logistics.');
    const requested=merchantId?.trim().toLowerCase();
    if(requested!==undefined&&!IFOOD_UUID.test(requested))throw new BadRequestException('Merchant ID inválido.');
    if(mode==='LIVE'&&ifoodApplicationMode()==='shared')throw new ConflictException('Para produção, configure aplicativos PDV e Logistics independentes.');
    if(mode==='LIVE'&&!productionApproved)throw new BadRequestException('Confirme que o aplicativo Logistics de produção está homologado e autorizado.');
    if(mode!=='OFF')await this.requireIndexes();
    const legacy=await this.legacy.active();
    if(legacy&&String(legacy.restaurantId)===id)throw new ConflictException('Encerre a sessão antiga antes de ativar o fluxo operacional.');
    try{return await this.db.transaction(async session=>{
      const store=await this.stores.findOne({_id:id,blocked:false})
        .select('+ifoodWidgetMerchantId +ifoodStoreName +ifoodPdvSince +ifoodManagedMerchantId +ifoodLogisticsMode +ifoodLogisticsMerchantId +ifoodLogisticsSince')
        .session(session).lean();
      if(!store)throw new NotFoundException('Loja não encontrada.');
      const merchant=requested||store.ifoodWidgetMerchantId;
      if(mode==='OFF'&&!merchant)return {ok:true};
      if(!merchant||!IFOOD_UUID.test(merchant))throw new BadRequestException('Informe o Merchant ID da loja.');
      if(store.ifoodWidgetMerchantId&&store.ifoodWidgetMerchantId!==merchant)
        throw new ConflictException('A loja já possui outro Merchant ID. Desative e desvincule as integrações anteriores antes de alterar.');
      if(mode==='LIVE'&&homologationMerchants().includes(merchant))
        throw new ConflictException('Merchant de teste não pode ser usado em produção.');
      if(store.ifoodLogisticsMode===mode&&store.ifoodLogisticsMerchantId===merchant){
        if(storeName?.trim())await this.stores.updateOne({_id:store._id},{$set:{ifoodStoreName:storeName.trim()},$inc:{ifoodRevision:1}},{session,runValidators:true});
        return {ok:true};
      }
      if(await this.orders.exists({restaurantId:store._id,logisticsChannel:{$in:['TEST','LIVE']},status:{$nin:['Concluído','Cancelado']}}).session(session)||
         await this.db.db!.collection('courier_jobs').findOne({restaurantId:store._id,'logistics.mode':{$in:['TEST','LIVE']},stage:{$nin:['DONE','CANCELLED','TRANSFERRED']}},{session}))
        throw new ConflictException('Conclua as entregas Logistics em aberto antes de alterar o vínculo.');
      // Guard against an old session being orphaned.
      if(await this.db.db!.collection('ifood_logistics_trials').findOne({restaurantId:store._id,terminal:{$exists:false},$or:[{step:{$gt:0}},{pending:{$exists:true}}]},{session}))
        throw new ConflictException('Há operações da sessão anterior pendentes de conciliação.');
      // Common merchant identity is unique across tenants. Do not enable PDV
      // or Widget, nor grant Order API permission, as a side effect of Logistics.
      await this.stores.updateOne({_id:store._id},
        {$set:{ifoodWidgetMerchantId:merchant,ifoodStoreName:storeName?.trim()||store.ifoodStoreName||store.tradeName||store.name,
          ifoodLogisticsMode:mode,ifoodLogisticsMerchantId:merchant,ifoodLogisticsSince:new Date()},
          $inc:{logisticsRevision:1,ifoodRevision:1}},{session,runValidators:true});
      return {ok:true};
    });}catch(error){
      if((error as {code?:number}).code===11000)throw new ConflictException('Merchant ID já vinculado a outra loja.');
      throw error;
    }
  }
  async storeStatus(id:string){
    const store=await this.stores.findOne({_id:id,blocked:false}).select('+ifoodWidgetMerchantId +ifoodLogisticsMerchantId +ifoodLogisticsMode').lean();
    if(!store)throw new NotFoundException('Loja indisponível.');
    const mode=store.ifoodLogisticsMerchantId===store.ifoodWidgetMerchantId?store.ifoodLogisticsMode??'OFF':'OFF';
    const last=mode!=='OFF'?await this.journal.find({restaurantId:store._id,merchantId:store.ifoodWidgetMerchantId}).sort({at:-1}).limit(1).next():null;
    return {configured:logisticsConfigured(),mode,lastEvent:last?.code,lastEventAt:last?.at};
  }
  async diagnostic(id:string){
    const store=await this.stores.findOne({_id:id,blocked:false}).select('+ifoodWidgetMerchantId +ifoodLogisticsMerchantId +ifoodLogisticsMode').lean();
    if(!store||store.ifoodLogisticsMode==='OFF'||!store.ifoodLogisticsMode||store.ifoodLogisticsMerchantId!==store.ifoodWidgetMerchantId)
      throw new NotFoundException('Logistics não habilitado.');
    let oauth=false;let status:number|undefined;
    try{await this.client.accessToken();oauth=true;}catch(e){if(e instanceof LogisticsHttpError)status=e.status;}
    const last=await this.journal.find({restaurantId:store._id,merchantId:store.ifoodWidgetMerchantId}).sort({at:-1}).limit(1).next();
    const scope={restaurantId:store._id,merchantId:store.ifoodWidgetMerchantId};
    const [order,pendingIntake,lastIntake]=await Promise.all([
      this.orders.findOne({...scope,logisticsChannel:store.ifoodLogisticsMode}).sort({placedAt:-1}).lean(),
      this.journal.countDocuments({...scope,intakeDue:{$exists:true}}),
      this.journal.find({...scope,$or:[{intakeDoneAt:{$exists:true}},{intakeError:{$exists:true}}]}).sort({at:-1}).limit(1).next(),
    ]);
    let details:'NOT_CHECKED'|'VERIFIED'|'DENIED'|'ERROR'='NOT_CHECKED';
    if(oauth&&order)try{
      const d=await this.client.details(order.orderId);
      details=d?.id===order.orderId&&d?.merchant?.id===order.merchantId?'VERIFIED':'ERROR';
    }catch(e){status=e instanceof LogisticsHttpError?e.status:undefined;details=status===403?'DENIED':'ERROR';}
    return {oauth,details,httpStatus:status,lastEvent:last?.code,lastEventAt:last?.at,mode:store.ifoodLogisticsMode,
      pendingIntake,lastIntakeAt:lastIntake?.intakeDoneAt,lastIntakeError:lastIntake?.intakeError};
  }
  async accept(body:unknown,source:'WEBHOOK'|'POLLING'|'PDV_REPLAY'='WEBHOOK'){
    if(!body||typeof body!=='object'||Array.isArray(body))throw new BadRequestException();
    const b=body as Record<string,any>;
    // Logistics receives events but does not manage store presence.
    if(b.code==='KEEPALIVE'||b.fullCode==='KEEPALIVE')return {merchantIds:[]};
    if(typeof b.fullCode!=='string'||!b.fullCode)throw new BadRequestException();
    if(!acceptedEvents.has(b.fullCode))return;
    if(![b.id,b.orderId,b.merchantId].every(v=>typeof v==='string'&&IFOOD_UUID.test(v)))throw new BadRequestException();
    const at=new Date(b.createdAt);
    if(typeof b.createdAt!=='string'||!Number.isFinite(at.getTime()))throw new BadRequestException();
    await this.requireIndexes();
    const merchantId=b.merchantId.toLowerCase(),orderId=b.orderId.toLowerCase();
    return this.db.transaction(async session=>{
      const store=await this.stores.findOne({blocked:false,ifoodWidgetMerchantId:merchantId,ifoodLogisticsMerchantId:merchantId,
        ifoodLogisticsMode:{$in:sharedIfoodApplication()?['TEST']:['TEST','LIVE']},ifoodLogisticsSince:{$lte:at}})
        .select('_id').session(session).lean();
      if(!store)return;
      const row:Evidence={source,receivedAt:new Date(),restaurantId:store._id,merchantId,orderId,id:b.id.toLowerCase(),code:b.fullCode as string,at,
        ...(supportedOrderCode(b.fullCode)&&{intakeDue:new Date(),attempts:0})};
      // Persist only identifiers and event types, never delivery codes.
      await this.journal.updateOne({merchantId,id:row.id},{$setOnInsert:row},{upsert:true,session});
      const stored=await this.journal.findOne({merchantId,id:row.id},{session});
      if(!stored||stored.orderId!==orderId||stored.code!==row.code||+stored.at!==+at||String(stored.restaurantId)!==String(row.restaurantId))
        throw new ConflictException('Evento Logistics divergente.');
      await this.orders.updateOne({restaurantId:store._id,merchantId,orderId,logisticsChannel:{$in:['TEST','LIVE']}},
        {$set:{courierDue:new Date()}},{session,timestamps:false});
      return {persisted:true as const};
    });
  }
  async requeuePdv(order:IfoodOrder){
    if(!logisticsConfigured())return;
    const code=Object.keys(statuses).find(key=>statuses[key]===order.status);
    if(!code||!['CONFIRMED','PREPARATION_STARTED','READY_TO_PICKUP'].includes(code))return;
    const result=await this.accept({id:order.eventId,orderId:order.orderId,merchantId:order.merchantId,
      fullCode:code,createdAt:order.eventAt.toISOString()},'PDV_REPLAY');
    if(result&&'persisted' in result&&result.persisted)
      await this.journal.updateOne({restaurantId:order.restaurantId,merchantId:order.merchantId,orderId:order.orderId,
        id:order.eventId,intakeDue:{$exists:false}},{$set:{intakeDue:new Date()},$unset:{intakeDoneAt:1,intakeError:1}});
  }
  /** Import independently of PDV using durable event claims and the Logistics token.
   * Network work never happens in the webhook or MongoDB transaction. */
  async drainIntake(){
    if(this.draining||!logisticsConfigured()||!this.readyForRecovery())return;
    this.draining=true;
    try{
      const due=await this.journal.find({intakeDue:{$lte:new Date()}}).sort({intakeDue:1}).limit(20).toArray();
      for(let offset=0;offset<due.length;offset+=4)await Promise.all(due.slice(offset,offset+4).map(async candidate=>{
        const lease=new Date(Date.now()+60000);
        const key={merchantId:candidate.merchantId,id:candidate.id};
        const claimed=await this.journal.findOneAndUpdate({...key,intakeDue:candidate.intakeDue},
          {$set:{intakeDue:lease},$inc:{attempts:1}},{returnDocument:'after'});
        if(!claimed)return;
        const match={...key,intakeDue:lease};
        try{
          const store=await this.stores.findOne({_id:claimed.restaurantId,blocked:false,ifoodWidgetMerchantId:claimed.merchantId,
            ifoodLogisticsMerchantId:claimed.merchantId,ifoodLogisticsMode:{$in:['TEST','LIVE']},ifoodLogisticsSince:{$lte:claimed.at}})
            .select('+ifoodLogisticsMode +ifoodLogisticsSince').lean();
          if(sharedIfoodApplication()&&store?.ifoodLogisticsMode==='LIVE'){
            // Do not discard an old production event when switching credentials.
            await this.journal.updateOne(match,{$set:{intakeDue:new Date(Date.now()+300000),intakeError:'Aguardando credenciais de produção independentes.'}});
            return;
          }
          if(store?.ifoodLogisticsSince&&(store.ifoodLogisticsMode==='TEST'||store.ifoodLogisticsMode==='LIVE')){
            const details=await this.client.details(claimed.orderId);
            if(details?.id?.toLowerCase()!==claimed.orderId||details?.merchant?.id?.toLowerCase()!==claimed.merchantId)
              throw new Error('Logistics order identity mismatch');
            const placedAt=new Date(details.createdAt);
            // Orders that predate the explicit activation are not adopted.
            if(Number.isFinite(placedAt.getTime())&&placedAt<store.ifoodLogisticsSince){
              await this.journal.updateOne(match,{$set:{intakeDoneAt:new Date(),intakeError:'Pedido anterior à ativação do vínculo.'},$unset:{intakeDue:1}});
              return;
            }
            if(!await this.pdv.receive({_id:store._id,ifoodWidgetMerchantId:claimed.merchantId,ifoodPdvSince:store.ifoodLogisticsSince},
              {id:claimed.id,merchantId:claimed.merchantId,orderId:claimed.orderId,fullCode:claimed.code,createdAt:claimed.at.toISOString()},
              {details,mode:store.ifoodLogisticsMode as OperationalMode}))
              throw new Error('Logistics projection not accepted');
          }
          if(claimed.receivedAt)this.log.log({event:'ifood.logistics.projection',source:claimed.source,
            elapsedMs:Date.now()-claimed.receivedAt.getTime(),attempt:claimed.attempts});
          await this.journal.updateOne(match,{$set:{intakeDoneAt:new Date()},$unset:{intakeDue:1,intakeError:1}});
        }catch(error){
          const delay=error instanceof LogisticsHttpError&&error.status===429?error.retryMs:
            Math.min(300000,5000*2**Math.min(6,claimed.attempts??1));
          const intakeError=error instanceof LogisticsHttpError
            ? (error.status===403?'Merchant sem autorização no aplicativo Logistics (HTTP 403).':'Consulta Logistics: HTTP '+error.status+'.')
            : 'Detalhes do pedido ainda indisponíveis ou incompatíveis.';
          await this.journal.updateOne(match,{$set:{intakeDue:new Date(Date.now()+delay),intakeError}});
          this.log.warn('Pedido Logistics aguardando nova consulta de detalhes.');
        }
      }));
    }finally{this.draining=false;}
  }
  async poll(){
    if(this.polling||sharedIfoodApplication()||!logisticsConfigured()||!this.readyForRecovery())return;
    this.polling=true;
    try{
      const stores=await this.stores.find({blocked:false,ifoodLogisticsMode:{$in:['TEST','LIVE']},ifoodLogisticsMerchantId:{$type:'string'}})
        .select('+ifoodLogisticsMerchantId').lean();
      const ids=[...new Set(stores.map(s=>s.ifoodLogisticsMerchantId).filter((id):id is string=>!!id&&IFOOD_UUID.test(id)))];
      for(let i=0;i<ids.length;i+=100){
        const batch:string[]=[];
        const now=new Date();
        for(const merchant of ids.slice(i,i+100)){
          const claim=await this.stores.updateOne({blocked:false,ifoodWidgetMerchantId:merchant,ifoodLogisticsMerchantId:merchant,
            ifoodLogisticsMode:{$in:['TEST','LIVE']},ifoodLogisticsSince:{$type:'date'},
            $or:[{ifoodLogisticsPollAfter:null},{ifoodLogisticsPollAfter:{$lte:now}}]},
            {$set:{ifoodLogisticsPollAfter:new Date(+now+(eventMode()==='polling'?30000:60000))}},{timestamps:false});
          if(claim.modifiedCount)batch.push(merchant);
        }
        if(!batch.length)continue;
        try{
        const events=await this.client.poll(batch);
        const ack:string[]=[];
        for(const event of events){
          if(typeof event?.id!=='string'||!IFOOD_UUID.test(event.id)||typeof event?.merchantId!=='string'||!batch.includes(event.merchantId.toLowerCase()))continue;
          try{
            const result=await this.accept(event,'POLLING');
            if(result&&'persisted' in result&&result.persisted)ack.push(event.id);
          }catch{this.log.warn('Evento Logistics não persistido. ACK retido.');}
        }
        if(ack.length)await this.client.acknowledge([...new Set(ack)]);
        }catch(error){
          this.log.warn({event:'ifood.logistics.poll_failed',status:error instanceof LogisticsHttpError?error.status:undefined});
          if(error instanceof LogisticsHttpError&&error.status===429){
            // Share Retry-After with other instances polling this application.
            await this.stores.updateMany({ifoodLogisticsMerchantId:{$in:ids},ifoodLogisticsMode:{$in:['TEST','LIVE']}},
              {$max:{ifoodLogisticsPollAfter:new Date(Date.now()+Math.max(30000,error.retryMs))}},{timestamps:false});
            return;
          }
        }
      }
    }finally{this.polling=false;}
  }
  async events(order:Pick<IfoodOrder,'restaurantId'|'merchantId'|'orderId'|'placedAt'>,session?:ClientSession){
    await this.requireIndexes();
    return this.journal.find({restaurantId:order.restaurantId,merchantId:order.merchantId,orderId:order.orderId,at:{$gte:order.placedAt}},
      {session}).sort({at:1}).limit(200).toArray();
  }
}
