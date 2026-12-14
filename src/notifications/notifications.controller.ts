import { Body, Controller, Delete, Get, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { IsBoolean, IsNumber, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { CourierAccess, JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { NotificationsService } from './notifications.service';

class PreferencesDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsBoolean() newOrder?: boolean;
  @IsOptional() @IsBoolean() orderCancelled?: boolean;
  @IsOptional() @IsBoolean() orderStatus?: boolean;
}
class PushSubscriptionDto {
  @IsString() endpoint!: string;
  @IsOptional() @IsNumber() expirationTime?: number | null;
  @IsObject() keys!: { p256dh: string; auth: string };
  @IsOptional() @IsString() @MaxLength(128) deviceId?: string;
}
class RemoveSubscriptionDto { @IsString() endpoint!: string; }

class OneSignalSubscriptionDto {
  @IsString() @MaxLength(128) subscriptionId!: string;
  @IsOptional() @IsString() @MaxLength(128) deviceId?: string;
}

@Controller('notifications')
@UseGuards(JwtGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN, Role.RESTAURANT_ADMIN)
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}
  @CourierAccess() @Roles(Role.RESTAURANT_ADMIN,Role.SUPER_ADMIN,Role.EMPLOYEE) @Get('preferences') preferences(@Req() req:{user:{sub:string}}){return this.notifications.getPreferences(req.user.sub)}
  @CourierAccess() @Roles(Role.RESTAURANT_ADMIN,Role.SUPER_ADMIN,Role.EMPLOYEE) @Patch('preferences') update(@Req() req:{user:{sub:string}},@Body() body:PreferencesDto){return this.notifications.updatePreferences(req.user.sub,body)}
  @Post('subscriptions') subscribe(@Req() req:{user:{sub:string};headers:{'user-agent'?:string}},@Body() body:PushSubscriptionDto){return this.notifications.saveSubscription(req.user.sub,body,req.headers['user-agent'])}
  @Delete('subscriptions') unsubscribe(@Req() req:{user:{sub:string}},@Body() body:RemoveSubscriptionDto){return this.notifications.removeSubscription(req.user.sub,body.endpoint)}
  @CourierAccess() @Roles(Role.RESTAURANT_ADMIN,Role.SUPER_ADMIN,Role.EMPLOYEE) @Post('onesignal/subscriptions') oneSignalSubscribe(@Req() req:{user:{sub:string};headers:{'user-agent'?:string}},@Body() body:OneSignalSubscriptionDto){return this.notifications.saveOneSignalSubscription(req.user.sub,body.subscriptionId,body.deviceId,req.headers['user-agent'])}
  @CourierAccess() @Roles(Role.RESTAURANT_ADMIN,Role.SUPER_ADMIN,Role.EMPLOYEE) @Delete('onesignal/subscriptions') oneSignalUnsubscribe(@Req() req:{user:{sub:string}},@Body() body:OneSignalSubscriptionDto){return this.notifications.removeOneSignalSubscription(req.user.sub,body.subscriptionId)}
  @CourierAccess() @Roles(Role.RESTAURANT_ADMIN,Role.SUPER_ADMIN,Role.EMPLOYEE) @Post('test') test(@Req() req:{user:{sub:string}}){return this.notifications.sendTest(req.user.sub)}
}
