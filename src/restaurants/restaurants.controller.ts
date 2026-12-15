import { Body, Controller, Delete, Get, Header, HttpCode, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsEmail, IsEnum, IsIn, IsInt, IsMongoId, IsNumber, IsOptional, IsString, IsUrl, Matches, Max, MaxLength, Min, MinLength, ValidateIf, ValidateNested } from 'class-validator';
import { JwtGuard } from '../auth/jwt.guard';
import { CourierProfile } from '../couriers/policy';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { DeliveryCoverageType, IFOOD_UUID } from '../common/schemas';
import { TenantGuard } from '../common/tenant.guard';
import { DevelopmentFeeMode } from './restaurant-development-settings.schema';
import { IfoodActionDto } from './ifood-actions';
import { IfoodOrders } from './ifood-orders';
import { IfoodConnectivity } from './ifood-connectivity';
import { RestaurantsService } from './restaurants.service';

const normalizeRestaurantSlug = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-');

const optionalHttpsUrl = () => IsUrl({ protocols: ['https'], require_protocol: true, require_valid_protocol: true }, { message: 'A URL deve ser um link HTTPS válido.' });

class CreateRestaurantDto {
  @IsString() @MinLength(1) name!: string;
  @Transform(({ value }) => normalizeRestaurantSlug(String(value ?? ''))) @Matches(/^[a-z0-9-]+$/, { message: 'O endereço público deve conter apenas letras, números e hífen.' }) slug!: string;
  @IsOptional() @IsString() tradeName?: string;
  @IsOptional() @IsString() cnpj?: string;
  @IsOptional() @ValidateIf((_, value) => value !== '') @IsEmail() email?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @Matches(/^[A-Z]{2}$/) state?: string;
  @IsOptional() @IsMongoId() establishmentTypeId?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() whatsapp?: string;
  @IsOptional() @IsString() orderWhatsapp?: string;
  @IsOptional() @IsString() instagram?: string;
  @IsOptional() @ValidateIf((_, value) => value !== '') @optionalHttpsUrl() logoUrl?: string;
  @IsOptional() @ValidateIf((_, value) => value !== '') @optionalHttpsUrl() bannerUrl?: string;
  @IsOptional() @ValidateIf((_, value) => value !== '') @optionalHttpsUrl() bannerDesktopUrl?: string;
  @IsOptional() @ValidateIf((_, value) => value !== '') @optionalHttpsUrl() bannerMobileUrl?: string;
  @IsOptional() @ValidateIf((_, value) => value !== '') @optionalHttpsUrl() mapUrl?: string;
  @IsOptional() @IsString() pickupInstructions?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) restaurantCategories?: string[];
}

class UpdateRestaurantDto extends CreateRestaurantDto {
  @IsOptional() declare name: string;
  @IsOptional() declare slug: string;
  @IsOptional() @IsBoolean() open?: boolean;
  @IsOptional() @IsBoolean() blocked?: boolean;
}

