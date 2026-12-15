import { requireAccess } from '../auth/employee-access';
import { BadRequestException, Body, Controller, Get, Header, Headers, HttpCode, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsMongoId, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import { JwtGuard } from '../auth/jwt.guard'; import { Role } from '../common/roles'; import { Roles, RolesGuard } from '../common/roles.guard'; import { TenantGuard } from '../common/tenant.guard'; import { OrdersService } from './orders.service';
class AddonSelectionDto { @IsMongoId() groupId!: string; @IsMongoId() addonId!: string; }
class CheckoutItemDto { @IsMongoId() productId!: string; @IsInt() @Min(1) quantity!: number; @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => AddonSelectionDto) addons?: AddonSelectionDto[]; @IsOptional() @IsArray() @IsString({ each: true }) addonNames?: string[]; @IsOptional() @IsString() @MaxLength(500) observation?: string; }
const checkoutPaymentMethods = ['PIX', 'CASH', 'CREDIT_CARD', 'DEBIT_CARD'];

class CheckoutPricingDto {
  @IsIn(['DELIVERY', 'PICKUP']) fulfillment!: 'DELIVERY' | 'PICKUP';
  @IsOptional() @IsMongoId() deliveryZoneId?: string;
  @IsOptional() @IsObject() address?: Record<string, string>;
  @IsOptional() @IsString() @MaxLength(32) couponCode?: string;
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => CheckoutItemDto)
  items!: CheckoutItemDto[];
}

class QuoteOrderDto extends CheckoutPricingDto {
  @IsOptional() @IsIn(checkoutPaymentMethods) paymentMethod?: string;
}

class ConfirmedPricingDto {
  @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER) developmentFeeCents!: number;
  @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER) totalCents!: number;
}

