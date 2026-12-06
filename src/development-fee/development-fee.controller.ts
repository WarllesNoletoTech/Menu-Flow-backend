import { Body, Controller, Get, Header, Patch, Query, Req, UseGuards } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { DevelopmentFeeService } from './development-fee.service';

class DevelopmentFeeHistoryQuery {
  @Transform(({ value }) => typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  before?: number;
}

class UpdateDevelopmentFeeDto {
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  amountCents!: number;
}

@Controller('billing/settings/development-fee')
@UseGuards(JwtGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN)
export class DevelopmentFeeController {
  constructor(private readonly developmentFee: DevelopmentFeeService) {}

  @Get()
  @Header('Cache-Control', 'no-store, private')
  getSettings(@Query() query: DevelopmentFeeHistoryQuery) {
    return this.developmentFee.getSettings(query.before);
  }

  @Patch()
  @Header('Cache-Control', 'no-store, private')
  updateSettings(@Body() body: UpdateDevelopmentFeeDto, @Req() request: { user: { sub: string } }) {
    return this.developmentFee.updateAmount(body.amountCents, request.user.sub);
  }
}