class UpdateSettingsDto { @IsOptional() @IsNumber() @Min(0) minimumOrder?: number; @IsOptional() @IsBoolean() pickupEnabled?: boolean; @IsOptional() @IsBoolean() deliveryEnabled?: boolean; @IsOptional() @IsNumber() @Min(0) preparationMinutes?: number; @IsOptional() @IsNumber() @Min(0) @Max(100) serviceFeePercent?: number; @IsOptional() @IsBoolean() qrOrderingEnabled?: boolean; @IsOptional() @IsBoolean() qrRequireWaiterApproval?: boolean; }
class UpdateAdminSettingsDto extends UpdateSettingsDto { @IsOptional() @IsBoolean() rappidexEnabled?: boolean; @IsOptional() @IsBoolean() tableServiceEnabled?: boolean; @IsOptional() @IsBoolean() waiterAppEnabled?: boolean; }
class UpdateDevelopmentSettingsDto {
  @IsBoolean() developmentFeeEnabled!: boolean;
  @IsEnum(DevelopmentFeeMode) developmentFeeMode!: DevelopmentFeeMode;
  @IsBoolean() aiEnabled!: boolean;
}
class RappidexIntegrationDto { @IsBoolean() enabled!: boolean; }
class IfoodUpdateDto {
  @IsBoolean() enabled!: boolean;
  @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER - 1) revision!: number;
}
class IfoodWidgetConfigDto extends IfoodUpdateDto {
  @IsString() @Matches(IFOOD_UUID, { message: 'Informe um Widget ID válido.' }) widgetId!: string;
  @IsString() @Matches(/\S/) @MaxLength(120) name!: string;
}
class IfoodWidgetIntegrationDto extends IfoodUpdateDto {
  @ValidateIf((_, value) => value !== undefined) @IsBoolean() pdvEnabled?: boolean;
  @ValidateIf((_, value) => value !== undefined) @IsBoolean() pdvManageAll?: boolean;
  @ValidateIf((_, value) => value !== undefined) @IsBoolean() unlink?: boolean;
  @ValidateIf((dto, value) => dto.unlink !== true || value !== undefined)
  @IsString() @Matches(IFOOD_UUID, { message: 'Informe um Merchant ID válido.' }) merchantId?: string;
  @ValidateIf((dto, value) => dto.unlink !== true || value !== undefined)
  @IsString() @Matches(/\S/) @MaxLength(120) storeName?: string;
}
class DeliveryZoneDto { @IsOptional() @IsMongoId() id?: string; @IsEnum(DeliveryCoverageType) coverageType!: DeliveryCoverageType; @IsOptional() @IsString() @MinLength(1) name?: string; @IsNumber() @Min(0) fee!: number; @IsOptional() @IsBoolean() active?: boolean; }
class PaymentMethodDto { @IsIn(['PIX', 'CASH', 'CREDIT_CARD', 'DEBIT_CARD']) method!: string; @IsString() @MinLength(1) name!: string; @IsBoolean() active!: boolean; }
class BusinessPeriodDto { @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) openTime!: string; @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) closeTime!: string; }
class BusinessDayDto { @IsInt() @Min(0) @Max(6) dayOfWeek!: number; @IsBoolean() isOpen!: boolean; @IsArray() @ArrayMaxSize(12) @ValidateNested({ each: true }) @Type(() => BusinessPeriodDto) periods!: BusinessPeriodDto[]; }
class BusinessHoursDto { @IsArray() @ArrayMinSize(7) @ArrayMaxSize(7) @ValidateNested({ each: true }) @Type(() => BusinessDayDto) days!: BusinessDayDto[]; }
class EmployeeDto {
  @IsOptional() @IsBoolean() active?:boolean;
  @IsOptional() @ValidateNested() @Type(()=>CourierProfile) courier?:CourierProfile;
 @IsString() @MinLength(1) name!: string; @IsEmail() email!: string; @IsOptional() @IsString() phone?: string; @IsString() @MinLength(8) password!: string; @IsOptional() @IsIn(['WAITER','KITCHEN','BAR','CASHIER','MANAGER','COURIER','STOCK','ATTENDANT','OTHER']) employeePosition?: string; @IsOptional() @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) permissions?: string[]; }
class OwnerDto extends EmployeeDto { @IsString() @MinLength(10) reportWhatsapp!: string; }
class UpdateStoreUserDto {
  @IsOptional() @ValidateNested() @Type(()=>CourierProfile) courier?:CourierProfile;
  @IsOptional() @IsString() @MinLength(1) name?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() reportWhatsapp?: string;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsString() @MinLength(8) password?: string;
  @IsOptional() @IsIn(['WAITER','KITCHEN','BAR','CASHIER','MANAGER','COURIER','STOCK','ATTENDANT','OTHER']) employeePosition?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) permissions?: string[];
}
class EstablishmentWithOwnerDto { @ValidateNested() @Type(() => CreateRestaurantDto) establishment!: CreateRestaurantDto; @ValidateNested() @Type(() => OwnerDto) owner!: OwnerDto; }
class OwnerUpdateDto extends UpdateStoreUserDto { @IsString() userId!: string; }
class UpdateWithOwnerDto { @ValidateNested() @Type(() => UpdateRestaurantDto) establishment!: UpdateRestaurantDto; @IsOptional() @ValidateNested() @Type(() => OwnerUpdateDto) owner?: OwnerUpdateDto; }

