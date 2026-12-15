import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException,
  OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { ClientSession,Connection,Model,Types } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { OptionalIndexReadiness } from '../common/optional-index-readiness';
import { IFOOD_UUID, Restaurant, User } from '../common/schemas';
import { Role } from '../common/roles';
import { IfoodLogisticsClient,LogisticsHttpError } from './ifood-logistics-client';
import { IfoodLogisticsSessions, LogisticsSession } from './ifood-logistics-sessions';
import { automaticRouting } from '../integrations/rappidex-binding';
import { trialDriverFields,trialDriverEligibility } from './ifood-logistics-driver';
import { acceptedEvents, confirmed, LogisticsAction, nextTrialAction, Pending, TrialEvent, logisticsConfigured,
  validIsolation,validTrialDetails,verifiedCode,deliveryCodeError,verificationRejected } from './ifood-logistics-trial-policy';

type Actor={sub:string;role:string;restaurantId:string;employeePosition?:string};
type Trial={restaurantId:Types.ObjectId;merchantId:string;orderId:string;since:Date;events:TrialEvent[];
  step:number;revision:number;pending?:Pending;terminal?:string;driverId?:string;lastHttp?:number;
  error?:string;retryAt?:Date;verifiedAt?:Date;detailsCheckedAt?:Date;expiresAt:Date;
  operations?:{action:LogisticsAction;at:Date;http?:number;confirmedAt?:Date}[]};
