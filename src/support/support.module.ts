import { BadRequestException, Body, Controller, Get, Module, NotFoundException, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { InjectModel, MongooseModule, Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { IsIn, IsString, Length } from 'class-validator';
import { AuthModule } from '../auth/auth.module';
import { JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { Restaurant, RestaurantSchema } from '../common/schemas';
const states = ['OPEN', 'IN_PROGRESS', 'RESOLVED'] as const;
const categories = ['TECHNICAL','BILLING','WHATSAPP','OTHER'] as const;
@Schema({ _id: false })
class TicketReply {
  @Prop({required:true}) text!: string;
  @Prop({required:true, enum:[Role.SUPER_ADMIN,Role.RESTAURANT_ADMIN]}) role!: string;
  @Prop({required:true,type:Types.ObjectId}) authorId!: Types.ObjectId;
  @Prop({required:true}) at!: Date;
}
@Schema({timestamps:true,collection:'support_tickets'})
class Ticket {
  @Prop({required:true,type:Types.ObjectId,ref:'Restaurant'}) restaurantId!: Types.ObjectId;
  @Prop({required:true,type:Types.ObjectId}) openedBy!: Types.ObjectId;
  @Prop({required:true}) subject!: string;
  @Prop({required:true,enum:[...categories]}) category!: string;
  @Prop({required:true}) description!: string;
  @Prop({default:'OPEN',enum:[...states]}) status!: string;
  @Prop({type:[SchemaFactory.createForClass(TicketReply)],default:[]}) replies!: TicketReply[];
}
const TicketSchema=SchemaFactory.createForClass(Ticket);
TicketSchema.index({restaurantId:1,updatedAt:-1}); TicketSchema.index({status:1,updatedAt:-1});
class CreateDto { @IsString() @Length(3,120) subject!:string; @IsIn([...categories]) category!:string; @IsString() @Length(10,4000) description!:string; }
class ReplyDto { @IsString() @Length(1,4000) text!:string; }
class StatusDto { @IsIn([...states]) status!:string; }
type Actor={user:{sub:string;role:Role;restaurantId?:string}};
function oid(v:string|undefined){if(!v||! /^[a-f0-9]{24}$/i.test(v))throw new BadRequestException('Identificador inválido.');return new Types.ObjectId(v);}
@Controller('support/tickets')
@UseGuards(JwtGuard,RolesGuard)
@Roles(Role.SUPER_ADMIN,Role.RESTAURANT_ADMIN)
class SupportController {
  constructor(@InjectModel(Ticket.name) private tickets:Model<Ticket>,@InjectModel(Restaurant.name) private restaurants:Model<Restaurant>){}
  private scope(r:Actor){return r.user.role===Role.SUPER_ADMIN?{}:{restaurantId:oid(r.user.restaurantId)};}
  @Get() async list(@Req() r:Actor,@Query('status') status?:string,@Query('page') page='1'){
    const p=Number(page);if(!Number.isInteger(p)||p<1||p>10000||(status&&!states.some(s=>s===status)))throw new BadRequestException('Filtro inválido.');
    const filter={...this.scope(r),...(status?{status}:{})};
    const [rows,total]=await Promise.all([this.tickets.find(filter).select('-replies -description').populate('restaurantId','name tradeName').sort({updatedAt:-1,_id:-1}).skip((p-1)*25).limit(25).lean(),this.tickets.countDocuments(filter)]);return {rows,total,page:p};
  }
  @Post() @Roles(Role.RESTAURANT_ADMIN) async create(@Req() r:Actor,@Body() b:CreateDto){
    const restaurantId=oid(r.user.restaurantId);if(!await this.restaurants.exists({_id:restaurantId}))throw new NotFoundException('Loja não encontrada.');
    if(b.subject.trim().length<3||b.description.trim().length<10)throw new BadRequestException('Preencha assunto e descrição.');
    return this.tickets.create({restaurantId,openedBy:oid(r.user.sub),subject:b.subject.trim(),category:b.category,description:b.description.trim()});
  }
  @Get(':id') async detail(@Req() r:Actor,@Param('id') id:string){const row=await this.tickets.findOne({_id:oid(id),...this.scope(r)}).populate('restaurantId','name tradeName').lean();if(!row)throw new NotFoundException('Chamado não encontrado.');return row;}
  @Post(':id/replies') async reply(@Req() r:Actor,@Param('id') id:string,@Body() b:ReplyDto){
    if(!b.text.trim())throw new BadRequestException('Escreva uma resposta.');
    const row=await this.tickets.findOneAndUpdate({_id:oid(id),...this.scope(r),status:{$ne:'RESOLVED'},'replies.199':{$exists:false}},{$push:{replies:{text:b.text.trim(),role:r.user.role,authorId:oid(r.user.sub),at:new Date()}}},{new:true}).lean();if(!row)throw new NotFoundException('Chamado encerrado, inexistente ou limite de respostas atingido.');return {ok:true};
  }
  @Patch(':id/status') @Roles(Role.SUPER_ADMIN) async status(@Req() r:Actor,@Param('id') id:string,@Body() b:StatusDto){const row=await this.tickets.findOneAndUpdate({_id:oid(id)},{$set:{status:b.status}},{new:true}).lean();if(!row)throw new NotFoundException('Chamado não encontrado.');return {ok:true};}
}
@Module({imports:[AuthModule,MongooseModule.forFeature([{name:Ticket.name,schema:TicketSchema},{name:Restaurant.name,schema:RestaurantSchema}])],controllers:[SupportController]})
export class SupportModule{}
