import { Controller, Get, Header, Query, UseGuards } from '@nestjs/common';
import { IsMongoId, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { AdminAnalyticsService } from './admin-analytics.service';

class AdminAnalyticsQuery {
  @Matches(/^\d{4}-\d{2}-\d{2}$/) start!: string;
  @Matches(/^\d{4}-\d{2}-\d{2}$/) end!: string;
  @IsOptional() @IsMongoId() restaurantId?: string;
  @IsOptional() @Matches(/^[A-Z]{2}$/) state?: string;
  @IsOptional() @IsString() @MaxLength(120) city?: string;
}

@Controller('admin/analytics')
@UseGuards(JwtGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN)
export class AdminAnalyticsController {
  constructor(private readonly analytics: AdminAnalyticsService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  overview(@Query() query: AdminAnalyticsQuery) {
    return this.analytics.overview(query);
  }

  @Get('rappidex')
  @Header('Cache-Control', 'private, no-store')
  rappidex(@Query() query: AdminAnalyticsQuery) {
    return this.analytics.rappidex(query);
  }

  @Get('whatsapp')
  @Header('Cache-Control', 'private, no-store')
  whatsapp(@Query() query: AdminAnalyticsQuery) {
    return this.analytics.whatsapp(query);
  }
}
