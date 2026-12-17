import {
  Body,
  Controller,
  ForbiddenException,
  StreamableFile,
  Get,
  Header,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsMongoId,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';
import { CourierAccess, JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { Actor } from './records';
import { Mode, modes } from './policy';
import { CourierService } from './courier.service';
export class ConfigDto {
  @IsInt() @Min(0) revision!: number;
  @IsIn(modes) mode!: Mode;
  @IsBoolean() autoRelease!: boolean;
  @IsBoolean() requireCode!: boolean;
  @IsInt() @Min(1) @Max(1440) delayMinutes!: number;
}
export class SelectModeDto {
  @IsInt() @Min(0) revision!:number;
  @IsIn(modes) mode!:Mode;
}
export class CommandDto {
  @IsIn(['RELEASE', 'ASSIGN', 'ACCEPT', 'PICKED', 'OUT', 'ARRIVED', 'DONE', 'ISSUE', 'RESOLVE_ISSUE', 'REASSIGN', 'LOGISTICS_ASSIGN', 'GOING_ORIGIN', 'AT_ORIGIN']) action!: string;
  @IsInt() @Min(1) version!: number;
  @IsOptional() @IsMongoId() driver?: string;
  @IsOptional() @IsBoolean() handoverConfirmed?: boolean;
  @IsOptional() @IsInt() @Min(0) expectedPrice?: number;
  @IsOptional() @IsInt() @Min(0) expectedDaily?: number;
  @IsOptional() @IsString() @MaxLength(10) code?: string;
  @IsOptional() @IsString() @MaxLength(300) message?: string;
  @IsOptional() @IsInt() @Min(0) @Max(10000000) manual?: number;
}
export class FilterDto {
  @IsOptional() @IsIn(['active','history','earnings','alerts','profile']) view?:string;
  @IsOptional() @IsIn(['DONE', 'CANCELLED']) stage?: 'DONE' | 'CANCELLED';
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) start?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) end?: string;
  @IsOptional() @IsMongoId() driver?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100000) page?: number;
}
class AccessDto {
  @IsIn(['plan', 'store']) kind!: string;
  @ValidateIf((_, value) => value !== null) @IsBoolean() enabled!: boolean | null;
}
class AvailableDto {
  @IsBoolean() available!: boolean;
}
type Request = { user: Actor };
@Controller('couriers')
@UseGuards(JwtGuard, RolesGuard)
@Roles(Role.RESTAURANT_ADMIN)
export class CourierController {
  constructor(private service: CourierService) {}
  @Get()
  @CourierAccess()
  @Roles(Role.EMPLOYEE, Role.RESTAURANT_ADMIN)
  @Header('Cache-Control', 'private, no-store')
  view(@Req() r: Request, @Query() q: FilterDto) {
    return this.service.view(r.user, q);
  }
  @Get('order-board')
  @Roles(Role.RESTAURANT_ADMIN, Role.EMPLOYEE)
  @Header('Cache-Control', 'private, no-store')
  orderBoard(@Req() r: Request) {
    return this.service.orderBoard(r.user);
  }
  @Get('jobs/:id/replacements')
  @Header('Cache-Control', 'private, no-store')
  replacements(@Req() r: Request, @Param('id') key: string) {
    return this.service.replacements(r.user, key);
  }
  @Get('config')
  @Header('Cache-Control', 'private, no-store')
  configuration(@Req() r: Request) {
    return this.service.configuration(r.user);
  }
  @Patch('availability')
  @CourierAccess()
  @Roles(Role.EMPLOYEE)
  availability(@Req() r: Request, @Body() body: AvailableDto) {
    return this.service.available(r.user, body.available);
  }
  @Post('jobs/:id')
  @CourierAccess()
  @Roles(Role.EMPLOYEE, Role.RESTAURANT_ADMIN)
  change(@Req() r: Request, @Param('id') key: string, @Body() body: CommandDto) {
    return this.service.command(r.user, key, body);
  }
  @Get('jobs/:id/history') history(@Req() r: Request, @Param('id') key: string) {
    return this.service.history(r.user, key);
  }
  @Post('jobs/:id/dispatch') retry(@Req() r: Request, @Param('id') key: string) {
    return this.service.retry(r.user, key);
  }
  // Keep the old route explicit so old browser bundles cannot mutate settings.
  @Patch('config')
  config() {
    throw new ForbiddenException('As configurações logísticas são gerenciadas pela administração do Menu Flow.');
  }
  @Post('payments/:id') pay(@Req() r: Request, @Param('id') key: string) {
    return this.service.pay(r.user, key);
  }
  @Get('report')
  @CourierAccess()
  @Roles(Role.EMPLOYEE, Role.RESTAURANT_ADMIN)
  @Header('Cache-Control', 'private, no-store')
  async report(@Req() r: Request, @Query() q: FilterDto) {
    return new StreamableFile(await this.service.report(r.user, q), {
      type: 'application/pdf',
      disposition: 'attachment; filename="entregas.pdf"',
    });
  }
  @Get('admin/:id/config') @Roles(Role.SUPER_ADMIN) @Header('Cache-Control','private, no-store')
  adminConfiguration(@Req() r: Request, @Param('id') key: string) {
    return this.service.adminConfiguration(r.user,key);
  }
  @Patch('admin/:id/mode') @Roles(Role.SUPER_ADMIN)
  adminMode(@Req() r:Request,@Param('id') key:string,@Body() body:SelectModeDto){
    return this.service.selectMode(r.user,key,body.mode,body.revision);
  }
  @Patch('admin/:id/config') @Roles(Role.SUPER_ADMIN)
  adminConfigure(@Req() r: Request, @Param('id') key: string, @Body() data: ConfigDto) {
    return this.service.configure(r.user,key,data);
  }
  @Get('admin') @Roles(Role.SUPER_ADMIN) @Header('Cache-Control','private, no-store') admin() {
    return this.service.overview();
  }
  @Patch('admin/:id') @Roles(Role.SUPER_ADMIN) enable(
    @Req() r: Request,
    @Param('id') key: string,
    @Body() data: AccessDto,
  ) {
    return this.service.enable(r.user, data.kind, key, data.enabled);
  }
}
