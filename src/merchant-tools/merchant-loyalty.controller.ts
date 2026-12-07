import {BadRequestException,Body,ConflictException,Controller,Get,Header,Param,Patch,Post,Req,UseGuards} from '@nestjs/common';
import {InjectConnection,InjectModel} from '@nestjs/mongoose';
import {IsIn,IsInt,IsString,Matches,Max,MaxLength,Min,MinLength} from 'class-validator';
import {Connection,Model,Types,ClientSession,PipelineStage} from 'mongoose';
import {JwtGuard} from '../auth/jwt.guard';
import {Role} from '../common/roles';
import {Roles,RolesGuard} from '../common/roles.guard';
import {Order} from '../common/schemas';
import {LoyaltyProgram,LoyaltyAccount} from './merchant-loyalty.schemas';
import {LoyaltyMode,loyaltyBalance} from './merchant-loyalty-logic';
class ProgramDto {@IsIn(['POINTS','CASHBACK']) mode!:LoyaltyMode;@IsInt() @Min(1) @Max(100) rate!:number;@IsString() @MinLength(1) @MaxLength(300) rewardDescription!:string;}
class RedeemDto {@IsInt() @Min(1) @Max(100000000) amount!:number;@IsString() @MinLength(1) @MaxLength(200) note!:string;@Matches(/^[a-zA-Z0-9-]{16,80}$/) operationId!:string;}
type ReqUser={user:{restaurantId:string;sub:string}};
function oid(value:string){if(!/^[a-f0-9]{24}$/i.test(value))throw new BadRequestException('Identificador inválido.');return new Types.ObjectId(value);}
@Controller('merchant/loyalty') @UseGuards(JwtGuard,RolesGuard) @Roles(Role.RESTAURANT_ADMIN)
export class MerchantLoyaltyController {
 constructor(@InjectConnection() private readonly db:Connection,@InjectModel(Order.name) private readonly orders:Model<Order>,@InjectModel('MerchantLoyaltyProgram') private readonly programs:Model<LoyaltyProgram>,@InjectModel('MerchantLoyaltyAccount') private readonly accounts:Model<LoyaltyAccount>){}
 @Post('program') async create(@Req() req:ReqUser,@Body() dto:ProgramDto){await this.programs.init();const description=dto.rewardDescription.trim();if(!description)throw new BadRequestException('Descreva a recompensa.');try{return await this.programs.create({restaurantId:oid(req.user.restaurantId),mode:dto.mode,rate:dto.rate,rewardDescription:description,startsAt:new Date()});}catch(e){if((e as {code?:number}).code===11000)throw new ConflictException('Já existe programa. A regra não pode ser alterada retroativamente.');throw e;}}
 private earnedPipeline(program:LoyaltyProgram,customerId?:Types.ObjectId):PipelineStage[]{return [{$match:{restaurantId:program.restaurantId,status:'COMPLETED',completedAt:{$gte:program.startsAt,$lte:program.endsAt&&program.endsAt<new Date()?program.endsAt:new Date()},customerId:customerId??{$type:'objectId'}}},{$sort:{completedAt:-1,_id:-1}},{$project:{customerId:1,customerName:1,earned:{$floor:{$divide:[{$multiply:[{$max:[0,{$subtract:[{$ifNull:['$subtotalCents',{$round:[{$multiply:[{$ifNull:['$subtotal',0]},100]},0]}]},{$ifNull:['$discountCents',{$round:[{$multiply:[{$ifNull:['$discount',0]},100]},0]}]}]}]},program.rate]},100]}}}},{$group:{_id:'$customerId',name:{$first:'$customerName'},earned:{$sum:'$earned'}}}];}
 @Patch('program/stop') async stop(@Req() req:ReqUser){const restaurantId=oid(req.user.restaurantId);const result=await this.programs.updateOne({restaurantId,endsAt:null},{$set:{endsAt:new Date()}});return {stopped:!!result.modifiedCount};}
 @Get() @Header('Cache-Control','private, no-store') async list(@Req() req:ReqUser){
  const restaurantId=oid(req.user.restaurantId),program=await this.programs.findOne({restaurantId}).lean();if(!program)return {program:null,rows:[]};
  const rows=await this.orders.aggregate<{_id:Types.ObjectId;name?:string;earned:number;spent:number}>([...this.earnedPipeline(program),{$unionWith:{coll:this.accounts.collection.name,pipeline:[{$match:{restaurantId}},{$project:{_id:'$customerId',earned:{$literal:0},spent:1}}]}},{$group:{_id:'$_id',name:{$max:'$name'},earned:{$sum:'$earned'},spent:{$sum:'$spent'}}},{$sort:{earned:-1,spent:-1,_id:1}},{$limit:100}]).option({maxTimeMS:10000}).exec();
  return {program,rows:rows.map(r=>({customerId:String(r._id),name:r.name||`Cliente ${String(r._id).slice(-8)}`,earned:r.earned,spent:r.spent,balance:loyaltyBalance(r.earned,r.spent)}))};
 }
 @Get('customers/:id') @Header('Cache-Control','private, no-store') async detail(@Req() req:ReqUser,@Param('id') id:string){const restaurantId=oid(req.user.restaurantId),customerId=oid(id),program=await this.programs.findOne({restaurantId}).lean();if(!program)throw new BadRequestException('Programa não configurado.');const [earned,account]=await Promise.all([this.earned(program,customerId),this.accounts.findOne({restaurantId,customerId}).select({spent:1,redemptions:{$slice:-100}}).lean()]);if(!earned&&!account)throw new BadRequestException('Cliente sem benefícios identificados.');return {earned,spent:account?.spent??0,balance:loyaltyBalance(earned,account?.spent??0),redemptions:account?.redemptions??[]};}
 private async earned(program:LoyaltyProgram,customerId:Types.ObjectId,session?:ClientSession){const query=this.orders.aggregate<{earned:number}>(this.earnedPipeline(program,customerId)).option({maxTimeMS:10000});if(session)query.session(session);const rows=await query.exec();return rows[0]?.earned??0;}
 @Post('customers/:id/redeem') async redeem(@Req() req:ReqUser,@Param('id') id:string,@Body() dto:RedeemDto){const restaurantId=oid(req.user.restaurantId),customerId=oid(id),note=dto.note.trim();if(!note)throw new BadRequestException('Informe a referência do resgate.');await this.accounts.init();const session=await this.db.startSession();try{return await session.withTransaction(async()=>{
   const program=await this.programs.findOne({restaurantId}).session(session).lean();if(!program)throw new BadRequestException('Programa não configurado.');
   // An account write serializes competing redemptions. Unique index guards creation across dynos.
   const account=await this.accounts.findOneAndUpdate({restaurantId,customerId},{$setOnInsert:{restaurantId,customerId,spent:0,redemptions:[]}},{upsert:true,new:true,session}).lean();if(!account)throw new ConflictException('Conta indisponível.');
   const previous=account.redemptions.find(r=>r.operationId===dto.operationId);const earned=await this.earned(program,customerId,session);
   if(previous){if(previous.amount!==dto.amount||previous.note!==note)throw new ConflictException('Identificador de resgate reutilizado.');return {balance:loyaltyBalance(earned,account.spent),repeated:true};}
   const balance=loyaltyBalance(earned,account.spent);if(balance<dto.amount)throw new ConflictException('Saldo insuficiente.');
   const result=await this.accounts.updateOne({_id:account._id,restaurantId,spent:account.spent,'redemptions.operationId':{$ne:dto.operationId},'redemptions.9999':{$exists:false}},{$inc:{spent:dto.amount},$push:{redemptions:{operationId:dto.operationId,amount:dto.amount,note,actor:req.user.sub,at:new Date()}}},{session});if(!result.modifiedCount)throw new ConflictException('Resgate não registrado.');return {balance:balance-dto.amount};
 });}catch(e){if((e as {code?:number}).code===11000)throw new ConflictException('Operação concorrente. Tente novamente com o mesmo identificador.');throw e;}finally{await session.endSession();}}
}