@Controller('restaurants')
export class RestaurantsController {
  constructor(private readonly restaurants: RestaurantsService, private readonly ifoodOrders: IfoodOrders,
    private readonly ifoodConnectivity: IfoodConnectivity) {}
  @Get() @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard) list() { return this.restaurants.list(); }
  @Get('owner-integrity/diagnostic') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard) ownerIntegrityDiagnostic() { return this.restaurants.ownerIntegrityDiagnostic(); }
  @Get('integrations/rappidex') @Header('Cache-Control', 'private, no-store') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard) rappidexIntegrations() { return this.restaurants.rappidexIntegrations(); }
  @Get('integrations/ifood-widget') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  @Header('Cache-Control', 'no-store, private')
  ifoodWidgetIntegrations() { return this.restaurants.ifoodWidgetIntegrations(); }

  @Get('integrations/ifood-widget/config') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  @Header('Cache-Control', 'no-store, private')
  async ifoodWidgetConfig() { return { config: await this.restaurants.ifoodWidgetConfig() }; }

  @Patch('integrations/ifood-widget/config') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  updateIfoodWidgetConfig(@Body() body: IfoodWidgetConfigDto, @Req() req: { user: { sub: string } }) {
    return this.restaurants.updateIfoodWidgetConfig(body, req.user.sub);
  }

  @Patch(':restaurantId/integrations/ifood-widget') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  updateIfoodWidgetIntegration(@Param('restaurantId') id: string, @Body() body: IfoodWidgetIntegrationDto, @Req() req: { user: { sub: string } }) {
    return this.restaurants.updateIfoodWidgetIntegration(id, body, req.user.sub);
  }

  @Get('integrations/ifood-orders') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  @Header('Cache-Control', 'no-store, private')
  adminIfoodOrders(@Query('group') group = 'pending', @Query('page') page?: string, @Query('limit') limit?: string,
    @Query('start') start?: string, @Query('end') end?: string, @Query('city') city?: string, @Query('state') state?: string) {
    return this.ifoodOrders.listAdmin({ group, page, limit, start, end, city, state });
  }

  @Get('me/ifood-connectivity') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  @Header('Cache-Control', 'no-store, private')
  myIfoodConnectivity(@Req() req: { user: { restaurantId: string } }) {
    return this.ifoodConnectivity.check(req.user.restaurantId);
  }

  @Get(':restaurantId/integrations/ifood-connectivity') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  @Header('Cache-Control', 'no-store, private')
  adminIfoodConnectivity(@Param('restaurantId') restaurantId: string) {
    return this.ifoodConnectivity.check(restaurantId);
  }

  @Get('me/ifood-orders') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  @Header('Cache-Control', 'no-store, private')
  myIfoodOrders(@Req() req: { user: { restaurantId: string } },
    @Query('group') group?: string, @Query('page') page?: string, @Query('limit') limit?: string,
    @Query('start') start?: string, @Query('end') end?: string) {
    return this.ifoodOrders.list(req.user.restaurantId, { group, page, limit, start, end });
  }

  @Get('me/ifood-orders/:orderId/cancellation-reasons') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  @Header('Cache-Control', 'no-store, private')
  ifoodReasons(@Param('orderId') id: string, @Req() req: { user: { restaurantId: string } }) {
    return this.ifoodOrders.cancelOptions(req.user.restaurantId, id);
  }

  @Post('me/ifood-orders/:orderId/actions') @HttpCode(202) @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  submitIfoodAction(@Param('orderId') id: string, @Body() input: IfoodActionDto,
    @Req() req: { user: { sub: string; restaurantId: string } }) {
    return this.ifoodOrders.submit(req.user, id, input);
  }

  @Get('me/ifood-widget') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  @Header('Cache-Control', 'no-store, private')
  myIfoodWidget(@Req() req: { user: { restaurantId: string } }) {
    return this.restaurants.myIfoodWidget(req.user.restaurantId);
  }

  @Get('me') @Header('Cache-Control', 'no-store, private') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  mine(@Req() request: { user: { restaurantId: string } }): Promise<Record<string, unknown>> { return this.restaurants.ownerDetail(request.user.restaurantId); }
  @Get('my-context') @Roles(Role.RESTAURANT_ADMIN, Role.EMPLOYEE) @UseGuards(JwtGuard, RolesGuard)
  myContext(@Req() request: { user: { restaurantId: string } }) { return this.restaurants.memberContext(request.user.restaurantId); }
  @Patch('me') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  updateMine(@Req() request: { user: { restaurantId: string } }, @Body() body: UpdateRestaurantDto) { return this.restaurants.update(request.user.restaurantId, body, Role.RESTAURANT_ADMIN); }
  @Patch('me/settings') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  updateMySettings(@Req() request: { user: { restaurantId: string } }, @Body() body: UpdateSettingsDto) { return this.restaurants.updateSettings(request.user.restaurantId, body); }
  @Get('me/operations') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  myOperations(@Req() request: { user: { restaurantId: string } }) { return this.restaurants.operationalSettings(request.user.restaurantId); }
  @Post('me/delivery-zones') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  saveMyDeliveryZone(@Req() request: { user: { restaurantId: string } }, @Body() body: DeliveryZoneDto) { return this.restaurants.saveDeliveryZone(request.user.restaurantId, body); }
  @Patch('me/payment-methods') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  saveMyPaymentMethod(@Req() request: { user: { restaurantId: string } }, @Body() body: PaymentMethodDto) { return this.restaurants.savePaymentMethod(request.user.restaurantId, body); }
  @Get('me/business-hours') @Header('Cache-Control', 'no-store, private') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  myBusinessHours(@Req() request: { user: { restaurantId: string } }) { return this.restaurants.businessHours(request.user.restaurantId); }
  @Patch('me/business-hours') @Header('Cache-Control', 'no-store, private') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  updateMyBusinessHours(@Req() request: { user: { sub: string; restaurantId: string } }, @Body() body: BusinessHoursDto) { return this.restaurants.updateBusinessHours(request.user.restaurantId, body.days, request.user.sub, false); }
  @Get('me/permissions') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  myPermissions(@Req() request:{user:{restaurantId:string}}){return this.restaurants.accessOptions(request.user.restaurantId);}
  @Get('me/users') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  myUsers(@Req() request: { user: { restaurantId: string } }) { return this.restaurants.employeesForRestaurant(request.user.restaurantId); }
  @Post('me/users') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  addMyEmployee(@Req() request: { user: { sub:string;restaurantId: string } }, @Body() body: EmployeeDto) { return this.restaurants.addEmployee(request.user.restaurantId, body, request.user.sub); }
  @Patch('me/users/:userId') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  updateMyEmployee(@Req() request: { user: { sub:string;restaurantId: string } }, @Param('userId') userId: string, @Body() body: UpdateStoreUserDto) { return this.restaurants.updateEmployee(request.user.restaurantId, userId, body, request.user.sub); }
  @Delete('me/users/:userId') @Roles(Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  deleteMyEmployee(@Req() request: { user: { restaurantId: string } }, @Param('userId') userId: string) { return this.restaurants.deleteEmployee(request.user.restaurantId, userId); }
  @Post() @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard) create(@Body() body: CreateRestaurantDto) { return this.restaurants.create(body); }
  @Post('with-admin') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard) createWithOwner(@Body() body: EstablishmentWithOwnerDto) { return this.restaurants.createWithOwner(body.establishment as Required<Pick<CreateRestaurantDto, 'name' | 'slug' | 'city' | 'state' | 'establishmentTypeId'>> & CreateRestaurantDto, body.owner); }
  @Get(':restaurantId/admin-detail') @Header('Cache-Control', 'no-store, private') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard) adminDetail(@Param('restaurantId') id: string) { return this.restaurants.adminDetail(id); }
  @Get(':restaurantId/business-hours') @Header('Cache-Control', 'no-store, private') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard) businessHours(@Param('restaurantId') id: string) { return this.restaurants.businessHours(id); }
  @Patch(':restaurantId/business-hours') @Header('Cache-Control', 'no-store, private') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard) updateBusinessHours(@Param('restaurantId') id: string, @Req() request: { user: { sub: string } }, @Body() body: BusinessHoursDto) { return this.restaurants.updateBusinessHours(id, body.days, request.user.sub, true); }
  @Post(':restaurantId/delivery-zones') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  saveDeliveryZone(@Param('restaurantId') id: string, @Body() body: DeliveryZoneDto) { return this.restaurants.saveDeliveryZone(id, body); }
  @Patch(':restaurantId/payment-methods') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  savePaymentMethod(@Param('restaurantId') id: string, @Body() body: PaymentMethodDto) { return this.restaurants.savePaymentMethod(id, body); }
  @Patch(':restaurantId/with-owner') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard) updateWithOwner(@Req() req:{user:{sub:string}},@Param('restaurantId') id: string, @Body() body: UpdateWithOwnerDto) { return this.restaurants.updateWithOwner(id, body.establishment, body.owner,req.user.sub); }
  @Post(':restaurantId/owners') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard) addOwner(@Param('restaurantId') id: string, @Body() body: OwnerDto) { return this.restaurants.addOwner(id, body); }
  @Post(':restaurantId/employees') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard) addEmployee(@Req() req:{user:{sub:string}},@Param('restaurantId') id: string, @Body() body: EmployeeDto) { return this.restaurants.addEmployee(id, body,req.user.sub); }
  @Get(':restaurantId/users') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard) users(@Param('restaurantId') id: string) { return this.restaurants.usersForRestaurant(id); }
  @Patch(':restaurantId/users/:userId') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard) updateUser(@Req() req:{user:{sub:string}},@Param('restaurantId') restaurantId: string, @Param('userId') userId: string, @Body() body: UpdateStoreUserDto) { return this.restaurants.updateStoreUser(restaurantId, userId, body,req.user.sub); }
  @Delete(':restaurantId/employees/:userId') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard) deleteEmployee(@Param('restaurantId') restaurantId: string, @Param('userId') userId: string) { return this.restaurants.deleteEmployee(restaurantId, userId); }
  @Patch(':restaurantId') @Roles(Role.SUPER_ADMIN, Role.RESTAURANT_ADMIN) @UseGuards(JwtGuard, TenantGuard, RolesGuard) update(@Param('restaurantId') id: string, @Body() body: UpdateRestaurantDto, @Req() request: { user: { role: Role } }) { return this.restaurants.update(id, body, request.user.role); }
  @Patch(':restaurantId/integrations/rappidex') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard) updateRappidexIntegration(@Param('restaurantId') id: string, @Body() body: RappidexIntegrationDto) { return this.restaurants.updateRappidexIntegration(id, body.enabled); }
  @Patch(':restaurantId/settings') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard) updateSettings(@Param('restaurantId') id: string, @Body() body: UpdateAdminSettingsDto) { return this.restaurants.updateSettings(id, body); }
  @Patch(':restaurantId/development-settings') @Roles(Role.SUPER_ADMIN) @UseGuards(JwtGuard, RolesGuard)
  updateDevelopmentSettings(@Param('restaurantId') id: string, @Body() body: UpdateDevelopmentSettingsDto) {
    return this.restaurants.updateDevelopmentSettings(id, body);
  }
  @Get(':slug') @Header('Cache-Control', 'no-store') find(@Param('slug') slug: string): Promise<Record<string, unknown>> { return this.restaurants.bySlug(slug); }
}