type Scope=LogisticsSession;
@Injectable()
export class IfoodLogisticsTrial implements OnModuleInit {
  constructor(@InjectConnection() private db:Connection,
    @InjectModel(Restaurant.name) private stores:Model<Restaurant>,
    @InjectModel(User.name) private users:Model<User>,private api:IfoodLogisticsClient,
    private sessions:IfoodLogisticsSessions){}
  private get trials(){return this.db.db!.collection<Trial>('ifood_logistics_trials');}
  private readonly log = new Logger(IfoodLogisticsTrial.name);
  private readonly indexes = new OptionalIndexReadiness(async () => {
    await this.trials.createIndex({merchantId:1,orderId:1},{unique:true});
    await this.trials.createIndex({restaurantId:1,since:1});
    // Do not expire a pending/active trial while awaiting official confirmation.
    const indexes=await this.trials.indexes();
    const ttl=indexes.find(i=>i.expireAfterSeconds!==undefined&&i.key?.expiresAt===1&&!i.partialFilterExpression);
    if(ttl?.name){
      try{await this.trials.dropIndex(ttl.name);}
      catch(e){if((e as {code?:number}).code!==27)throw e;}
    }
    await this.trials.createIndex({expiresAt:1},{expireAfterSeconds:0,partialFilterExpression:{terminal:{$exists:true}}});
  }, () => this.log.error('Índices de homologação Logistics indisponíveis; operações legadas bloqueadas.'));
  onModuleInit(){ if(logisticsConfigured()) this.indexes.start(); }
  private async requireIndexes(){
    if(!await this.indexes.wait())throw new ServiceUnavailableException('Homologação Logistics temporariamente indisponível.');
  }
  private async binding(scope:Scope,restaurantId?:string,session?:ClientSession){
    if(restaurantId&&restaurantId!==String(scope.restaurantId))return null;
    return this.stores.findOne({_id:scope.restaurantId,blocked:false,
      ...(!automaticRouting()&&{logisticsMode:'OWN'}),ifoodWidgetMerchantId:scope.merchantId,ifoodPdvSince:{$lte:scope.since}})
      .select('_id').session(session??null).lean();
  }
  private async access(actor:Actor){
    const scope=await this.sessions.scope();
    if(!scope)return;
    const admin=actor.role===Role.RESTAURANT_ADMIN;
    if(!admin&&(actor.role!==Role.EMPLOYEE||actor.employeePosition!=='COURIER'||actor.sub!==scope.driverId))return;
    const store=await this.binding(scope,actor.restaurantId);
    if(!store)return;
    await this.requireIndexes();
    return {scope,admin,restaurantId:store._id};
  }
  async accept(body:unknown){
    const scope=await this.sessions.scope();
    if(!body||typeof body!=='object'||Array.isArray(body))throw new BadRequestException();
    const b=body as Record<string,any>;
    if(b.code==='KEEPALIVE'||b.fullCode==='KEEPALIVE'){
      const ids=b.merchantIds??b.metadata?.merchantIds;
      if(ids==null)return;
      if(!Array.isArray(ids)||ids.some((id:unknown)=>typeof id!=='string'||!IFOOD_UUID.test(id)))throw new BadRequestException();
      return {merchantIds:scope&&ids.some((id:string)=>id.toLowerCase()===scope.merchantId)&&await this.binding(scope)?[scope.merchantId]:[]};
    }
    if(!scope||!acceptedEvents.has(b.fullCode))return;
    if(![b.id,b.orderId,b.merchantId].every(id=>typeof id==='string'&&IFOOD_UUID.test(id)))throw new BadRequestException();
    const at=new Date(b.createdAt);
    if(!Number.isFinite(at.getTime()))throw new BadRequestException();
    if(b.merchantId.toLowerCase()!==scope.merchantId||at<scope.since)return;
    await this.requireIndexes();
    await this.db.transaction(async session=>{
      await this.sessions.lock(scope,session);
      const store=await this.binding(scope,undefined,session);
      if(!store)return;
      const key={merchantId:scope.merchantId,orderId:b.orderId.toLowerCase(),restaurantId:store._id,since:scope.since};
      const e={id:b.id.toLowerCase(),code:b.fullCode as string,at};
      const historical=await this.trials.findOne({merchantId:key.merchantId,orderId:key.orderId},{session});
      // Do not rebind an order from an earlier session even if an event is replayed.
      if(historical&&(String(historical.restaurantId)!==String(store._id)||historical.since.getTime()!==scope.since.getTime()))return;
      const terminal=b.fullCode==='CANCELLED'||b.fullCode==='CONCLUDED';
      // Acknowledge only after durable write. Never retain raw metadata or drop codes.
      await this.trials.updateOne(key,{$setOnInsert:{...key,step:0,revision:0,expiresAt:new Date(Date.now()+14*86400000)},
        $addToSet:{events:e},...(terminal&&!historical?.terminal?{$set:{terminal:b.fullCode as string,expiresAt:new Date(Date.now()+14*86400000)}}:{})},
        {upsert:true,session});
    });
  }
  private async reconcile(t:Trial){
    const event=confirmed(t.pending,t.events||[]);
    if(!event||!t.pending)return;
    const filter={restaurantId:t.restaurantId,merchantId:t.merchantId,orderId:t.orderId,since:t.since,
      revision:t.revision,'pending.nonce':t.pending.nonce};
    await this.trials.updateOne(filter,{$inc:{step:1,revision:1},
      $unset:{pending:1,error:1,retryAt:1},
      $push:{operations:{action:t.pending.action,at:t.pending.at,http:t.pending.http,confirmedAt:event.at}}});
  }
  async list(actor:Actor){
    const a=await this.access(actor);
    if(!a)return {enabled:false,orders:[]};
    const filter={restaurantId:a.restaurantId,merchantId:a.scope.merchantId,since:a.scope.since};
    const rows=await this.trials.find(filter).sort({_id:-1}).limit(50).toArray();
    await Promise.all(rows.map(t=>this.reconcile(t)));
    const current=await this.trials.find(filter).sort({_id:-1}).limit(50).toArray();
    return {enabled:true,merchantId:a.scope.merchantId,mode:'webhook',orders:current.map(t=>({
      id:t.orderId,step:t.step,revision:t.revision,terminal:t.terminal,pending:t.pending?.action,
      pendingAt:t.pending?.at,lastHttp:t.lastHttp,error:t.error,retryAt:t.retryAt,verifiedAt:t.verifiedAt,
      next:nextTrialAction(t.step,t.events,t.pending,t.terminal),
      events:t.events.slice(-30),operations:t.operations||[],detailsCheckedAt:t.detailsCheckedAt,
    }))};
  }
  async diagnostic(actor:Actor){
    const a=await this.access(actor);
    if(!a||!a.admin)throw new ForbiddenException();
    let oauth=false;let merchantAccess=false;let status:number|undefined;
    try{await this.api.accessToken();oauth=true;status=await this.api.merchantStatus(a.scope.merchantId);merchantAccess=status===200;}
    catch(e){if(e instanceof LogisticsHttpError)status=e.status;}
    return {oauth,merchantAccess,httpStatus:status,merchantId:a.scope.merchantId,
      mode:'webhook',permissions:'Operações Logistics são verificadas por pedidos reais de teste, não pelo token.'};
  }
  private async row(actor:Actor,key:string){
    if(!IFOOD_UUID.test(key))throw new BadRequestException();
    const a=await this.access(actor);
    if(!a)throw new ForbiddenException();
    const filter={restaurantId:a.restaurantId,merchantId:a.scope.merchantId,orderId:key.toLowerCase(),since:a.scope.since};
    let t=await this.trials.findOne(filter);
    if(!t)throw new NotFoundException();
    await this.reconcile(t);
    t=await this.trials.findOne(filter);
    if(!t)throw new NotFoundException();
    return {a,filter,t};
  }
  private async detailsChecked(scope:Scope,orderId:string){
    let o:any;
    try{o=await this.api.details(orderId);}
    catch(e){throw new ServiceUnavailableException('Detalhes Logistics indisponíveis'+(e instanceof LogisticsHttpError?' (HTTP '+e.status+')':''));}
    if(!validTrialDetails(o,orderId,scope.merchantId,scope.since))
      throw new ConflictException('Pedido não é teste oficial elegível, entrega própria ou sessão atual.');
    return o;
  }
  async details(actor:Actor,key:string){
    const {a,t,filter}=await this.row(actor,key);
    const o=await this.detailsChecked(a.scope,t.orderId);
    await this.trials.updateOne(filter,{$set:{detailsCheckedAt:new Date()}});
    return {id:o.id,displayId:o.displayId,orderTiming:o.orderTiming,customer:o.customer?.name,
      address:o.delivery?.deliveryAddress?.formattedAddress,items:(Array.isArray(o.items)?o.items:[]).map((i:any)=>({name:i.name,quantity:i.quantity,weight:i.weight})),
      payments:{prepaid:o.payments?.prepaid,pending:o.payments?.pending,
        methods:(Array.isArray(o.payments?.methods)?o.payments.methods:[]).map((m:any)=>({method:m.method,value:m.value,prepaid:m.prepaid}))}};
  }
  private async isolate(t:Trial){
    try{
      const base=process.env.RAPPIDEX_API_URL!.trim().replace(/\/+$/,'').replace(/\/api$/,'');
      if(new URL(base).protocol!=='https:')throw new Error();
      const r=await fetch(base+'/api/integrations/menuflow/ifood/sync',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
        headers:{Authorization:'Bearer '+process.env.RAPPIDEX_INTEGRATION_SECRET!.trim(),'Content-Type':'application/json'},
        body:JSON.stringify({restaurantId:String(t.restaurantId),merchantId:t.merchantId,orderId:t.orderId,action:'ISOLATE_TEST'})});
      if(!r.ok||!validIsolation(await r.json(),t.orderId,t.merchantId))throw new Error();
    }catch{throw new ConflictException('Sem recibo positivo de isolamento do Rappidex. Nenhuma operação Logistics executada.');}
  }
  async command(actor:Actor,key:string,input:{action:LogisticsAction;revision:number;code?:string}){
    const {a,t,filter}=await this.row(actor,key);
    if(input.revision!==t.revision||nextTrialAction(t.step,t.events,t.pending,t.terminal)!==input.action||
       (t.retryAt&&t.retryAt>new Date()))throw new ConflictException('Etapa indisponível. Atualize a tela.');
    if(input.action!=='assignDriver'&&(a.admin||t.driverId!==actor.sub))throw new ForbiddenException('Use o painel do motoboy de teste.');
    if(input.action==='verifyDeliveryCode'&&!/^\d{1,10}$/.test(input.code||''))throw new BadRequestException('Informe o código oficial recebido do cliente.');
    const o=await this.detailsChecked(a.scope,t.orderId);
    if(t.step<4&&['DISPATCHED','DSP'].includes(String(o.orderStatus??o.status??'').toUpperCase()))
      throw new ConflictException('Pedido já despachado. Confira a responsabilidade logística no iFood.');
    if(input.action==='dispatch'&&o.orderTiming==='SCHEDULED'){
      const start=new Date(o.schedule?.deliveryDateTimeStart);
      if(!Number.isFinite(start.getTime())||start>new Date())throw new ConflictException('Aguarde a janela agendada.');
    }
    await this.isolate(t);
    // Existing live jobs are not taken over by the test workspace.
    if(await this.db.db!.collection('courier_jobs').findOne({restaurantId:a.restaurantId,source:'IFOOD',
       _id:{$in:await this.db.db!.collection('ifoodorders').distinct('_id',{restaurantId:a.restaurantId,merchantId:t.merchantId,orderId:t.orderId})},
       stage:{$nin:['CANCELLED','TRANSFERRED','DONE']}}))throw new ConflictException('Entrega existente: confira a responsabilidade.');
    const driver=await this.users.findOne({_id:a.scope.driverId,restaurantId:a.restaurantId,role:Role.EMPLOYEE,
      employeePosition:'COURIER',active:true,deletedAt:null}).select(trialDriverFields).lean();
    const eligibility=trialDriverEligibility(driver);
    if(!driver||!eligibility.available||!eligibility.phone)throw new ConflictException(eligibility.reason??'Motoboy de teste indisponível.');
    const phone=eligibility.phone;
    if(!await this.binding(a.scope,actor.restaurantId))throw new ForbiddenException();
    const nonce=randomUUID(),pending={nonce,action:input.action,at:new Date()};
    const cas={...filter,revision:t.revision,step:t.step,pending:{$exists:false},terminal:{$exists:false}};
    await this.db.transaction(async session=>{
      await this.sessions.lock(a.scope,session);
      if(!await this.binding(a.scope,actor.restaurantId,session))throw new ForbiddenException();
      const claim=await this.trials.updateOne(cas,{$set:{pending,detailsCheckedAt:new Date(),driverId:a.scope.driverId},$inc:{revision:1},$unset:{error:1,retryAt:1}},{session});
      if(!claim.modifiedCount)throw new ConflictException('Outra operação já está em andamento.');
    });
    const lock={...filter,'pending.nonce':nonce};
    // Keep ambiguous requests locked for event reconciliation. No blind replay.
    if(!await this.trials.findOne({...lock,terminal:{$exists:false}}))throw new ConflictException('Pedido encerrado.');
    const payload=input.action==='assignDriver'?{workerName:driver.name,workerPhone:phone,workerVehicleType:'MOTORCYCLE'}:
      input.action==='verifyDeliveryCode'?{code:input.code}:undefined;
    try{
      const r=await this.api.action(t.orderId,input.action,payload);
      if(input.action==='verifyDeliveryCode'){
        const failure=deliveryCodeError(r.body);
        if(failure==='already_verified')throw new LogisticsHttpError(409,0,false,true);
        if(failure==='invalid'||verificationRejected(r.body))throw new LogisticsHttpError(422,0,failure==='invalid');
      }
      if(input.action==='verifyDeliveryCode'&&r.status===200&&verifiedCode(r.body,t.orderId)){
        await this.trials.updateOne(lock,{$set:{lastHttp:r.status,verifiedAt:new Date()},
          $inc:{step:1,revision:1},$unset:{pending:1,error:1},$push:{operations:{action:input.action,at:pending.at,http:r.status,confirmedAt:new Date()}}});
      }else await this.trials.updateOne(lock,{$set:{lastHttp:r.status,'pending.http':r.status}});
      return {submitted:true,httpStatus:r.status};
    }catch(e){
      const status=e instanceof LogisticsHttpError?e.status:undefined;
      // 409, timeouts and 5xx are ambiguous: wait for official confirmation.
      const invalid=e instanceof LogisticsHttpError&&e.invalidCode;
      const verified=e instanceof LogisticsHttpError&&e.alreadyVerified;
      const rejected=!verified&&(invalid||status!==undefined&&[400,401,403,404,412,422,429].includes(status));
      const message=invalid?'Código incorreto! Confira com o cliente e tente novamente.':
        verified?'Código já validado. Aguarde a confirmação do iFood.':
        status===429?'Limite de tentativas atingido. Aguarde para tentar novamente.':
        rejected?'O iFood não autorizou esta etapa. Confira o pedido.':'Sem confirmação do iFood. Não reenvie a operação.';
      const retryAt=new Date(Date.now()+(status===429&&e instanceof LogisticsHttpError?e.retryMs:invalid||status===422?30000:5000));
      if(rejected)await this.trials.updateOne(lock,{$set:{lastHttp:status,error:message,retryAt},
        $unset:{pending:1},$inc:{revision:1},$push:{operations:{action:input.action,at:pending.at,http:status}}});
      else await this.trials.updateOne(lock,{$set:{...(status&&{lastHttp:status}),error:message}});
      throw new ConflictException(message);
    }
  }
}
