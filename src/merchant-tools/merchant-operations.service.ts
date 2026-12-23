import {Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy} from '@nestjs/common';
import {InjectConnection,InjectModel} from '@nestjs/mongoose';
import {Connection,Model,Types} from 'mongoose';
import {Order,Restaurant} from '../common/schemas';
import {Ingredient,Recipe,Expense,Campaign} from './merchant-tools.schemas';
import {OperationsSettings,StockJournal} from './merchant-operations.schemas';
import {planStock,weightedPurchase} from './merchant-operations-logic';
import {appendStockMovement,stockLedger} from './stock-movement-ledger';
import {stockMovementFilter,localDay} from './merchant-tools-logic';
import {NotificationsService} from '../notifications/notifications.service';
class StockBlocked extends Error {}
@Injectable()
export class MerchantOperationsService implements OnApplicationBootstrap,OnModuleDestroy {
 private readonly logger=new Logger(MerchantOperationsService.name);
 private timer?:ReturnType<typeof setInterval>;
 private busy=false;
 private cursor?:Types.ObjectId;
 constructor(@InjectConnection() private readonly db:Connection,@InjectModel(Order.name) private readonly orders:Model<Order>,@InjectModel(Restaurant.name) private readonly restaurants:Model<Restaurant>,@InjectModel('MerchantIngredient') private readonly ingredients:Model<Ingredient>,@InjectModel('MerchantRecipe') private readonly recipes:Model<Recipe>,@InjectModel('MerchantExpense') private readonly expenses:Model<Expense>,@InjectModel('MerchantOperationsSettings') private readonly settings:Model<OperationsSettings>,@InjectModel('MerchantStockJournal') private readonly journals:Model<StockJournal>,private readonly notifications:NotificationsService,@InjectModel('MerchantCampaign') private readonly campaigns:Model<Campaign>){}
 onApplicationBootstrap(){if(process.env.MERCHANT_OPERATIONS_AUTOMATION_ENABLED==='false')return;this.timer=setInterval(()=>void this.tick(),60000);this.timer.unref();}
 onModuleDestroy(){if(this.timer)clearInterval(this.timer);}
 private async tick(){if(this.busy)return;this.busy=true;try{
   const rows=await this.settings.find(this.cursor?{_id:{$gt:this.cursor}}:{}).sort({_id:1}).limit(20).lean();
   this.cursor=rows.length===20?rows[rows.length-1]._id:undefined;
   for(const s of rows){try{await this.runStore(s.restaurantId);if(s.alertEnabled)await this.alert(s.restaurantId);}catch(e){this.logger.warn(`Rotina de loja não concluída: ${String(s.restaurantId)} (${e instanceof Error?e.name:'erro'})`);}}
 }catch(e){this.logger.warn('Rotina de operações indisponível.');}finally{this.busy=false;}}
 async configure(restaurantId:Types.ObjectId,input:{stockEnabled?:boolean;alertEnabled?:boolean}){
   // Pipeline preserves the original start date while enabled; a fresh activation starts prospectively.
   await this.settings.init();
   const set:Record<string,unknown>={restaurantId};
   if(input.stockEnabled!==undefined){set.stockEnabled=input.stockEnabled;if(input.stockEnabled)set.stockSince={$cond:[{$eq:['$stockEnabled',true]},{$ifNull:['$stockSince','$$NOW']},'$$NOW']};}
   if(input.alertEnabled!==undefined)set.alertEnabled=input.alertEnabled;
   return this.settings.findOneAndUpdate({restaurantId},[{$set:set}],{upsert:true,returnDocument:'after',updatePipeline:true}).lean();
 }
 async overview(restaurantId:Types.ObjectId){const [settings,rows]=await Promise.all([this.settings.findOne({restaurantId}).lean(),this.journals.find({restaurantId}).sort({_id:-1}).limit(50).lean()]);return {settings:settings??{stockEnabled:false,alertEnabled:false},rows,automationEnabled:process.env.MERCHANT_OPERATIONS_AUTOMATION_ENABLED!=='false'};}
 async runStore(restaurantId:Types.ObjectId){
   if(!await this.restaurants.exists({_id:restaurantId,blocked:false}))return {processed:0};
   const settings=await this.settings.findOne({restaurantId}).lean();if(!settings)return {processed:0};
   await this.journals.init();
   await stockLedger(this.ingredients).init();
   // Reverse only when the order is explicitly cancelled/rejected. Never infer cancellation from deletion.
   const cancelled=await this.journals.aggregate<{orderId:Types.ObjectId}>([{$match:{restaurantId,state:'APPLIED',$or:[{retryAt:null},{retryAt:{$lte:new Date()}}]}},{$lookup:{from:this.orders.collection.name,localField:'orderId',foreignField:'_id',as:'order'}},{$match:{'order.restaurantId':restaurantId,'order.status':{$in:['CANCELLED','REJECTED']}}},{$limit:20},{$project:{orderId:1}}]).option({maxTimeMS:10000}).exec();
   let processed=0;
   for(const r of cancelled){try{await this.process(restaurantId,r.orderId,true);processed++;}catch(e){if(!(e instanceof StockBlocked))throw e;await this.journals.updateOne({restaurantId,orderId:r.orderId,state:'APPLIED'},{$set:{error:e.message,retryAt:new Date(Date.now()+300000)}});}}
   if(!settings.stockEnabled||!settings.stockSince)return {processed};
   const now=new Date();
   const candidates=await this.orders.aggregate<{_id:Types.ObjectId}>([{$match:{restaurantId,status:'COMPLETED',completedAt:{$gte:settings.stockSince,$lte:now}}},{$sort:{completedAt:1,_id:1}},{$lookup:{from:this.journals.collection.name,localField:'_id',foreignField:'orderId',as:'stockJournal'}},{$match:{$or:[{'stockJournal.0':{$exists:false}},{stockJournal:{$elemMatch:{restaurantId,state:'BLOCKED',retryAt:{$lte:now}}}}]}},{$limit:20},{$project:{_id:1}}]).option({maxTimeMS:10000}).exec();
   for(const o of candidates){try{await this.process(restaurantId,o._id,false);processed++;}catch(e){if(!(e instanceof StockBlocked))throw e;await this.journals.updateOne({restaurantId,orderId:o._id,state:{$nin:['APPLIED','REVERSED']}},{$set:{state:'BLOCKED',error:e.message,retryAt:new Date(Date.now()+300000)},$setOnInsert:{restaurantId,orderId:o._id,lines:[],costCents:0,hasAddons:false}},{upsert:true}).catch(err=>{if(err?.code!==11000)throw err;});}}
   return {processed};
 }
 private async process(restaurantId:Types.ObjectId,orderId:Types.ObjectId,reverse:boolean){
   // Multi-document transactions are required; there is deliberately no non-atomic fallback.
   const session=await this.db.startSession();try{await session.withTransaction(async()=>{
     const order=await this.orders.findOne({_id:orderId,restaurantId}).session(session).lean();if(!order)return;
     const journal=await this.journals.findOne({restaurantId,orderId}).session(session).lean();
     if(reverse){
       if(journal?.state!=='APPLIED'||!['CANCELLED','REJECTED'].includes(order.status))return;
       for(const l of journal.lines){
         const id=new Types.ObjectId(l.ingredientId),operationId=`stock-return-${orderId}`;
         const ingredient=await this.ingredients.findOne({_id:id,restaurantId}).select('-movements').session(session).lean();if(!ingredient)throw new StockBlocked('Insumo do estorno ausente.');
         let next:ReturnType<typeof weightedPurchase>;try{next=weightedPurchase(ingredient.quantity,ingredient.packageQuantity,ingredient.packageCostCents,l.quantity,l.costCents);}catch{throw new StockBlocked('Estorno bloqueado: custo ou saldo inválido.');}
         const r=await this.ingredients.updateOne(stockMovementFilter(restaurantId,id,l.quantity,operationId),{$set:next},{session});if(!r.modifiedCount)throw new StockBlocked('Estorno bloqueado: saldo inválido ou operação já registrada.');
         await appendStockMovement(this.ingredients,restaurantId,id,{operationId,delta:l.quantity,note:`Estorno automático ${order.orderNumber??orderId}`,actor:'SYSTEM',at:new Date()},session);
       }
       await this.journals.updateOne({_id:journal._id,state:'APPLIED'},{$set:{state:'REVERSED',reversedAt:new Date()},$unset:{error:1,retryAt:1}},{session});return;
     }
     if(journal?.state==='APPLIED'||journal?.state==='REVERSED'||order.status!=='COMPLETED'||!order.completedAt)return;
     const settings=await this.settings.findOne({restaurantId,stockEnabled:true}).session(session).lean();if(!settings?.stockSince||order.completedAt<settings.stockSince)return;
     const recipes=await this.recipes.find({restaurantId,productId:{$in:order.items.flatMap(i=>i.productId?[i.productId]:[])}}).session(session).lean();
     const ids=recipes.flatMap(r=>r.lines.map(l=>l.ingredientId));
     const ingredients=await this.ingredients.find({restaurantId,_id:{$in:ids}}).select('-movements').session(session).lean();
     let plan:ReturnType<typeof planStock>;try{plan=planStock(order.items,recipes,ingredients);}catch(e){throw new StockBlocked(e instanceof Error?e.message:'Ficha inválida.');}
     for(const l of plan.lines){const id=new Types.ObjectId(l.ingredientId),operationId=`stock-sale-${orderId}`;const r=await this.ingredients.updateOne(stockMovementFilter(restaurantId,id,-l.quantity,operationId),{$inc:{quantity:-l.quantity}},{session});if(!r.modifiedCount)throw new StockBlocked('Saldo insuficiente ou operação já registrada.');await appendStockMovement(this.ingredients,restaurantId,id,{operationId,delta:-l.quantity,note:`Baixa automática ${order.orderNumber??orderId}`,actor:'SYSTEM',at:new Date()},session);}
     await this.journals.updateOne({restaurantId,orderId},{$set:{state:'APPLIED',orderNumber:order.orderNumber,completedAt:order.completedAt,lines:plan.lines,costCents:plan.costCents,hasAddons:plan.hasAddons,appliedAt:new Date()},$unset:{error:1,retryAt:1}},{session,upsert:true});
   });}finally{await session.endSession();}
 }
 private async alert(restaurantId:Types.ObjectId){const now=new Date(),day=localDay(now);if(!await this.restaurants.exists({_id:restaurantId,blocked:false}))return;
   const [stock,overdue,campaigns]=await Promise.all([this.ingredients.countDocuments({restaurantId,$expr:{$lte:['$quantity','$minimum']}}),this.expenses.countDocuments({restaurantId,paidAt:null,dueDay:{$lte:day}}),this.campaigns.countDocuments({restaurantId,archived:false,scheduledDay:{$lte:day}})]);if(!stock&&!overdue&&!campaigns)return;
   // At-most-once attempt per store/day, even across dynos. No automatic retry after provider error.
   const claimed=await this.settings.updateOne({restaurantId,alertEnabled:true,lastAlertDay:{$ne:day}},{$set:{lastAlertDay:day}});if(!claimed.modifiedCount)return;
   await this.notifications.notifyMerchantOperationalAlert(String(restaurantId),stock,overdue,day,campaigns);
 }
}
