import { BadRequestException, Body, Controller, Get, Header, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { IsInt, IsOptional, IsString, MaxLength } from 'class-validator';
import { JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { WeeklyFeeService } from './weekly-fee.service';
class NoteDto { @IsOptional() @IsString() @MaxLength(500) note?: string; }
class SettleDto extends NoteDto { @IsInt() amountCents!: number; }
type Actor = { user: { sub: string; role: Role; restaurantId?: string } };
@Controller('billing/development-fee/weeks')
@UseGuards(JwtGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN, Role.RESTAURANT_ADMIN)
export class WeeklyFeeController {
  constructor(private readonly service: WeeklyFeeService) {}
  private scope(r: Actor, rid?: string) { if (r.user.role === Role.SUPER_ADMIN) return rid; if (!r.user.restaurantId) throw new BadRequestException('Loja não identificada.'); return r.user.restaurantId; }
  @Get() @Header('Cache-Control', 'no-store, private') list(@Req() r: Actor, @Query('page') page = '1', @Query('week') week?: string, @Query('restaurantId') rid?: string, @Query('status') status?: string) { return this.service.list(this.scope(r, rid), Number(page), week, status); }
  @Post('close') @Roles(Role.SUPER_ADMIN) close() { return this.service.closeWeeks(1, 20); }
  @Get(':id') @Header('Cache-Control', 'no-store, private') detail(@Req() r: Actor, @Param('id') id: string) { return this.service.detail(id, this.scope(r)); }
  @Get(':id/pdf') @Header('Cache-Control', 'no-store, private') async pdf(@Req() r: Actor, @Param('id') id: string, @Res() res: any) { const pdf = await this.service.pdf(id, this.scope(r)); res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="taxa-desenvolvimento.pdf"' }); res.send(pdf); }
  @Patch('orders/:id/receipt') receipt(@Req() r: Actor, @Param('id') id: string, @Body() b: NoteDto) { return this.service.record(id, r.user.sub, this.scope(r), false, b.note || ''); }
  @Patch('orders/:id/refund') @Roles(Role.SUPER_ADMIN) refund(@Req() r: Actor, @Param('id') id: string, @Body() b: NoteDto) { return this.service.record(id, r.user.sub, undefined, true, b.note || ''); }
  @Patch(':id/settle') @Roles(Role.SUPER_ADMIN) settle(@Req() r: Actor, @Param('id') id: string, @Body() b: SettleDto) { return this.service.settle(id, r.user.sub, b.note || '', b.amountCents); }
}
