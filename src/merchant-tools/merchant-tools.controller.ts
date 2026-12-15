import { requireAccess } from '../auth/employee-access';
import { BadRequestException, Body, ConflictException, Controller, Get, Header, NotFoundException, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsMongoId, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { Model, PipelineStage, Types } from 'mongoose';
import { JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { Coupon, Order, Product } from '../common/schemas';
import { zonedDateRange } from '../common/date-range';
import { crmListPipeline } from '../orders/merchant-crm-query';
import { Campaign, Expense, Ingredient, Recipe } from './merchant-tools.schemas';
import { appendStockMovement, previousStockMovement, stockLedger } from './stock-movement-ledger';
import { localDay, merchantAlerts, normalizeCoupon, recipeCostCents, stockMovementFilter, validCouponValue, validDay } from './merchant-tools-logic';
class CouponDto {
 @IsString() @Matches(/^[A-Za-z0-9_-]{3,32}$/) code!:string;
 @IsIn(['FIXED','PERCENTAGE']) type!:'FIXED'|'PERCENTAGE';
 @IsInt() @Min(1) @Max(10000000) value!:number;
 @IsInt() @Min(0) @Max(10000000) minimumCents!:number;
 @IsOptional() @IsInt() @Min(1) @Max(100000) usageLimit?:number;
 @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) endsDay?:string;
 @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) startsDay?:string;
}
class ActiveDto { @IsBoolean() active!:boolean; }
class CampaignDto { @IsString() @MinLength(1) @MaxLength(100) name!:string; @IsIn(['all','new','returning','inactive']) segment!:string; @IsString() @MinLength(1) @MaxLength(1000) message!:string; @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) scheduledDay?:string; }
class IngredientDto { @IsString() @MinLength(1) @MaxLength(100) name!:string; @IsIn(['g','ml','un']) unit!:string; @IsInt() @Min(0) @Max(1000000000) minimum!:number; @IsInt() @Min(1) @Max(1000000000) packageQuantity!:number; @IsInt() @Min(0) @Max(10000000) packageCostCents!:number; }
class IngredientCostDto { @IsInt() @Min(0) @Max(1000000000) minimum!:number; @IsInt() @Min(1) @Max(1000000000) packageQuantity!:number; @IsInt() @Min(0) @Max(10000000) packageCostCents!:number; }
class MovementDto { @IsInt() @Min(-1000000000) @Max(1000000000) delta!:number; @IsString() @MinLength(1) @MaxLength(200) note!:string; @Matches(/^[a-zA-Z0-9-]{16,80}$/) operationId!:string; }
class RecipeLineDto { @IsMongoId() ingredientId!:string; @IsInt() @Min(1) @Max(1000000) quantity!:number; }
class RecipeDto { @IsMongoId() productId!:string; @IsArray() @ArrayMinSize(1) @ArrayMaxSize(30) @ValidateNested({each:true}) @Type(()=>RecipeLineDto) lines!:RecipeLineDto[]; }
class ExpenseDto { @IsString() @MinLength(1) @MaxLength(150) description!:string; @IsInt() @Min(1) @Max(100000000) amountCents!:number; @Matches(/^\d{4}-\d{2}-\d{2}$/) dueDay!:string; @IsOptional() @IsIn(['OPERATING','INVENTORY','OTHER','UNCLASSIFIED']) category?:Expense['category']; }
class ExpenseCategoryDto { @IsIn(['OPERATING','INVENTORY','OTHER','UNCLASSIFIED']) category!:NonNullable<Expense['category']>; }
class RangeDto { @Matches(/^\d{4}-\d{2}-\d{2}$/) start!:string; @Matches(/^\d{4}-\d{2}-\d{2}$/) end!:string; }
type MerchantReq={user:{restaurantId:string;sub:string;role:Role;permissions?:string[]}};
function oid(value:string){if(!/^[a-f0-9]{24}$/i.test(value||''))throw new BadRequestException('Identificador inválido.');return new Types.ObjectId(value);}
function text(value:string){const v=value.trim();if(!v)throw new BadRequestException('Preencha o texto.');return v;}
async function unique<T>(operation:Promise<T>){try{return await operation;}catch(e){if((e as {code?:number}).code===11000)throw new ConflictException('Registro já existente.');throw e;}}
@Controller('merchant/tools') @UseGuards(JwtGuard,RolesGuard) @Roles(Role.RESTAURANT_ADMIN)
export class MerchantToolsController {
 constructor(@InjectModel(Coupon.name) private readonly coupons:Model<Coupon>, @InjectModel('MerchantCampaign') private readonly campaigns:Model<Campaign>, @InjectModel('MerchantIngredient') private readonly ingredients:Model<Ingredient>, @InjectModel('MerchantRecipe') private readonly recipes:Model<Recipe>, @InjectModel('MerchantExpense') private readonly expenses:Model<Expense>, @InjectModel(Product.name) private readonly products:Model<Product>, @InjectModel(Order.name) private readonly orders:Model<Order>){}
 private tenant(req:MerchantReq){return oid(req.user.restaurantId);}
 @Get('marketing') @Header('Cache-Control','private, no-store') async marketing(@Req() req:MerchantReq){const restaurantId=this.tenant(req);const [coupons,campaigns]=await Promise.all([this.coupons.find({restaurantId}).sort({_id:-1}).limit(200).lean(),this.campaigns.find({restaurantId,archived:false}).sort({_id:-1}).limit(100).lean()]);return {coupons,campaigns};}
 @Post('coupons') async createCoupon(@Req() req:MerchantReq,@Body() dto:CouponDto){if(!validCouponValue(dto.type,dto.value))throw new BadRequestException('Desconto inválido.');const today=localDay(new Date());if(dto.startsDay&&(!validDay(dto.startsDay)||dto.startsDay<today||!!dto.endsDay&&dto.startsDay>dto.endsDay))throw new BadRequestException('Início inválido.');if(dto.endsDay&&(!validDay(dto.endsDay)||dto.endsDay<today))throw new BadRequestException('Validade inválida.');return unique(this.coupons.create({restaurantId:this.tenant(req),code:normalizeCoupon(dto.code),type:dto.type,value:dto.type==='FIXED'?dto.value/100:dto.value,minimumOrder:dto.minimumCents/100,usageLimit:dto.usageLimit,...(dto.startsDay?{startsAt:zonedDateRange(dto.startsDay,dto.startsDay,'America/Belem').start}:{}),...(dto.endsDay?{endsAt:zonedDateRange(dto.endsDay,dto.endsDay,'America/Belem').end}:{}),active:true,usageCount:0}));}
 @Patch('coupons/:id') async toggleCoupon(@Req() req:MerchantReq,@Param('id') id:string,@Body() dto:ActiveDto){const row=await this.coupons.findOneAndUpdate({_id:oid(id),restaurantId:this.tenant(req)},{$set:{active:dto.active}},{new:true}).lean();if(!row)throw new NotFoundException();return row;}
 @Post('campaigns') createCampaign(@Req() req:MerchantReq,@Body() dto:CampaignDto){if(dto.scheduledDay&&(!validDay(dto.scheduledDay)||dto.scheduledDay<localDay(new Date())))throw new BadRequestException('Data de planejamento inválida.');return this.campaigns.create({restaurantId:this.tenant(req),name:text(dto.name),segment:dto.segment,message:text(dto.message),scheduledDay:dto.scheduledDay,archived:false});}
 @Patch('campaigns/:id/archive') async archive(@Req() req:MerchantReq,@Param('id') id:string){const result=await this.campaigns.updateOne({_id:oid(id),restaurantId:this.tenant(req)},{$set:{archived:true}});if(!result.matchedCount)throw new NotFoundException();return {ok:true};}
 @Get('stock') @Roles(Role.EMPLOYEE) @Header('Cache-Control','private, no-store')
 async stock(@Req() req:MerchantReq){
   requireAccess(req.user,'STOCK_VIEW');
   return this.ingredients.find({restaurantId:this.tenant(req)}).select('name quantity unit minimum').sort({name:1}).limit(500).lean();
 }
 @Get('inventory') @Header('Cache-Control','private, no-store') async inventory(@Req() req:MerchantReq){const restaurantId=this.tenant(req);const [ingredients,products,recipes]=await Promise.all([this.ingredients.find({restaurantId}).select('-movements').sort({name:1}).limit(500).lean(),this.products.find({restaurantId,archivedAt:null}).select('name price priceCents promotionalPrice promotionalPriceCents').sort({name:1}).limit(500).lean(),this.recipes.find({restaurantId}).limit(500).lean()]);return {ingredients,products,recipes};}
 @Post('ingredients') async addIngredient(@Req() req:MerchantReq,@Body() dto:IngredientDto){return unique(this.ingredients.create({...dto,name:text(dto.name),restaurantId:this.tenant(req),quantity:0,movements:[]}));}
 @Patch('ingredients/:id/cost') async updateCost(@Req() req:MerchantReq,@Param('id') id:string,@Body() dto:IngredientCostDto){const row=await this.ingredients.findOneAndUpdate({_id:oid(id),restaurantId:this.tenant(req)},{$set:{minimum:dto.minimum,packageQuantity:dto.packageQuantity,packageCostCents:dto.packageCostCents}},{new:true,runValidators:true}).select('-movements').lean();if(!row)throw new NotFoundException();return row;}
 @Get('ingredients/:id/movements') @Header('Cache-Control','private, no-store') async movements(@Req() req:MerchantReq,@Param('id') id:string){
  const restaurantId=this.tenant(req),ingredientId=oid(id);
  const row=await this.ingredients.findOne({_id:ingredientId,restaurantId}).select({movements:{$slice:-100}}).lean();if(!row)throw new NotFoundException();
  const recent=await stockLedger(this.ingredients).find({restaurantId,ingredientId}).sort({at:-1,_id:-1}).limit(100).select('operationId delta note actor at -_id').lean();
  return {rows:[...recent,...(row.movements??[]).reverse()].sort((a,b)=>+new Date(b.at)-+new Date(a.at)).slice(0,100)};
 }
 @Post('ingredients/:id/movements') @Roles(Role.RESTAURANT_ADMIN,Role.EMPLOYEE) async move(@Req() req:MerchantReq,@Param('id') id:string,@Body() dto:MovementDto){
  requireAccess(req.user,'STOCK_VIEW','STOCK_MOVE');
  if(/^(stock-(sale|return)-|purchase-)/i.test(dto.operationId))throw new BadRequestException('Identificador reservado.');if(!dto.delta)throw new BadRequestException('Informe uma quantidade diferente de zero.');
  const restaurantId=this.tenant(req),itemId=oid(id),note=text(dto.note);
  await stockLedger(this.ingredients).init();
  return this.ingredients.db.transaction(async session=>{
    const ingredient=await this.ingredients.findOne({_id:itemId,restaurantId}).select('-movements').session(session).lean();if(!ingredient)throw new NotFoundException();
    const prior=await previousStockMovement(this.ingredients,restaurantId,itemId,dto.operationId,session);
    if(prior){if(prior.delta===dto.delta&&prior.note===note)return {quantity:ingredient.quantity,repeated:true};throw new ConflictException('Identificador já utilizado em outro movimento.');}
    const row=await this.ingredients.findOneAndUpdate(stockMovementFilter(restaurantId,itemId,dto.delta,dto.operationId),{$inc:{quantity:dto.delta}},{new:true,session}).select('-movements').lean();
    if(!row)throw new ConflictException('Movimento não aplicado: confira o saldo.');
    await appendStockMovement(this.ingredients,restaurantId,itemId,{operationId:dto.operationId,delta:dto.delta,note,actor:req.user.sub,at:new Date()},session);return row;
  });
 }
 @Post('recipes') async saveRecipe(@Req() req:MerchantReq,@Body() dto:RecipeDto){const restaurantId=this.tenant(req),productId=oid(dto.productId);const ids=dto.lines.map(l=>oid(l.ingredientId));if(new Set(ids.map(String)).size!==ids.length)throw new BadRequestException('Não repita o mesmo insumo.');const [product,count]=await Promise.all([this.products.exists({_id:productId,restaurantId,archivedAt:null}),this.ingredients.countDocuments({restaurantId,_id:{$in:ids}})]);if(!product||count!==ids.length)throw new BadRequestException('Produto ou insumo não pertence à loja.');return unique(this.recipes.findOneAndUpdate({restaurantId,productId},{$set:{lines:dto.lines.map(l=>({ingredientId:oid(l.ingredientId),quantity:l.quantity}))}},{new:true,upsert:true,runValidators:true}).lean().exec());}
 @Get('expenses') @Header('Cache-Control','private, no-store') async listExpenses(@Req() req:MerchantReq){return {rows:await this.expenses.find({restaurantId:this.tenant(req)}).sort({dueDay:-1,_id:-1}).limit(200).lean()};}
 @Post('expenses') addExpense(@Req() req:MerchantReq,@Body() dto:ExpenseDto){if(!validDay(dto.dueDay))throw new BadRequestException('Data inválida.');return this.expenses.create({...dto,description:text(dto.description),restaurantId:this.tenant(req)});}
 @Patch('expenses/:id/category') async classify(@Req() req:MerchantReq,@Param('id') id:string,@Body() dto:ExpenseCategoryDto){const r=await this.expenses.findOneAndUpdate({_id:oid(id),restaurantId:this.tenant(req)},{$set:{category:dto.category}},{new:true,runValidators:true}).lean();if(!r)throw new NotFoundException();return r;}
 @Patch('expenses/:id/pay') async pay(@Req() req:MerchantReq,@Param('id') id:string){const filter={_id:oid(id),restaurantId:this.tenant(req)};const now=new Date();const row=await this.expenses.findOneAndUpdate({...filter,paidAt:null},{$set:{paidAt:now,paidDay:localDay(now),paidBy:req.user.sub}},{new:true}).lean();if(row)return row;const prior=await this.expenses.findOne(filter).lean();if(!prior)throw new NotFoundException();return prior;}
 @Post('profitability') @Header('Cache-Control','private, no-store') async profitability(@Req() req:MerchantReq,@Body() dto:RangeDto){const restaurantId=this.tenant(req);const range=zonedDateRange(dto.start,dto.end,'America/Belem');if(range.end.getTime()-range.start.getTime()>93*86400000)throw new BadRequestException('Consulte até 93 dias.');const match={restaurantId,status:'COMPLETED',$or:[{completedAt:{$gte:range.start,$lte:range.end}},{completedAt:null,createdAt:{$gte:range.start,$lte:range.end}}]};const [sales,recipes,ingredients,expenses]=await Promise.all([this.orders.aggregate<{totals:{orders:number;subtotalCents:number;discountCents:number}[];products:{_id:Types.ObjectId|null;quantity:number}[]}>([{$match:match},{$facet:{totals:[{$group:{_id:null,orders:{$sum:1},subtotalCents:{$sum:{$ifNull:['$subtotalCents',{$round:[{$multiply:[{$ifNull:['$subtotal',0]},100]},0]}]}},discountCents:{$sum:{$ifNull:['$discountCents',{$round:[{$multiply:[{$ifNull:['$discount',0]},100]},0]}]}}}}],products:[{$unwind:'$items'},{$group:{_id:{$ifNull:['$items.productId',null]},quantity:{$sum:'$items.quantity'}}}]}}] as PipelineStage[]).option({maxTimeMS:10000}).exec(),this.recipes.find({restaurantId}).lean(),this.ingredients.find({restaurantId}).select('-movements').lean(),this.expenses.aggregate<{_id:null;amountCents:number}>([{$match:{restaurantId,paidDay:{$gte:dto.start,$lte:dto.end}}},{$group:{_id:null,amountCents:{$sum:'$amountCents'}}}]).exec()]);const stock=new Map(ingredients.map(i=>[String(i._id),i]));const costs=new Map(recipes.map(r=>[String(r.productId),r.lines]));let estimatedCostCents=0,coveredUnits=0,totalUnits=0;for(const p of sales[0]?.products??[]){totalUnits+=p.quantity;const lines=costs.get(String(p._id));if(!lines?.length||lines.some(l=>!stock.has(String(l.ingredientId))))continue;const cost=recipeCostCents(lines.map(l=>({...stock.get(String(l.ingredientId))!,quantity:l.quantity})));estimatedCostCents+=cost*p.quantity;coveredUnits+=p.quantity;}return { ...(sales[0]?.totals[0]??{orders:0,subtotalCents:0,discountCents:0}),estimatedCostCents,coveredUnits,totalUnits,paidExpensesCents:expenses[0]?.amountCents??0};}
 @Get('alerts') @Header('Cache-Control','private, no-store') async alerts(@Req() req:MerchantReq){const restaurantId=this.tenant(req),now=new Date();const [stock,overdue,crm,planned]=await Promise.all([this.ingredients.countDocuments({restaurantId,$expr:{$lte:['$quantity','$minimum']}}),this.expenses.countDocuments({restaurantId,paidAt:null,dueDay:{$lt:localDay(now)}}),this.orders.aggregate<{summary:{inactive:number}[]}>(crmListPipeline(restaurantId,now,{page:1}) as PipelineStage[]).allowDiskUse(true).option({maxTimeMS:10000}).exec(),this.campaigns.countDocuments({restaurantId,archived:false,scheduledDay:{$lte:localDay(now)}})]);return {rows:[...merchantAlerts(stock,overdue,crm[0]?.summary[0]?.inactive??0),{key:'marketing',count:planned,label:'Campanhas planejadas pendentes'}]};}
}
