import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { ClientSession, Connection, Model, QueryFilter, Types } from 'mongoose';
import { OptionalIndexReadiness } from '../common/optional-index-readiness';
import { IFOOD_UUID, Restaurant, User } from '../common/schemas';
import { Role } from '../common/roles';
import { hasRappidexTransport } from './ifood-logistics-policy';
import { logisticsConfigured, inTrialWindow } from './ifood-logistics-trial-policy';
import { automaticRouting,readBindings } from '../integrations/rappidex-binding';
import { trialDriverFields,trialDriverEligibility } from './ifood-logistics-driver';

export type LogisticsSession={
  _id:Types.ObjectId; restaurantId:Types.ObjectId; merchantId:string; driverId:string;
  since:Date; active:boolean; revision:number; startedBy:string; endedAt?:Date; endedBy?:string;
};
const mongoId=/^[a-f0-9]{24}$/i;
const ownStore=():QueryFilter<Restaurant>=>({blocked:false,...(!automaticRouting()&&{logisticsMode:'OWN'}),ifoodPdvSince:{$type:'date'},ifoodWidgetMerchantId:{$type:'string'}});
const driverFilter={role:Role.EMPLOYEE,employeePosition:'COURIER' as const,deletedAt:null};
const unfinished={terminal:{$exists:false},$or:[{step:{$gt:0}},{pending:{$exists:true}}]};
@Injectable()
export class IfoodLogisticsSessions implements OnModuleInit {
  constructor(@InjectConnection() private db:Connection,
    @InjectModel(Restaurant.name) private stores:Model<Restaurant>,
    @InjectModel(User.name) private users:Model<User>){}
  private get sessions(){return this.db.db!.collection<LogisticsSession>('ifood_logistics_sessions');}
  private get trials(){return this.db.db!.collection('ifood_logistics_trials');}
  private readonly log = new Logger(IfoodLogisticsSessions.name);
  private readonly indexes = new OptionalIndexReadiness(async () => {
    // One active certification session for the central test application, across dynos.
    await this.sessions.createIndex({active:1},{unique:true,partialFilterExpression:{active:true}});
    await this.sessions.createIndex({restaurantId:1,merchantId:1,since:1});
  }, () => this.log.error('Índices de sessões Logistics indisponíveis; novas sessões bloqueadas.'));
  onModuleInit(){ if(logisticsConfigured()) this.indexes.start(); }
  async active(){return this.sessions.findOne({active:true});}
  async scope(){
    return logisticsConfigured()?await this.active()??undefined:undefined;
  }
  async config(){
    const [active,shops]=await Promise.all([
      this.active(),
      this.stores.find(ownStore()).select('name tradeName ifoodWidgetMerchantId').sort({name:1}).limit(1000).lean(),
    ]);
    return {configured:logisticsConfigured(),rappidexAvailable:hasRappidexTransport(),
      active:active?{id:String(active._id),restaurantId:String(active.restaurantId),merchantId:active.merchantId,
        driverId:active.driverId,since:active.since}:null,
      stores:shops.filter(s=>IFOOD_UUID.test(s.ifoodWidgetMerchantId||'')).map(s=>({
        id:String(s._id),name:s.tradeName||s.name,merchantId:s.ifoodWidgetMerchantId,
      }))};
  }
  async drivers(restaurantId:string){
    if(!mongoId.test(restaurantId))throw new BadRequestException('Estabelecimento inválido.');
    if(!await this.stores.exists({...ownStore(),_id:restaurantId}))throw new ForbiddenException('Loja não elegível.');
    const users=await this.users.find({...driverFilter,restaurantId:new Types.ObjectId(restaurantId)})
      .select(trialDriverFields).sort({name:1,_id:1}).limit(500).lean();
    return users.map(u=>{
      const eligibility=trialDriverEligibility(u);
      // Do not expose phone, Pix, remuneration or raw profile to the selector.
      return {id:String(u._id),name:u.name,available:eligibility.available,reason:eligibility.reason};
    });
  }
  async start(actorId:string,input:{restaurantId:string;driverId:string;exclusiveTest:boolean}){
    if(!logisticsConfigured()||!hasRappidexTransport())throw new ServiceUnavailableException('Configure as credenciais Logistics e a conexão Rappidex existente.');
    if(!await this.indexes.wait())throw new ServiceUnavailableException('Sessões Logistics temporariamente indisponíveis.');
    if(input.exclusiveTest!==true||!mongoId.test(input.restaurantId)||!mongoId.test(input.driverId))
      throw new BadRequestException('Selecione loja e motoboy exclusivos de teste e confirme o isolamento.');
    const binding=await this.stores.findOne({...ownStore(),_id:input.restaurantId})
      .select('ifoodWidgetMerchantId').lean();
    if(!binding?.ifoodWidgetMerchantId)throw new BadRequestException('Loja precisa de PDV vinculado.');
    if(automaticRouting()){
      const [remote]=await readBindings([{restaurantId:input.restaurantId,merchantId:binding.ifoodWidgetMerchantId}]);
      if(!['NOT_LINKED','DISABLED'].includes(remote?.menuFlow??'UNKNOWN')||
         !['NOT_LINKED','DISABLED'].includes(remote?.ifood??'UNKNOWN'))
        throw new ConflictException('Desative a integração Rappidex da loja exclusiva de teste e confirme o vínculo antes de iniciar.');
    }
    try{
      return await this.db.transaction(async session=>{
        if(await this.sessions.findOne({active:true},{session}))throw new ConflictException('Encerre a sessão de homologação atual antes de iniciar outra.');
        // Legacy env-based trials must not be orphaned by a new session.
        if(await this.trials.findOne(unfinished,{session}))throw new ConflictException('Existem operações Logistics sem encerramento oficial. Regularize antes de iniciar outra sessão.');
        const store=await this.stores.findOne({...ownStore(),_id:input.restaurantId})
          .select('ifoodWidgetMerchantId ifoodPdvSince').session(session).lean();
        if(!store||!store.ifoodPdvSince||store.ifoodWidgetMerchantId!==binding.ifoodWidgetMerchantId||!IFOOD_UUID.test(store.ifoodWidgetMerchantId||''))
          throw new BadRequestException('Loja precisa de PDV vinculado e modalidade entregadores próprios.');
        const driver=await this.users.findOne({...driverFilter,_id:input.driverId,restaurantId:store._id})
          .select(trialDriverFields).session(session).lean();
        const eligibility=trialDriverEligibility(driver);
        if(!driver||!eligibility.available)
          throw new BadRequestException(eligibility.reason??'Selecione um motoboy elegível da loja.');
        const since=new Date();
        if(store.ifoodPdvSince>since)throw new ConflictException('Vínculo PDV ainda não ativo.');
        const record:LogisticsSession={_id:new Types.ObjectId(),restaurantId:store._id,merchantId:store.ifoodWidgetMerchantId!,
          driverId:String(driver._id),since,active:true,revision:0,startedBy:actorId};
        await this.sessions.insertOne(record,{session});
        return {id:String(record._id),restaurantId:String(record.restaurantId),merchantId:record.merchantId,driverId:record.driverId,since:record.since};
      });
    }catch(e){if((e as {code?:number}).code===11000)throw new ConflictException('Outra sessão já está ativa. Atualize a tela.');throw e;}
  }
  // Every claim and accepted webhook writes the same session record inside its
  // transaction. Ending a session cannot race with creating a new pending operation.
  async lock(scope:LogisticsSession,session:ClientSession){
    const result=await this.sessions.updateOne({_id:scope._id,active:true,restaurantId:scope.restaurantId,
      merchantId:scope.merchantId,driverId:scope.driverId,since:scope.since},{$inc:{revision:1}},{session});
    if(!result.matchedCount)throw new ConflictException('Sessão encerrada ou alterada. Atualize a tela.');
  }
  async end(actorId:string,sessionId:string){
    if(!mongoId.test(sessionId))throw new BadRequestException('Sessão inválida.');
    return this.db.transaction(async session=>{
      const scope=await this.sessions.findOne({_id:new Types.ObjectId(sessionId),active:true},{session});
      if(!scope)throw new ConflictException('Sessão não está ativa. Atualize a tela.');
      await this.lock(scope,session);
      if(await this.trials.findOne({...unfinished,restaurantId:scope.restaurantId,merchantId:scope.merchantId,since:scope.since},{session}))
        throw new ConflictException('Conclua ou cancele oficialmente as entregas iniciadas antes de encerrar a homologação.');
      await this.sessions.updateOne({_id:scope._id,active:true},
        {$set:{active:false,endedAt:new Date(),endedBy:actorId}},{session});
      return {ok:true};
    });
  }
  // Retain session windows after closure so stale PDV tabs cannot dispatch
  // test orders originally routed to Logistics. Does not depend on current env flags.
  async windows(restaurantId:Types.ObjectId,merchantId:string,from:Date,to:Date){
    return this.sessions.find({restaurantId,merchantId,since:{$lte:to},
      $or:[{active:true},{endedAt:{$gte:from}}]})
      .project<Pick<LogisticsSession,'since'|'active'|'endedAt'>>({_id:0,since:1,active:1,endedAt:1}).toArray();
  }
  async blocksDispatch(order:{restaurantId:Types.ObjectId;merchantId:string;orderId:string;placedAt:Date;orderType?:string;deliveredBy?:string}){
    if(order.orderType!=='DELIVERY'||order.deliveredBy!=='MERCHANT')return false;
    const windows=await this.windows(order.restaurantId,order.merchantId,order.placedAt,order.placedAt);
    if(windows.some(w=>inTrialWindow(order.placedAt,w)))return true;
    // Preserve historical safety for orders from the former env-only workflow.
    return !!await this.trials.findOne({restaurantId:order.restaurantId,merchantId:order.merchantId,orderId:order.orderId,
      $or:[{step:{$gt:0}},{pending:{$exists:true}}]},{projection:{_id:1}});
  }
}
