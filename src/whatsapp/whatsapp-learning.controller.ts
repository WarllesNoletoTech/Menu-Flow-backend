import { Body, Controller, Get, Header, HttpCode, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { IsIn, IsInt, IsOptional, IsString, MaxLength, Min, MinLength } from 'class-validator';
import { Throttle } from '@nestjs/throttler';
import { JwtGuard } from '../auth/jwt.guard';
import { Roles, RolesGuard } from '../common/roles.guard';
import { Role } from '../common/roles';
import { WhatsappLearningService } from './whatsapp-learning.service';

export class LearningReviewDto {
  @IsIn(['approve','reject']) decision!: 'approve' | 'reject';
  @IsInt() @Min(0) revision!: number;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(150) question?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(400) answer?: string;
}
export class LearningPreviewDto { @IsString() @MinLength(1) @MaxLength(300) question!: string; }
export class LearningAnalyzeDto {}
type StoreRequest = { user: { restaurantId: string } };

@Controller('whatsapp/ai-learning')
@UseGuards(JwtGuard, RolesGuard)
@Roles(Role.RESTAURANT_ADMIN)
export class WhatsappLearningController {
  constructor(private readonly service: WhatsappLearningService) {}
  @Get() @Header('Cache-Control', 'no-store, private') snapshot(@Req() req: StoreRequest) { return this.service.snapshot(req.user.restaurantId); }
  @Post('analyze') @Header('Cache-Control', 'no-store, private') @HttpCode(200) @Throttle({ default: { limit: 2, ttl: 60000 } }) analyze(@Req() req: StoreRequest, @Body() _body: LearningAnalyzeDto) { return this.service.analyze(req.user.restaurantId); }
  @Patch('candidates/:id') @Header('Cache-Control', 'no-store, private') review(@Req() req: StoreRequest, @Param('id') id: string, @Body() body: LearningReviewDto) { return this.service.review(req.user.restaurantId, id, body); }
  @Post('preview') @Header('Cache-Control', 'no-store, private') @HttpCode(200) @Throttle({ default: { limit: 20, ttl: 60000 } }) preview(@Req() req: StoreRequest, @Body() body: LearningPreviewDto) { return this.service.preview(req.user.restaurantId, body.question); }
}

@Controller('whatsapp/admin/stores/:storeId/ai-learning')
@UseGuards(JwtGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN)
export class WhatsappLearningAdminController {
  constructor(private readonly service: WhatsappLearningService) {}
  @Get() @Header('Cache-Control', 'no-store, private') snapshot(@Param('storeId') store: string) { return this.service.snapshot(store); }
  @Post('analyze') @Header('Cache-Control', 'no-store, private') @HttpCode(200) @Throttle({ default: { limit: 2, ttl: 60000 } }) analyze(@Param('storeId') store: string, @Body() _body: LearningAnalyzeDto) { return this.service.analyze(store); }
  @Patch('candidates/:id') @Header('Cache-Control', 'no-store, private') review(@Param('storeId') store: string, @Param('id') id: string, @Body() body: LearningReviewDto) { return this.service.review(store, id, body); }
  @Post('preview') @Header('Cache-Control', 'no-store, private') @HttpCode(200) @Throttle({ default: { limit: 20, ttl: 60000 } }) preview(@Param('storeId') store: string, @Body() body: LearningPreviewDto) { return this.service.preview(store, body.question); }
}
