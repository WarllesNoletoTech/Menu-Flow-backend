import {BadRequestException,ConflictException,Injectable,Logger,NotFoundException,OnModuleInit,ServiceUnavailableException} from '@nestjs/common';
import {InjectConnection,InjectModel} from '@nestjs/mongoose';
import {ClientSession,Connection,Model,Types} from 'mongoose';
import {OptionalIndexReadiness} from '../common/optional-index-readiness';
import {IFOOD_UUID,Restaurant} from '../common/schemas';
import {IfoodOrder,pdvConfigured} from './ifood-orders';
import {IfoodLogisticsClient,LogisticsHttpError} from './ifood-logistics-client';
import {acceptedEvents,logisticsConfigured,TrialEvent} from './ifood-logistics-trial-policy';
import {IfoodLogisticsSessions} from './ifood-logistics-sessions';
import {LogisticsMode} from './ifood-logistics-operational-policy';
import {hasRappidexTransport,homologationMerchants} from './ifood-logistics-policy';

type Evidence=TrialEvent&{restaurantId:Types.ObjectId;merchantId:string;orderId:string};
@Injectable()
export class IfoodLogisticsOperational implements OnModuleInit{
  constructor(@InjectConnection() private db:Connection,
    @InjectModel(Restaurant.name) private stores:Model<Restaurant>,
    @InjectModel(IfoodOrder.name) private orders:Model<IfoodOrder>,
    private client:IfoodLogisticsClient,private legacy:IfoodLogisticsSessions){}
  private get journal(){return this.db.db!.collection<Evidence>('ifood_logistics_operational_events');}
  private readonly log = new Logger(IfoodLogisticsOperational.name);
  private readonly indexes = new OptionalIndexReadiness(async () => {
    await this.journal.createIndex({merchantId:1,id:1},{unique:true});
    await this.journal.createIndex({restaurantId:1,merchantId:1,orderId:1,at:1});
  }, () => this.log.error('Índices Logistics indisponíveis; operações oficiais bloqueadas até nova tentativa.'));
  onModuleInit(){ if(logisticsConfigured()) this.indexes.start(); }
  readyForRecovery(){ this.indexes.start(); return this.indexes.ready; }
  private async requireIndexes(){
    if(!await this.indexes.wait())throw new ServiceUnavailableException('iFood Logistics temporariamente indisponível. Tente novamente.');
  }
  async config(){
    const rows=await this.stores.find({blocked:false,ifoodWidgetMerchantId:{$type:'string'},ifoodPdvSince:{$type:'date'}})
      .select('name tradeName +ifoodWidgetMerchantId +ifoodLogisticsMode +ifoodLogisticsMerchantId +ifoodLogisticsSince').sort({name:1}).lean();
    return {configured:logisticsConfigured(),pdvConfigured:pdvConfigured(),rappidexAvailable:hasRappidexTransport(),
      stores:rows.map(r=>({id:String(r._id),name:r.tradeName||r.name,merchantId:r.ifoodWidgetMerchantId,
        mode:r.ifoodLogisticsMerchantId===r.ifoodWidgetMerchantId?r.ifoodLogisticsMode??'OFF':'OFF'}))};
  }
  async configure(id:string,mode:LogisticsMode,productionApproved:boolean){
    if(!/^[a-f0-9]{24}$/i.test(id))throw new BadRequestException('Loja inválida.');
    if(mode!=='OFF'&&(!logisticsConfigured()||!pdvConfigured()||!hasRappidexTransport()))
      throw new ServiceUnavailableException('Configure as credenciais PDV, Logistics e a conexão Rappidex.');
    if(mode==='LIVE'&&!productionApproved)throw new BadRequestException('Confirme que o aplicativo Logistics de produção está homologado e autorizado.');
    if(mode!=='OFF')await this.requireIndexes();
    const legacy=await this.legacy.active();
    if(legacy)throw new ConflictException('Encerre a sessão antiga antes de ativar o fluxo operacional.');
    return this.db.transaction(async session=>{
      const store=await this.stores.findOne({_id:id,blocked:false})
        .select('+ifoodWidgetMerchantId +ifoodPdvSince +ifoodManagedMerchantId +ifoodLogisticsMode +ifoodLogisticsMerchantId +ifoodLogisticsSince')
        .session(session).lean();
      if(!store||!store.ifoodPdvSince||!store.ifoodWidgetMerchantId||!IFOOD_UUID.test(store.ifoodWidgetMerchantId))throw new NotFoundException('Vincule e habilite o PDV desta loja.');
      if(store.ifoodLogisticsMode===mode&&store.ifoodLogisticsMerchantId===store.ifoodWidgetMerchantId)return {ok:true};
      if(mode==='LIVE'&&(store.ifoodManagedMerchantId!==store.ifoodWidgetMerchantId||homologationMerchants().includes(store.ifoodWidgetMerchantId)))
        throw new ConflictException('Produção exige merchant real autorizado para gestão de todos os pedidos.');
      if(await this.orders.exists({restaurantId:store._id,logisticsChannel:{$in:['TEST','LIVE']},status:{$nin:['Concluído','Cancelado']}}).session(session)||
         await this.db.db!.collection('courier_jobs').findOne({restaurantId:store._id,'logistics.mode':{$in:['TEST','LIVE']},stage:{$nin:['DONE','CANCELLED','TRANSFERRED']}},{session}))
        throw new ConflictException('Conclua as entregas Logistics em aberto antes de alterar o vínculo.');
      // Guard against an old session being orphaned.
      if(await this.db.db!.collection('ifood_logistics_trials').findOne({restaurantId:store._id,terminal:{$exists:false},$or:[{step:{$gt:0}},{pending:{$exists:true}}]},{session}))
        throw new ConflictException('Há operações da sessão anterior pendentes de conciliação.');
      await this.stores.updateOne({_id:store._id,ifoodWidgetMerchantId:store.ifoodWidgetMerchantId},
        {$set:{ifoodLogisticsMode:mode,ifoodLogisticsMerchantId:store.ifoodWidgetMerchantId,ifoodLogisticsSince:new Date()},$inc:{logisticsRevision:1}},{session});
      return {ok:true};
    });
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
    const order=await this.orders.findOne({restaurantId:store._id,merchantId:store.ifoodWidgetMerchantId,logisticsChannel:store.ifoodLogisticsMode}).sort({placedAt:-1}).lean();
    let details:'NOT_CHECKED'|'VERIFIED'|'DENIED'|'ERROR'='NOT_CHECKED';
    if(oauth&&order)try{
      const d=await this.client.details(order.orderId);
      details=d?.id===order.orderId&&d?.merchant?.id===order.merchantId?'VERIFIED':'ERROR';
    }catch(e){status=e instanceof LogisticsHttpError?e.status:undefined;details=status===403?'DENIED':'ERROR';}
    return {oauth,details,httpStatus:status,lastEvent:last?.code,lastEventAt:last?.at,mode:store.ifoodLogisticsMode};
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
      const row={restaurantId:store._id,merchantId,orderId,id:b.id.toLowerCase(),code:b.fullCode as string,at};
      // Persist only identifiers and event types, never delivery codes.
      await this.journal.updateOne({merchantId,id:row.id},{$setOnInsert:row},{upsert:true,session});
      const stored=await this.journal.findOne({merchantId,id:row.id},{session});
      if(!stored||stored.orderId!==orderId||stored.code!==row.code||String(stored.restaurantId)!==String(row.restaurantId))
        throw new ConflictException('Evento Logistics divergente.');
      await this.orders.updateOne({restaurantId:store._id,merchantId,orderId,logisticsChannel:{$in:['TEST','LIVE']}},
        {$set:{courierDue:new Date()}},{session,timestamps:false});
    });
  }
  async events(order:Pick<IfoodOrder,'restaurantId'|'merchantId'|'orderId'|'placedAt'>,session?:ClientSession){
    await this.requireIndexes();
    return this.journal.find({restaurantId:order.restaurantId,merchantId:order.merchantId,orderId:order.orderId,at:{$gte:order.placedAt}},
      {session}).sort({at:1}).limit(200).toArray();
  }
}
