import { ifoodSigningKey, sharedIfoodApplication } from './ifood-application-mode';
import { IfoodLogisticsClient } from './ifood-logistics-client';
import { IfoodLogisticsEvidence } from './ifood-logistics-evidence';
import { runLogisticsEvidenceLab } from './ifood-logistics-evidence-lab';
import { IfoodWebhook } from './ifood-webhook';
import { eventMode } from './ifood-orders';
import { consumeEnvelope } from './ifood-envelope';
import { Body, Controller, ConflictException, Get, Header, Patch, Headers, HttpCode, Param, Post, Req, UnauthorizedException, UseGuards, ServiceUnavailableException } from '@nestjs/common';
import { IsBoolean, IsIn, IsInt, IsMongoId, IsOptional, IsString, Matches, MaxLength, Min } from 'class-validator';
import { SkipThrottle } from '@nestjs/throttler';
import { createHmac,timingSafeEqual } from 'node:crypto';
import { CourierAccess,JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { IFOOD_UUID } from '../common/schemas';
import { Roles,RolesGuard } from '../common/roles.guard';
import { IfoodLogisticsTrial } from './ifood-logistics-trial';
import { IfoodLogisticsSessions } from './ifood-logistics-sessions';
import { IfoodLogisticsOperational } from './ifood-logistics-operational';
import type { LogisticsMode } from './ifood-logistics-operational-policy';
import { logisticsActions,LogisticsAction,signatureOk,logisticsConfigured } from './ifood-logistics-trial-policy';

class LogisticsCommandDto {
  @IsIn(logisticsActions) action!:LogisticsAction;
  @IsInt() @Min(0) revision!:number;
  @IsOptional() @IsString() @Matches(/^\d{1,10}$/) code?:string;
}
type Actor={sub:string;role:string;restaurantId:string;employeePosition?:string};
@Controller('integrations/ifood/logistics')
export class IfoodLogisticsWebhookController {
  constructor(private trial:IfoodLogisticsTrial,private sessions:IfoodLogisticsSessions,private operational:IfoodLogisticsOperational,private sharedWebhook:IfoodWebhook,private evidenceClient:IfoodLogisticsClient){}
  @Get('webhook') @Header('Cache-Control','no-store')
  info(){return {message:'Webhook independente do Menu Flow Logistics'};}
  @Post('webhook') @HttpCode(200) @SkipThrottle()
  async receive(@Req() req:{rawBody?:Buffer;body:unknown},@Headers('x-ifood-signature') signature?:string){
    const started=Date.now();
    if(!logisticsConfigured())throw new ServiceUnavailableException();
    const secret=ifoodSigningKey('LOGISTICS');
    if(!signatureOk(req.rawBody,signature,secret,(s,b)=>createHmac('sha256',s).update(b).digest(),timingSafeEqual))
      throw new UnauthorizedException();
    if(sharedIfoodApplication()){
      if(eventMode()!=='webhook')throw new ServiceUnavailableException();
      const result=await consumeEnvelope(req.body,event=>this.sharedWebhook.acceptShared(event));
      this.evidenceClient.recordWebhook('/integrations/ifood/logistics/webhook',started);
      return result;
    }
    const legacy=await this.sessions.active();
    const accept=async(body:unknown)=>{
      if(legacy&&body&&typeof body==='object'&&
        String((body as Record<string,unknown>).merchantId||'').toLowerCase()===legacy.merchantId)return this.trial.accept(body);
      const result=await this.operational.accept(body);
      if(result&&'merchantIds' in result)return result;
    };
    const result=await consumeEnvelope(req.body,accept);
    this.evidenceClient.recordWebhook('/integrations/ifood/logistics/webhook',started);
    return result;
  }
}
@Controller('couriers/ifood-logistics')
@UseGuards(JwtGuard,RolesGuard)
@CourierAccess()
@Roles(Role.RESTAURANT_ADMIN,Role.EMPLOYEE)
export class IfoodLogisticsTrialController {
  constructor(private trial:IfoodLogisticsTrial,private operational:IfoodLogisticsOperational){}
  @Get('operational') @Roles(Role.RESTAURANT_ADMIN) @Header('Cache-Control','private, no-store')
  operationalStatus(@Req() r:{user:Actor}){return this.operational.storeStatus(r.user.restaurantId);}
  @Get() @Header('Cache-Control','private, no-store')
  list(@Req() r:{user:Actor}){return this.trial.list(r.user);}
  @Get('diagnostic') @Roles(Role.RESTAURANT_ADMIN) @Header('Cache-Control','private, no-store')
  diagnostic(@Req() r:{user:Actor}){return this.trial.diagnostic(r.user);}
  @Get('orders/:id') @Header('Cache-Control','private, no-store')
  details(@Req() r:{user:Actor},@Param('id') id:string){return this.trial.details(r.user,id);}
  @Post('orders/:id') @HttpCode(202)
  command(@Req() r:{user:Actor},@Param('id') id:string,@Body() body:LogisticsCommandDto){return this.trial.command(r.user,id,body);}
}

class LogisticsSessionDto {
  @IsMongoId() restaurantId!:string;
  @IsMongoId() driverId!:string;
  @IsBoolean() exclusiveTest!:boolean;
}
class OperationalConfigDto {
  @IsIn(['OFF','TEST','LIVE']) mode!:LogisticsMode;
  @IsOptional() @IsBoolean() productionApproved?:boolean;
  @IsOptional() @IsString() @Matches(IFOOD_UUID) merchantId?:string;
  @IsOptional() @IsString() @MaxLength(120) storeName?:string;
}
@Controller('admin/ifood-logistics')
@UseGuards(JwtGuard,RolesGuard)
@Roles(Role.SUPER_ADMIN)
export class IfoodLogisticsSessionController {
  constructor(private sessions:IfoodLogisticsSessions,private operational:IfoodLogisticsOperational,private evidence:IfoodLogisticsEvidence){}
  @Get('evidence') @Header('Cache-Control','private, no-store')
  async technicalEvidence(){
    return {...await this.evidence.list(),clientId:process.env.IFOOD_LOGISTICS_CLIENT_ID?.trim(),consultedAt:new Date()};
  }
  @Post('evidence/lab') @HttpCode(200) @Header('Cache-Control','private, no-store')
  technicalLab(){return runLogisticsEvidenceLab();}
  @Get() @Header('Cache-Control','private, no-store')
  config(){return this.sessions.config();}
  @Get('operational') @Header('Cache-Control','private, no-store')
  operationalConfig(){return this.operational.config();}
  @Patch('operational/:id')
  configure(@Param('id') id:string,@Body() body:OperationalConfigDto){return this.operational.configure(id,body.mode,body.productionApproved===true,body.merchantId,body.storeName);}
  @Get('operational/:id/diagnostic') @Header('Cache-Control','private, no-store')
  diagnostic(@Param('id') id:string){return this.operational.diagnostic(id);}
  @Get('drivers/:restaurantId') @Header('Cache-Control','private, no-store')
  drivers(@Param('restaurantId') id:string){return this.sessions.drivers(id);}
  @Post('session')
  start(@Req() _r:{user:{sub:string}},@Body() _body:LogisticsSessionDto){throw new ConflictException('Ative Logistics na configuração da loja. Não é necessário iniciar uma sessão.');}
  @Post('session/:id/end')
  end(@Req() r:{user:{sub:string}},@Param('id') id:string){return this.sessions.end(r.user.sub,id);}
}
