import { Body, Controller, Delete, Get, Header, Headers, HttpCode, Param, Patch, Post, Query, Req, UnauthorizedException, UseGuards, UseInterceptors, UploadedFile } from '@nestjs/common';
import { IsBoolean, IsInt, Min, Max, IsIn, IsObject, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { WhatsappService } from './whatsapp.service';
import { FileInterceptor } from '@nestjs/platform-express';
import { GreetingUpload, MAX_GREETING_FILE_BYTES, MAX_GREETING_MENU_FILES } from './whatsapp-greeting-menu';
import { validSignature } from './whatsapp.logic';
class SettingsDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsString() @MaxLength(700) greeting?: string;
  @IsOptional() @IsIn(['none','image','document']) greetingMenuType?: 'none'|'image'|'document';
  @IsOptional() @IsString() @MaxLength(2000) greetingMenuUrl?: string;
  @IsOptional() @IsString() @MaxLength(700) deliveryText?: string;
  @IsOptional() @IsString() @MaxLength(700) handoffText?: string;
}
class GreetingMenuLimitDto { @IsInt() @Min(0) @Max(MAX_GREETING_MENU_FILES) limit!:number; }
class ConnectionDto {
  @IsString() @Matches(/^\d{5,30}$/) phoneNumberId!: string;
  @IsString() @MinLength(20) @MaxLength(4096) accessToken!: string;
}
class ReplyDto {
  @IsString() @MinLength(1) @MaxLength(4000) text!: string;
  @IsUUID('4') requestId!: string;
}
class AiPreviewDto { @IsString() @MaxLength(300) text!:string; @IsObject() config!:Record<string,unknown>; @IsOptional() @IsObject() simulation?:Record<string,unknown>; }
class AiConfigDto { @IsObject() config!: Record<string, unknown>; }
class ModeDto { @IsBoolean() human!: boolean; }
type ActorRequest = { user: { restaurantId: string; sub: string } };
@Controller('whatsapp')
@UseGuards(JwtGuard, RolesGuard)
@Roles(Role.RESTAURANT_ADMIN)
export class WhatsappController {
  constructor(private readonly service: WhatsappService) {}
  @Post('ai-preview') @HttpCode(200) @Throttle({default:{limit:20,ttl:60000}}) aiPreview(@Req() r:ActorRequest,@Body() dto:AiPreviewDto){return this.service.aiPreview(r.user.restaurantId,dto.text,dto.config,dto.simulation);}
  @Get('ai-sales-stats') @Header('Cache-Control','no-store, private') salesStats(@Req() r:ActorRequest){return this.service.salesStats(r.user.restaurantId);}
  @Get('admin/stores/:id/ai-sales-stats') @Roles(Role.SUPER_ADMIN) @Header('Cache-Control','no-store, private') adminSalesStats(@Param('id') id:string){return this.service.salesStats(id);}
  @Get('admin/stores/:id/ai-budget') @Roles(Role.SUPER_ADMIN) @Header('Cache-Control','no-store, private') aiBudget(@Param('id') id:string){return this.service.aiBudget(id);}
  @Patch('admin/stores/:id/ai-budget') @Roles(Role.SUPER_ADMIN) aiBudgetUpdate(@Param('id') id:string,@Body() dto:AiConfigDto){return this.service.aiBudgetUpdate(id,dto.config);}
  @Get('ai-recovery') @Header('Cache-Control','no-store, private') recovery(@Req() r:ActorRequest){return this.service.recoveryCandidates(r.user.restaurantId);}
  @Get('ai-products') aiProducts(@Req() r:ActorRequest){return this.service.aiProducts(r.user.restaurantId);}
  @Get('ai-preferences') @Header('Cache-Control','no-store, private') aiPreferences(@Req() r:ActorRequest){return this.service.aiPreferences(r.user.restaurantId);}
  @Patch('ai-preferences') aiPreferencesUpdate(@Req() r:ActorRequest,@Body() dto:AiConfigDto){return this.service.aiPreferencesUpdate(r.user.restaurantId,dto.config);}
  @Get('admin/stores/:id/ai-features') @Roles(Role.SUPER_ADMIN) @Header('Cache-Control','no-store, private') aiFeatures(@Param('id') id:string){return this.service.aiPreferences(id);}
  @Patch('admin/stores/:id/ai-features') @Roles(Role.SUPER_ADMIN) aiFeaturesUpdate(@Param('id') id:string,@Body() dto:AiConfigDto){return this.service.aiFeaturesUpdate(id,dto.config);}
  @Get('settings') @Header('Cache-Control', 'no-store, private') settings(@Req() r: ActorRequest) { return this.service.getSettings(r.user.restaurantId); }
  @Patch('settings') update(@Req() r: ActorRequest, @Body() dto: SettingsDto) { return this.service.updateSettings(r.user.restaurantId, dto); }
  @Post('greeting-menu/files') @UseInterceptors(FileInterceptor('file',{limits:{fileSize:MAX_GREETING_FILE_BYTES,files:1,fields:0,parts:2}})) @Throttle({default:{limit:20,ttl:60000}}) uploadGreeting(@Req() r:ActorRequest,@UploadedFile() file:GreetingUpload){return this.service.uploadGreetingFile(r.user.restaurantId,file);}
  @Delete('greeting-menu/files/:fileId') removeGreeting(@Req() r:ActorRequest,@Param('fileId') fileId:string){return this.service.removeGreetingFile(r.user.restaurantId,fileId);}
  @Patch('admin/stores/:id/greeting-menu-limit') @Roles(Role.SUPER_ADMIN) greetingLimit(@Param('id') id:string,@Body() dto:GreetingMenuLimitDto){return this.service.setGreetingLimit(id,dto.limit);}
  @Get('conversations') @Header('Cache-Control', 'no-store, private') inbox(@Req() r: ActorRequest) { return this.service.inbox(r.user.restaurantId); }
  @Get('handoffs/pending') @Header('Cache-Control', 'no-store, private') pendingHandoffs(@Req() r: ActorRequest) { return this.service.pendingHandoffs(r.user.restaurantId); }
  @Get('conversations/:id') @Header('Cache-Control', 'no-store, private') history(@Req() r: ActorRequest, @Param('id') id: string, @Query('since') since?: string) { return this.service.history(r.user.restaurantId, id, r.user.sub, since); }
  @Patch('conversations/:id') mode(@Req() r: ActorRequest, @Param('id') id: string, @Body() dto: ModeDto) { return this.service.mode(r.user.restaurantId, id, dto.human, r.user.sub); }
  @Post('conversations/:id/messages') reply(@Req() r: ActorRequest, @Param('id') id: string, @Body() dto: ReplyDto) { return this.service.reply(r.user.restaurantId, id, dto.text, dto.requestId, r.user.sub); }
  @Post('admin/ai-diagnose') @HttpCode(200) @Roles(Role.SUPER_ADMIN) @Throttle({ default: { limit: 3, ttl: 60_000 } }) @Header('Cache-Control', 'no-store, private') aiDiagnose() { return this.service.aiDiagnose(); }
  @Post('admin/ai-audio-diagnose') @HttpCode(200) @Roles(Role.SUPER_ADMIN) @Throttle({ default: { limit: 3, ttl: 60_000 } }) @Header('Cache-Control', 'no-store, private') aiAudioDiagnose() { return this.service.aiAudioDiagnose(); }
  @Get('admin/ai-usage') @Roles(Role.SUPER_ADMIN) aiUsage() { return this.service.aiStats(); }
  @Get('admin/stores') @Header('Cache-Control', 'no-store, private') @Roles(Role.SUPER_ADMIN) stores() { return this.service.adminStores(); }
  @Post('admin/stores/:id/connection') @Roles(Role.SUPER_ADMIN) connect(@Param('id') id: string, @Body() dto: ConnectionDto) { return this.service.connect(id, dto); }
  @Delete('admin/stores/:id/connection') @Roles(Role.SUPER_ADMIN) disconnect(@Param('id') id: string) { return this.service.disconnect(id); }
}
@Controller('whatsapp/webhook')
@SkipThrottle()
export class WhatsappWebhookController {
  constructor(private readonly service: WhatsappService) {}
  @Get() @Header('Content-Type', 'text/plain') verify(@Query('hub.mode') mode: string, @Query('hub.verify_token') token: string, @Query('hub.challenge') challenge: string) {
    if (mode !== 'subscribe' || !process.env.WHATSAPP_VERIFY_TOKEN || token !== process.env.WHATSAPP_VERIFY_TOKEN || typeof challenge !== 'string') throw new UnauthorizedException();
    return challenge;
  }
  @Post() @HttpCode(200) async receive(@Req() req: { rawBody?: Buffer }, @Headers('x-hub-signature-256') signature: string, @Body() payload: Record<string, unknown>) {
    if (!validSignature(req.rawBody, signature, process.env.WHATSAPP_APP_SECRET || '')) throw new UnauthorizedException();
    await this.service.receive(payload); return { received: true };
  }
}
