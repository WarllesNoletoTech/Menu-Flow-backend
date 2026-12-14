import {Body,Controller,Get,Header,Param,Post,Query,Req,StreamableFile,UseGuards} from '@nestjs/common';
import {IsIn,IsInt,IsMongoId,IsOptional,IsString,Matches,Max,Min} from 'class-validator';
import {Type} from 'class-transformer';
import {JwtGuard} from '../auth/jwt.guard';
import {Role} from '../common/roles';
import {Roles,RolesGuard} from '../common/roles.guard';
import type {Actor} from './records';
import {CourierFinanceService} from './finance.service';
class PeriodDto {
  @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/) start!:string;
  @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/) end!:string;
  @IsOptional() @IsMongoId() driver?:string;
}
class DriverPeriodDto {
  @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/) start!:string;
  @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/) end!:string;
  @IsMongoId() driver!:string;
}
class DetailDto extends DriverPeriodDto {
  @IsOptional() @Type(()=>Number) @IsInt() @Min(1) @Max(100000) page?:number;
  @IsOptional() @Type(()=>Number) @IsInt() @Min(1) @Max(100000) batchPage?:number;
  @IsOptional() @IsIn(['ALL','PAID','PENDING']) status?:'ALL'|'PAID'|'PENDING';
}
class SettlementDto extends DriverPeriodDto {
  @IsString() @Matches(/^[a-f0-9]{64}$/) fingerprint!:string;
  @IsInt() @Min(1) @Max(2000) count!:number;
  @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER) amount!:number;
}
@Controller('couriers/finance')
@UseGuards(JwtGuard,RolesGuard)
@Roles(Role.RESTAURANT_ADMIN)
export class CourierFinanceController{
  constructor(private finance:CourierFinanceService){}
  @Get('summary') @Header('Cache-Control','private, no-store')
  summary(@Req() req:{user:Actor},@Query() q:PeriodDto){return this.finance.summary(req.user,q);}
  @Get('detail') @Header('Cache-Control','private, no-store')
  detail(@Req() req:{user:Actor},@Query() q:DetailDto){return this.finance.detail(req.user,q);}
  @Get('preview') @Header('Cache-Control','private, no-store')
  preview(@Req() req:{user:Actor},@Query() q:DriverPeriodDto){return this.finance.preview(req.user,q);}
  @Post('settle')
  settle(@Req() req:{user:Actor},@Body() q:SettlementDto){return this.finance.settle(req.user,q);}
  @Get('report') @Header('Cache-Control','private, no-store')
  async report(@Req() req:{user:Actor},@Query() q:PeriodDto){
    return new StreamableFile(await this.finance.report(req.user,q),{
      type:'application/pdf',disposition:'attachment; filename="repasses.pdf"'});
  }
  @Get('batches/:id/report') @Header('Cache-Control','private, no-store')
  async receipt(@Req() req:{user:Actor},@Param('id') id:string){
    return new StreamableFile(await this.finance.receipt(req.user,id),{
      type:'application/pdf',disposition:'attachment; filename="repasse-'+id+'.pdf"'});
  }
}
