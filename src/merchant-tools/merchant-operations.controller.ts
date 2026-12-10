import {BadRequestException,Body,ConflictException,Controller,Get,Header,Param,Patch,Post,Req,UseGuards} from '@nestjs/common';
import {InjectConnection,InjectModel} from '@nestjs/mongoose';
import {IsBoolean,IsIn,IsNumber,IsOptional,IsInt,IsString,Matches,Max,MaxLength,Min,MinLength} from 'class-validator';
import {Connection,Model,Types} from 'mongoose';
import {JwtGuard} from '../auth/jwt.guard';
import {Role} from '../common/roles';
import {Roles,RolesGuard} from '../common/roles.guard';
import {Order} from '../common/schemas';
import {zonedDateRange} from '../common/date-range';
import {Expense,Ingredient} from './merchant-tools.schemas';
import {StockJournal} from './merchant-operations.schemas';
import {MerchantOperationsService} from './merchant-operations.service';
import {appendStockMovement,previousStockMovement,stockLedger} from './stock-movement-ledger';
import {localDay,validDay,stockMovementFilter} from './merchant-tools-logic';
import {weightedPurchase,stockProjection,baseQuantity} from './merchant-operations-logic';
class SettingsDto {@IsOptional() @IsBoolean() stockEnabled?:boolean;@IsOptional() @IsBoolean() alertEnabled?:boolean;}
class PurchaseDto {@IsNumber({maxDecimalPlaces:3}) @Min(0.001) @Max(1000000000) quantity!:number;@IsOptional() @IsIn(['g','ml','un','kg','l']) sourceUnit?:string;@IsInt() @Min(0) @Max(100000000) costCents!:number;@IsString() @MinLength(1) @MaxLength(150) note!:string;@Matches(/^[a-zA-Z0-9-]{16,80}$/) operationId!:string;}
class DatesDto {@Matches(/^\d{4}-\d{2}-\d{2}$/) start!:string;@Matches(/^\d{4}-\d{2}-\d{2}$/) end!:string;}
type ReqUser={user:{restaurantId:string;sub:string}};
function oid(value:string){if(!/^[a-f0-9]{24}$/i.test(value))throw new BadRequestException('Identificador inválido.');return new Types.ObjectId(value);}
@Controller('merchant/operations') @UseGuards(JwtGuard,RolesGuard) @Roles(Role.RESTAURANT_ADMIN)
export class MerchantOperationsController {
 constructor(private readonly service:MerchantOperationsService,@InjectConnection() private readonly db:Connection,@InjectModel('MerchantIngredient') private readonly ingredients:Model<Ingredient>,@InjectModel('MerchantExpense') private readonly expenses:Model<Expense>,@InjectModel('MerchantStockJournal') private readonly journals:Model<StockJournal>,@InjectModel(Order.name) private readonly orders:Model<Order>){}
 @Get() @Header('Cache-Control','private, no-store') overview(@Req() req:ReqUser){return this.service.overview(oid(req.user.restaurantId));}
 @Patch('settings') settings(@Req() req:ReqUser,@Body() dto:SettingsDto){return this.service.configure(oid(req.user.restaurantId),dto);}
 @Post('run') run(@Req() req:ReqUser){return this.service.runStore(oid(req.user.restaurantId));}
 @Post('purchase/:id') async purchase(@Req() req:ReqUser,@Param('id') id:string,@Body() dto:PurchaseDto){
  const restaurantId=oid(req.user.restaurantId),itemId=oid(id),operationId=`purchase-${dto.operationId}`,note=dto.note.trim();if(!note)throw new BadRequestException('Informe a referência da compra.');
  await stockLedger(this.ingredients).init();
  const session=await this.db.startSession();try{return await session.withTransaction(async()=>{
    const item=await this.ingredients.findOne({restaurantId,_id:itemId}).select('-movements').session(session).lean();if(!item)throw new BadRequestException('Insumo não encontrado.');
    let quantity:number;try{quantity=baseQuantity(dto.quantity,dto.sourceUnit??item.unit,item.unit);}catch{throw new BadRequestException('Quantidade ou unidade incompatível com o insumo.');}
    const entry=await previousStockMovement(this.ingredients,restaurantId,itemId,operationId,session);const recordedNote=`Compra: ${note} | ${dto.costCents} centavos`;
    if(entry){if(entry.delta!==quantity||entry.note!==recordedNote)throw new ConflictException('Identificador já utilizado em outra compra.');return {quantity:item.quantity,repeated:true};}
    let next:ReturnType<typeof weightedPurchase>;try{next=weightedPurchase(item.quantity,item.packageQuantity,item.packageCostCents,quantity,dto.costCents);}catch{throw new BadRequestException('Quantidade ou custo inválido.');}
    const result=await this.ingredients.updateOne(stockMovementFilter(restaurantId,itemId,quantity,operationId),{$set:next},{session});if(!result.modifiedCount)throw new ConflictException('Compra não registrada. Confira o saldo.');
    await appendStockMovement(this.ingredients,restaurantId,itemId,{operationId,delta:quantity,note:recordedNote,actor:req.user.sub,at:new Date()},session);return next;
  });}finally{await session.endSession();}
 }
 @Post('financial') @Header('Cache-Control','private, no-store') async financial(@Req() req:ReqUser,@Body() dto:DatesDto){
  if(!validDay(dto.start)||!validDay(dto.end))throw new BadRequestException('Datas inválidas.');const range=zonedDateRange(dto.start,dto.end,'America/Belem');if(+range.end-+range.start>93*86400000)throw new BadRequestException('Consulte até 93 dias.');const restaurantId=oid(req.user.restaurantId),today=localDay(new Date());
  const [sales,journal,commitments,paid]=await Promise.all([
    this.orders.aggregate<{orders:number;netCents:number}>([{$match:{restaurantId,status:'COMPLETED',$or:[{completedAt:{$gte:range.start,$lte:range.end}},{completedAt:null,createdAt:{$gte:range.start,$lte:range.end}}]}},{$group:{_id:null,orders:{$sum:1},netCents:{$sum:{$subtract:[{$ifNull:['$subtotalCents',{$round:[{$multiply:[{$ifNull:['$subtotal',0]},100]},0]}]},{$ifNull:['$discountCents',{$round:[{$multiply:[{$ifNull:['$discount',0]},100]},0]}]}]}}}}]).option({maxTimeMS:10000}).exec(),
    this.journals.aggregate<{orders:number;costCents:number;withAddons:number}>([{$match:{restaurantId,state:'APPLIED',completedAt:{$gte:range.start,$lte:range.end}}},{$lookup:{from:this.orders.collection.name,localField:'orderId',foreignField:'_id',as:'order'}},{$match:{'order.restaurantId':restaurantId,'order.status':'COMPLETED'}},{$group:{_id:null,orders:{$sum:1},costCents:{$sum:'$costCents'},withAddons:{$sum:{$cond:['$hasAddons',1,0]}}}}]).option({maxTimeMS:10000}).exec(),
    this.expenses.aggregate<{dueDay:string;amountCents:number}>([{$match:{restaurantId,paidAt:null,dueDay:{$gte:dto.start,$lte:dto.end}}},{$group:{_id:'$dueDay',amountCents:{$sum:'$amountCents'}}},{$sort:{_id:1}},{$project:{_id:0,dueDay:'$_id',amountCents:1}}]).option({maxTimeMS:10000}).exec(),
    this.expenses.aggregate<{_id:string;amountCents:number}>([{$match:{restaurantId,paidDay:{$gte:dto.start,$lte:dto.end}}},{$group:{_id:{$ifNull:['$category','UNCLASSIFIED']},amountCents:{$sum:'$amountCents'}}}]).option({maxTimeMS:10000}).exec()
  ]);const revenue=sales[0]??{orders:0,netCents:0},cost=journal[0]??{orders:0,costCents:0,withAddons:0};const paidByCategory=Object.fromEntries(paid.map(r=>[r._id,r.amountCents]));return {revenue,cost,paidByCategory,coverageComplete:revenue.orders===cost.orders&&cost.withAddons===0,commitments:stockProjection(commitments,today)};
 }
}
