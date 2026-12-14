import {BadRequestException,ConflictException,ForbiddenException,Injectable,Logger,NotFoundException,OnModuleInit,ServiceUnavailableException} from '@nestjs/common';
import {InjectConnection,InjectModel} from '@nestjs/mongoose';
import {ClientSession,Connection,Model,Types} from 'mongoose';
import {Restaurant} from '../common/schemas';
import {OptionalIndexReadiness} from '../common/optional-index-readiness';
import {Role} from '../common/roles';
import {zonedDateRange} from '../common/date-range';
import {renderCourierPdf} from '../billing/billing-pdf';
import {OrdersGateway} from '../orders/orders.gateway';
import type {Actor,Entry,Job,Event} from './records';
import {MAX_SETTLEMENT_ENTRIES,matchesSnapshot,settlementSnapshot} from './finance-policy';

type Id=Types.ObjectId;
type FinanceEntry=Omit<Entry,'paidAt'>&{paidAt?:Date|null;paymentBatchId?:Id};
type Period={start:string;end:string;driver?:string};
type Confirmation=Period&{driver:string;fingerprint:string;count:number;amount:number};
type Batch={_id:Id;restaurantId:Id;driver:Id;name:string;start:string;end:string;periodStart:Date;periodEnd:Date;
  entryIds:Id[];fingerprint:string;count:number;amount:number;paidAt:Date;paidBy:Id};
type Group={driver:string;name:string;count:number;rideCount:number;dailyCount:number;completed:number;fees:number;
  amount:number;paid:number;pending:number;pendingCount:number};
const objectId=(v:string)=>{
  if(!/^[a-f0-9]{24}$/i.test(v))throw new BadRequestException('Identificador inválido.');
  return new Types.ObjectId(v);
};
const blank=(driver:string,name:string):Group=>({driver,name,count:0,rideCount:0,dailyCount:0,completed:0,fees:0,
  amount:0,paid:0,pending:0,pendingCount:0});
const publicBatch=(b:Batch)=>({id:String(b._id),driver:String(b.driver),name:b.name,start:b.start,end:b.end,
  amount:b.amount,count:b.count,paidAt:b.paidAt});
