import {BadRequestException,ConflictException,Injectable,Logger,NotFoundException,OnModuleDestroy,OnModuleInit,ServiceUnavailableException} from '@nestjs/common';
import {InjectConnection,InjectModel} from '@nestjs/mongoose';
import {ClientSession,Connection,Model,Types} from 'mongoose';
import {OptionalIndexReadiness} from '../common/optional-index-readiness';
import {IFOOD_UUID,Restaurant} from '../common/schemas';
import {IfoodOrder,IfoodOrders,pdvConfigured,supportedOrderCode} from './ifood-orders';
import {IfoodLogisticsClient,LogisticsHttpError} from './ifood-logistics-client';
import {acceptedEvents,logisticsConfigured,TrialEvent} from './ifood-logistics-trial-policy';
import {IfoodLogisticsSessions} from './ifood-logistics-sessions';
import {LogisticsMode,OperationalMode} from './ifood-logistics-operational-policy';
import {hasRappidexTransport,homologationMerchants} from './ifood-logistics-policy';

type Evidence=TrialEvent&{restaurantId:Types.ObjectId;merchantId:string;orderId:string;intakeDue?:Date;attempts?:number;intakeDoneAt?:Date;intakeError?:string};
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
    // Reconciliation only; webhook remains the primary real-time channel.
    if(process.env.IFOOD_LOGISTICS_POLLING_ENABLED!=='false'){
      this.pollTimer=setInterval(()=>void this.poll().catch(()=>this.log.warn('Polling Logistics adiado.')),300000);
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
      .select('name tradeName +ifoodWidgetMerchantId +ifoodStoreName +ifoodPdvSince +ifoodLogisticsMode +ifoodLogisticsMerchantId +ifoodLogisticsSince').sort({name:1,_id:1}).lean();
    return {configured:logisticsConfigured(),pdvConfigured:pdvConfigured(),rappidexAvailable:hasRappidexTransport(),
      stores:rows.map(r=>({id:String(r._id),name:r.tradeName||r.name,merchantId:r.ifoodWidgetMerchantId||'',
        storeName:r.ifoodStoreName||r.tradeName||r.name,pdvEnabled:!!r.ifoodPdvSince,
        mode:r.ifoodLogisticsMerchantId===r.ifoodWidgetMerchantId?r.ifoodLogisticsMode??'OFF':'OFF'}))};
  }
  async configure(id:string,mode:LogisticsMode,productionApproved:boolean,merchantId?:string,storeName?:string){
    if(!/^[a-f0-9]{24}$/i.test(id))throw new BadRequestException('Loja inválida.');
    if(mode!=='OFF'&&!logisticsConfigured())
      throw new ServiceUnavailableException('Configure as credenciais do aplicativo Logistics.');
    const requested=merchantId?.trim().toLowerCase();
    if(requested!==undefined&&!IFOOD_UUID.test(requested))throw new BadRequestException('Merchant ID inválido.');
    if(mode==='LIVE'&&!productionApproved)throw new BadRequestException('Confirme que o aplicativo Logistics de produção está homologado e autorizado.');
    if(mode!=='OFF')await this.requireIndexes();
    const legacy=await this.legacy.active();
    if(legacy)throw new ConflictException('Encerre a sessão antiga antes de ativar o fluxo operacional.');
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
  async accept(body:unknown){
    if(!body||typeof body!=='object'||Array.isArray(body))throw new BadRequestException();
    const b=body as Record<string,any>;
    // Logistics receives events but does not manage store presence.
    if(b.code==='KEEPALIVE'||b.fullCode==='KEEPALIVE')return {merchantIds:[]};
    if(!acceptedEvents.has(b.fullCode))return;
    if(![b.id,b.orderId,b.merchantId].every(v=>typeof v==='string'&&IFOOD_UUID.test(v)))throw new BadRequestException();
    const at=new Date(b.createdAt);
    if(!Number.isFinite(at.getTime()))throw new BadRequestException();
    await this.requireIndexes();
    const merchantId=b.merchantId.toLowerCase(),orderId=b.orderId.toLowerCase();
    await this.db.transaction(async session=>{
      const store=await this.stores.findOne({blocked:false,ifoodWidgetMerchantId:merchantId,ifoodLogisticsMerchantId:merchantId,
        ifoodLogisticsMode:{$in:['TEST','LIVE']},ifoodLogisticsSince:{$lte:at}})
        .select('_id').session(session).lean();
      if(!store)return;
      const row:Evidence={restaurantId:store._id,merchantId,orderId,id:b.id.toLowerCase(),code:b.fullCode as string,at,
        ...(supportedOrderCode(b.fullCode)&&{intakeDue:new Date(),attempts:0})};
      // Persist only identifiers and event types, never delivery codes.
      await this.journal.updateOne({merchantId,id:row.id},{$setOnInsert:row},{upsert:true,session});
      const stored=await this.journal.findOne({merchantId,id:row.id},{session});
      if(!stored||stored.orderId!==orderId||stored.code!==row.code||String(stored.restaurantId)!==String(row.restaurantId))
        throw new ConflictException('Evento Logistics divergente.');
      await this.orders.updateOne({restaurantId:store._id,merchantId,orderId,logisticsChannel:{$in:['TEST','LIVE']}},
        {$set:{courierDue:new Date()}},{session,timestamps:false});
    });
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
          await this.journal.updateOne(match,{$set:{intakeDoneAt:new Date()},$unset:{intakeDue:1,intakeError:1}});
        }catch(error){
          const delay=error instanceof LogisticsHttpError&&error.status===429?error.retryMs:
            Math.min(300000,10000*Math.max(1,claimed.attempts??1));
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
    if(this.polling||!logisticsConfigured()||!this.readyForRecovery())return;
    this.polling=true;
    try{
      const stores=await this.stores.find({blocked:false,ifoodLogisticsMode:{$in:['TEST','LIVE']},ifoodLogisticsMerchantId:{$type:'string'}})
        .select('+ifoodLogisticsMerchantId').lean();
      const ids=[...new Set(stores.map(s=>s.ifoodLogisticsMerchantId).filter((id):id is string=>!!id&&IFOOD_UUID.test(id)))];
      for(let i=0;i<ids.length;i+=100){
        const batch=ids.slice(i,i+100);
        const events=await this.client.poll(batch);
        const ack:string[]=[];
        for(const event of events){
          if(typeof event?.id!=='string'||!IFOOD_UUID.test(event.id)||typeof event?.merchantId!=='string'||!batch.includes(event.merchantId.toLowerCase()))continue;
          try{await this.accept(event);ack.push(event.id);}catch{/* leave unacknowledged */}
        }
        if(ack.length)await this.client.acknowledge(ack);
      }
    }finally{this.polling=false;}
  }
  async events(order:Pick<IfoodOrder,'restaurantId'|'merchantId'|'orderId'|'placedAt'>,session?:ClientSession){
    await this.requireIndexes();
    return this.journal.find({restaurantId:order.restaurantId,merchantId:order.merchantId,orderId:order.orderId,at:{$gte:order.placedAt}},
      {session}).sort({at:1}).limit(200).toArray();
  }
}