class CreateOrderDto extends CheckoutPricingDto {
  @IsString() customerName!: string;
  @IsString() phone!: string;
  @IsIn(checkoutPaymentMethods) paymentMethod!: string;
  @IsOptional() @IsBoolean() needsChange?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER) changeForCents?: number;
  @ValidateIf((_, value) => value !== undefined) @IsObject() @ValidateNested() @Type(() => ConfirmedPricingDto)
  confirmedPricing?: ConfirmedPricingDto;
}
class UpdateOrderStatusDto { @IsIn(['ACCEPTED','PREPARING','READY','DELIVERED_TO_TABLE','OUT_FOR_DELIVERY','COMPLETED','REJECTED','CANCELLED']) status!: string; @IsOptional() @IsString() @MaxLength(500) reason?: string; }
class CancelOrderDto { @IsOptional() @IsString() @MaxLength(500) reason?: string; }
class OrderListQueryDto { @IsOptional() @IsIn(['pending','in_progress','completed','cancelled']) group?: string; @IsOptional() @Type(()=>Number) @IsInt() @Min(1) page?: number; @IsOptional() @Type(()=>Number) @IsInt() @Min(1) limit?: number; @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) start?: string; @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) end?: string; }
class AdminOrderListQueryDto extends OrderListQueryDto { @IsOptional() @IsString() city?: string; @IsOptional() @Matches(/^[A-Za-z]{2}$/) state?: string; }
@Controller('restaurants/:restaurantId/orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Post('quote')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  quote(@Param('restaurantId') id: string, @Body() body: QuoteOrderDto) {
    return this.orders.quote(id, body);
  }

  @Post()
  @UseGuards(JwtGuard, RolesGuard)
  @Roles(Role.CUSTOMER)
  @Header('Cache-Control', 'no-store, private')
  create(@Param('restaurantId') id: string, @Body() body: CreateOrderDto, @Req() req: { user: { sub: string; role: Role } }, @Headers('idempotency-key') key?: string) {
    if (key !== undefined && (!key.trim() || key.length > 128 || /^(?:wa-ai|pos|table-qr|table-waiter|legacy-web):/i.test(key)))
      throw new BadRequestException("Chave de confirmação inválida.");
    return this.orders.create(id, body, req.user.sub, key);
  }

  @Post('manual') @UseGuards(JwtGuard,RolesGuard,TenantGuard) @Roles(Role.RESTAURANT_ADMIN)
  manual(@Param('restaurantId') id:string,@Body() body:CreateOrderDto,@Headers('idempotency-key') key?:string){
    if (!key || !/^[a-z0-9-]{12,64}$/i.test(key) || body.fulfillment!=='DELIVERY') throw new BadRequestException('Confira o pedido e sua chave.');
    return this.orders.create(id,body,undefined,'pos:'+id+':'+key,'POS');
  }

  @Get() @UseGuards(JwtGuard,RolesGuard,TenantGuard) @Roles(Role.RESTAURANT_ADMIN,Role.SUPER_ADMIN) list(@Param('restaurantId') id:string,@Query() query:OrderListQueryDto){return query.group?this.orders.listGrouped(id,query.group,query.page,query.limit,query.start,query.end):this.orders.list(id)}
  @Patch(':orderId/status') @UseGuards(JwtGuard,RolesGuard,TenantGuard) @Roles(Role.RESTAURANT_ADMIN,Role.SUPER_ADMIN) update(@Param('restaurantId') rid:string,@Param('orderId') oid:string,@Body() body:UpdateOrderStatusDto,@Req() req:{user:{sub:string}}){return this.orders.updateStatus(rid,oid,body.status,req.user.sub,body.reason)}
}
@Controller('admin/orders') @UseGuards(JwtGuard,RolesGuard) @Roles(Role.SUPER_ADMIN) export class AdminOrdersController { constructor(private readonly orders:OrdersService){} @Get() list(@Query() query:AdminOrderListQueryDto){return this.orders.listAdminGrouped(query.group??'pending',query.page,query.limit,query.start,query.end,query.city,query.state)} }
@Controller('customer/orders') @UseGuards(JwtGuard,RolesGuard) @Roles(Role.CUSTOMER) export class CustomerOrdersController { constructor(private readonly orders:OrdersService){} @Get() list(@Req() req:{user:{sub:string}}){return this.orders.forCustomer(req.user.sub)} @Patch(':orderId/cancel') cancel(@Req() req:{user:{sub:string}},@Param('orderId') id:string,@Body() body:CancelOrderDto){return this.orders.cancelByCustomer(req.user.sub,id,body.reason)} }
@Controller('track/orders') export class PublicOrderController { constructor(private readonly orders:OrdersService){} @Get(':orderNumber/:token') @Header('Cache-Control', 'no-store') get(@Param('orderNumber') number:string,@Param('token') token:string){return this.orders.publicOrder(number,token)} }
type EmployeeRequest={user:{restaurantId:string;sub:string;permissions:string[]}};
@Controller('employee/orders') @UseGuards(JwtGuard,RolesGuard) @Roles(Role.EMPLOYEE)
export class EmployeeOrdersController {
  constructor(private readonly orders:OrdersService){}
  @Get() @Header('Cache-Control','private, no-store')
  async list(@Req() {user}:EmployeeRequest,@Query() query:OrderListQueryDto){
    requireAccess(user,'ORDERS_VIEW');
    const prices=user.permissions.includes('ORDERS_PRICES');
    const view=(order:Awaited<ReturnType<OrdersService['list']>>[number])=>({
      _id:order._id, restaurantId:order.restaurantId, orderNumber:order.orderNumber, status:order.status,
      createdAt:(order as {createdAt?:Date}).createdAt, fulfillment:order.fulfillment, checkoutSource:order.checkoutSource,
      items:order.items.map(({productName,quantity,observation,addons})=>({productName,quantity,observation,
        addons:addons?.map(({name})=>({name}))??[]})),
      ...(prices&&{totalCents:order.totalCents,total:order.total,paymentMethod:order.paymentMethod}),
    });
    if(!query.group)return (await this.orders.list(user.restaurantId)).map(view);
    const result=await this.orders.listEmployeeGrouped(user.restaurantId,query.group,query.page,query.limit);
    return {...result,items:result.items.map(view)};
  }
  @Patch(':orderId/status')
  async update(@Req() {user}:EmployeeRequest,@Param('orderId') id:string,@Body() body:UpdateOrderStatusDto){
    requireAccess(user,'ORDERS_VIEW',['CANCELLED','REJECTED'].includes(body.status)?'ORDERS_CANCEL':'ORDERS_UPDATE');
    const order=await this.orders.updateStatusAsEmployee(user.restaurantId,id,body.status,user.sub,body.reason);
    return {_id:order._id,status:order.status};
  }
}