@Injectable()
export class CourierFinanceService implements OnModuleInit{
  constructor(@InjectConnection() private db:Connection,@InjectModel(Restaurant.name) private shops:Model<Restaurant>,
    private gateway:OrdersGateway){}
  private get entries(){return this.db.db!.collection<FinanceEntry>('courier_earnings');}
  private get jobs(){return this.db.db!.collection<Job&{test?:boolean}>('courier_jobs');}
  private get batches(){return this.db.db!.collection<Batch>('courier_payment_batches');}
  private get events(){return this.db.db!.collection<Event>('courier_events');}
  private readonly log = new Logger(CourierFinanceService.name);
  private readonly indexes = new OptionalIndexReadiness(async () => {
    await Promise.all([
      this.batches.createIndex({restaurantId:1,fingerprint:1},{unique:true}),
      this.batches.createIndex({restaurantId:1,driver:1,paidAt:-1}),
      this.entries.createIndex({restaurantId:1,driver:1,paidAt:1,at:1}),
      this.entries.createIndex({restaurantId:1,paymentBatchId:1},{sparse:true}),
    ]);
  }, () => this.log.error('Índices de repasses indisponíveis; novos repasses agrupados bloqueados.'));
  onModuleInit(){ this.indexes.start(); }
  private async requireIndexes(){
    if(!await this.indexes.wait())throw new ServiceUnavailableException('Financeiro de entregadores temporariamente indisponível. Tente novamente.');
  }
  private async scope(actor:Actor,q:Period,session?:ClientSession){
    if(actor.role!==Role.RESTAURANT_ADMIN)throw new ForbiddenException();
    await this.requireIndexes();
    const restaurantId=objectId(actor.restaurantId);
    const shop=await this.shops.findOne({_id:restaurantId,blocked:false})
      .select('name tradeName timezone').session(session??null).lean();
    if(!shop)throw new NotFoundException('Loja indisponível.');
    const period=zonedDateRange(q.start,q.end,shop.timezone);
    if(period.end.getTime()-period.start.getTime()>367*86400000)
      throw new BadRequestException('Selecione um período de até um ano.');
    return {restaurantId,shop,period,driver:q.driver?objectId(q.driver):undefined};
  }
  async summary(actor:Actor,q:Period){
    const {restaurantId,period,driver}=await this.scope(actor,q);
    const range={$gte:period.start,$lte:period.end};
    const base={restaurantId,...(driver&&{driver})};
    // Aggregations cover the entire selected interval, not the visible page.
    const [ledger,completed]=await Promise.all([
      this.entries.aggregate<{
        _id:Id;name:string;count:number;rideCount:number;dailyCount:number;amount:number;paid:number;pending:number;pendingCount:number;
      }>([{$match:{...base,at:range}},{$sort:{at:1,_id:1}},{$group:{
        _id:'$driver',name:{$last:'$name'},count:{$sum:1},
        rideCount:{$sum:{$cond:[{$eq:['$type','RIDE']},1,0]}},
        dailyCount:{$sum:{$cond:[{$eq:['$type','DAILY']},1,0]}},
        amount:{$sum:'$amount'},
        paid:{$sum:{$cond:[{$ne:[{$ifNull:['$paidAt',null]},null]},'$amount',0]}},
        pending:{$sum:{$cond:[{$eq:[{$ifNull:['$paidAt',null]},null]},'$amount',0]}},
        pendingCount:{$sum:{$cond:[{$eq:[{$ifNull:['$paidAt',null]},null]},1,0]}},
      }}]).toArray(),
      this.jobs.aggregate<{_id:Id;name:string;completed:number;fees:number}>([
        {$match:{...base,stage:'DONE',closed:range,test:{$ne:true},...(driver?{}:{driver:{$type:'objectId'}})}},
        {$sort:{closed:1,_id:1}},{$group:{_id:'$driver',name:{$last:'$driverName'},completed:{$sum:1},fees:{$sum:'$fee'}}},
      ]).toArray(),
    ]);
    const groups=new Map<string,Group>();
    for(const {_id,...row} of ledger){const key=String(_id);groups.set(key,{...blank(key,row.name),...row});}
    for(const {_id,name,completed:count,fees} of completed){
      const key=String(_id),g=groups.get(key)??blank(key,name||'Entregador');
      groups.set(key,{...g,completed:count,fees});
    }
    const rows=[...groups.values()].sort((a,b)=>b.pending-a.pending||a.name.localeCompare(b.name,'pt-BR')||a.driver.localeCompare(b.driver));
    const totals=rows.reduce((t,r)=>({amount:t.amount+r.amount,paid:t.paid+r.paid,pending:t.pending+r.pending,
      count:t.count+r.count,pendingCount:t.pendingCount+r.pendingCount,completed:t.completed+r.completed,
      dailyCount:t.dailyCount+r.dailyCount,rideCount:t.rideCount+r.rideCount,fees:t.fees+r.fees}),
      {amount:0,paid:0,pending:0,count:0,pendingCount:0,completed:0,dailyCount:0,rideCount:0,fees:0});
    return {start:q.start,end:q.end,groups:rows,totals};
  }
  async detail(actor:Actor,q:Period&{driver:string;page?:number;batchPage?:number;status?:'ALL'|'PAID'|'PENDING'}){
    const {restaurantId,period,driver}=await this.scope(actor,q);
    const page=q.page??1,batchPage=q.batchPage??1;
    const filter={restaurantId,driver,at:{$gte:period.start,$lte:period.end},
      ...(q.status==='PENDING'?{paidAt:null}:q.status==='PAID'?{paidAt:{$type:'date' as const}}:{})};
    const [entries,batches]=await Promise.all([
      this.entries.find(filter).sort({at:-1,_id:-1}).skip((page-1)*50).limit(51).toArray(),
      this.batches.find({restaurantId,driver}).sort({paidAt:-1,_id:-1}).skip((batchPage-1)*20).limit(21).toArray(),
    ]);
    return {entries:entries.slice(0,50).map(e=>({id:String(e._id),number:e.number,type:e.type,amount:e.amount,at:e.at,
      paidAt:e.paidAt,batchId:e.paymentBatchId?String(e.paymentBatchId):undefined})),
      hasMore:entries.length>50,batches:batches.slice(0,20).map(publicBatch),hasMoreBatches:batches.length>20};
  }
  private async pending(actor:Actor,q:Period&{driver:string},session?:ClientSession){
    const {restaurantId,period,driver}=await this.scope(actor,q,session);
    const rows=await this.entries.find({restaurantId,driver,at:{$gte:period.start,$lte:period.end},paidAt:null},{session})
      .sort({_id:1}).limit(MAX_SETTLEMENT_ENTRIES+1).toArray();
    let snapshot:ReturnType<typeof settlementSnapshot>;
    try{snapshot=settlementSnapshot({restaurantId:String(restaurantId),driver:String(driver),start:q.start,end:q.end},rows);}
    catch(e){if(e instanceof Error&&e.message==='LIMIT')throw new BadRequestException('Reduza o período: máximo de 2.000 lançamentos por repasse.');
      throw new ConflictException('Foram encontrados lançamentos inválidos. Confira o financeiro.');}
    return {restaurantId,driver:driver!,period,rows,snapshot,name:rows[0]?.name??'Entregador'};
  }
  async preview(actor:Actor,q:Period&{driver:string}){
    const {snapshot,name}=await this.pending(actor,q);
    return {...snapshot,name,start:q.start,end:q.end,driver:q.driver};
  }
  async settle(actor:Actor,input:Confirmation){
    if(actor.role!==Role.RESTAURANT_ADMIN)throw new ForbiddenException();
    await this.requireIndexes();
    const restaurantId=objectId(actor.restaurantId),driver=objectId(input.driver);
    // The fingerprint identifies the exact previously confirmed set. A retry
    // after a lost response returns its receipt instead of paying twice.
    const existing=async(session?:ClientSession)=>this.batches.findOne({restaurantId,driver,fingerprint:input.fingerprint},{session});
    const match=(b:Batch)=>b.start===input.start&&b.end===input.end&&b.count===input.count&&b.amount===input.amount;
    const receipt=await this.db.transaction(async session=>{
      const prior=await existing(session);
      if(prior){if(!match(prior))throw new ConflictException('Confirmação divergente.');return publicBatch(prior);}
      const {rows,snapshot,period,name}=await this.pending(actor,input,session);
      if(!snapshot.count||!matchesSnapshot(snapshot,input))throw new ConflictException('O saldo mudou. Atualize e confira o repasse novamente.');
      const paidAt=new Date(),paidBy=objectId(actor.sub),_id=new Types.ObjectId();
      const entryIds=rows.map(e=>e._id);
      const updated=await this.entries.updateMany({restaurantId,driver,_id:{$in:entryIds},paidAt:null},
        {$set:{paidAt,paidBy,paymentBatchId:_id}},{session});
      if(updated.modifiedCount!==snapshot.count)throw new ConflictException('Os lançamentos foram alterados. Atualize a lista.');
      const batch:Batch={_id,restaurantId,driver,name,start:input.start,end:input.end,periodStart:period.start,periodEnd:period.end,
        entryIds,...snapshot,paidAt,paidBy};
      await this.batches.insertOne(batch,{session});
      await this.events.insertOne({_id:new Types.ObjectId(),restaurantId,target:_id,actor:actor.sub,
        action:'PAID_BATCH:'+String(_id),from:'PENDING',to:'PAID',at:paidAt,
        text:'Repasse registrado • '+snapshot.count+' lançamento(s)',users:[String(driver)],merchant:true,due:paidAt},{session});
      return publicBatch(batch);
    });
    this.gateway.courierChanged(String(restaurantId),[String(driver)]);
    return receipt;
  }
  async report(actor:Actor,q:Period){
    const result=await this.db.transaction(async session=>{
      const {restaurantId,shop,period,driver}=await this.scope(actor,q,session);
      const base={restaurantId,...(driver&&{driver})};
      const range={$gte:period.start,$lte:period.end};
      const entries=await this.entries.find({...base,at:range},{session}).sort({at:1,_id:1}).limit(5001).toArray();
      if(entries.length>5000)throw new BadRequestException('Reduza o período para até 5.000 lançamentos no PDF.');
      const stats=await this.jobs.aggregate<{_id:Id;name:string;completed:number;fees:number}>([
        {$match:{...base,stage:'DONE',closed:range,test:{$ne:true},...(driver?{}:{driver:{$type:'objectId'}})}},
        {$sort:{closed:1,_id:1}},{$group:{_id:'$driver',name:{$last:'$driverName'},completed:{$sum:1},fees:{$sum:'$fee'}}},
      ],{session}).toArray();
      return {shop,period,entries,stats:stats.map(({_id,...s})=>({...s,driver:String(_id)}))};
    });
    const {shop,period,entries,stats}=result;
    return renderCourierPdf(shop.tradeName||shop.name,shop.timezone,period.start,period.end,entries,
      stats.reduce((n,s)=>n+s.fees,0),undefined,stats);
  }
  async receipt(actor:Actor,key:string){
    if(actor.role!==Role.RESTAURANT_ADMIN)throw new ForbiddenException();
    await this.requireIndexes();
    const restaurantId=objectId(actor.restaurantId);
    const batch=await this.batches.findOne({_id:objectId(key),restaurantId});
    if(!batch)throw new NotFoundException('Repasse não encontrado.');
    const {shop}=await this.scope(actor,{start:batch.start,end:batch.end});
    const entries=await this.entries.find({restaurantId,driver:batch.driver,paymentBatchId:batch._id,_id:{$in:batch.entryIds}})
      .sort({at:1,_id:1}).toArray();
    const total=entries.reduce((n,e)=>n+e.amount,0);
    if(entries.length!==batch.count||total!==batch.amount||entries.some(e=>!e.paidAt||e.paidAt.getTime()!==batch.paidAt.getTime()))
      throw new ConflictException('Dados do repasse divergentes. Confira o histórico.');
    return renderCourierPdf(shop.tradeName||shop.name,shop.timezone,batch.periodStart,batch.periodEnd,entries,undefined,
      {id:String(batch._id),paidAt:batch.paidAt,count:batch.count,name:batch.name});
  }
}
