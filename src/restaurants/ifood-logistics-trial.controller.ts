import { Body, Controller, Get, Header, Headers, HttpCode, Param, Post, Req, UnauthorizedException, UseGuards, ServiceUnavailableException } from '@nestjs/common';
import { IsIn, IsInt, IsOptional, IsString, Matches, Min } from 'class-validator';
import { SkipThrottle } from '@nestjs/throttler';
import { createHmac,timingSafeEqual } from 'node:crypto';
import { CourierAccess,JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { Roles,RolesGuard } from '../common/roles.guard';
import { IfoodLogisticsTrial } from './ifood-logistics-trial';
import { logisticsActions,LogisticsAction,signatureOk,trialScope } from './ifood-logistics-trial-policy';

class LogisticsCommandDto {
  @IsIn(logisticsActions) action!:LogisticsAction;
  @IsInt() @Min(0) revision!:number;
  @IsOptional() @IsString() @Matches(/^\d{1,10}$/) code?:string;
}
type Actor={sub:string;role:string;restaurantId:string;employeePosition?:string};
@Controller('integrations/ifood/logistics')
export class IfoodLogisticsWebhookController {
  constructor(private trial:IfoodLogisticsTrial){}
  @Get('webhook') @Header('Cache-Control','no-store')
  info(){return {message:'Webhook independente do Menu Flow Logistics'};}
  @Post('webhook') @HttpCode(202) @SkipThrottle()
  async receive(@Req() req:{rawBody?:Buffer;body:unknown},@Headers('x-ifood-signature') signature?:string){
    if(!trialScope())throw new ServiceUnavailableException();
    const secret=process.env.IFOOD_LOGISTICS_CLIENT_SECRET!.trim();
    if(!signatureOk(req.rawBody,signature,secret,(s,b)=>createHmac('sha256',s).update(b).digest(),timingSafeEqual))
      throw new UnauthorizedException();
    return this.trial.accept(req.body);
  }
}
@Controller('couriers/ifood-logistics')
@UseGuards(JwtGuard,RolesGuard)
@CourierAccess()
@Roles(Role.RESTAURANT_ADMIN,Role.EMPLOYEE)
export class IfoodLogisticsTrialController {
  constructor(private trial:IfoodLogisticsTrial){}
  @Get() @Header('Cache-Control','private, no-store')
  list(@Req() r:{user:Actor}){return this.trial.list(r.user);}
  @Get('diagnostic') @Roles(Role.RESTAURANT_ADMIN) @Header('Cache-Control','private, no-store')
  diagnostic(@Req() r:{user:Actor}){return this.trial.diagnostic(r.user);}
  @Get('orders/:id') @Header('Cache-Control','private, no-store')
  details(@Req() r:{user:Actor},@Param('id') id:string){return this.trial.details(r.user,id);}
  @Post('orders/:id') @HttpCode(202)
  command(@Req() r:{user:Actor},@Param('id') id:string,@Body() body:LogisticsCommandDto){return this.trial.command(r.user,id,body);}
}
