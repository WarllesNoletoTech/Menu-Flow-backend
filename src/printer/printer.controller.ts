import { Body, Controller, Get, Headers, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { IsArray, IsBoolean, IsInt, Min, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { PrinterActor, PrinterService } from './printer.service';

class PrinterSettingsDto {
  @IsOptional() @IsBoolean() printerEnabled?: boolean;
  @IsOptional() @IsBoolean() printerAutoKitchen?: boolean;
  @IsOptional() @IsBoolean() printerAutoBar?: boolean;
  @IsOptional() @IsBoolean() printerAutoWeb?: boolean;
  @IsOptional() @IsBoolean() printerAutoWhatsApp?: boolean;
  @IsOptional() @IsBoolean() printerAutoBill?: boolean;
  @IsOptional() @IsBoolean() printerAutoCashOpen?: boolean;
  @IsOptional() @IsBoolean() printerAutoCashSupply?: boolean;
  @IsOptional() @IsBoolean() printerAutoCashWithdrawal?: boolean;
  @IsOptional() @IsBoolean() printerAutoCashClose?: boolean;
  @IsOptional() @IsIn([58, 80]) printerPaperWidth?: 58 | 80;
}
class ClaimDto {
  @IsString() @MaxLength(160) deviceId!: string;
  @IsOptional() @IsString() @MaxLength(160) deviceName?: string;
  @IsOptional() @IsArray() @IsIn(['KITCHEN', 'CASHIER', 'BAR'], { each: true }) roles?: Array<'KITCHEN' | 'CASHIER' | 'BAR'>;
}
class StartDto {
  @IsString() @MaxLength(160) deviceId!: string;
  @IsInt() @Min(1) attempt!: number;
}
class AckDto {
  @IsOptional() @IsInt() @Min(1) attempt?: number;
  @IsString() @MaxLength(160) deviceId!: string;
  @IsBoolean() success!: boolean;
  @IsOptional() @IsString() @MaxLength(1000) error?: string;
}
type RequestWithActor = { user: PrinterActor };

@Controller('printer')
@UseGuards(JwtGuard, RolesGuard)
@Roles(Role.RESTAURANT_ADMIN, Role.EMPLOYEE)
export class PrinterController {
  constructor(private readonly printer: PrinterService) {}
  @Get('settings') settings(@Req() req: RequestWithActor) { return this.printer.getSettings(req.user); }
  @Patch('settings') update(@Req() req: RequestWithActor, @Body() body: PrinterSettingsDto) { return this.printer.updateSettings(req.user, body); }
  @Post('token') token(@Req() req: RequestWithActor) { return this.printer.rotateToken(req.user); }
  @Post('jobs/order/:orderId') order(@Req() req: RequestWithActor, @Param('orderId') orderId: string) { return this.printer.queueOrderForActor(req.user, orderId); }
  @Post('jobs/order/:orderId/:sector') orderSector(@Req() req: RequestWithActor, @Param('orderId') orderId: string, @Param('sector') sector: string) { return this.printer.queueOrderSectorForActor(req.user, orderId, sector); }
  @Post('jobs/receipt/:orderId') @Roles(Role.RESTAURANT_ADMIN)
  receipt(@Req() req: RequestWithActor, @Param('orderId') orderId: string) { return this.printer.queueDigitalReceiptForActor(req.user, orderId); }
  @Post('jobs/bill/:sessionId') bill(@Req() req: RequestWithActor, @Param('sessionId') sessionId: string) { return this.printer.queueBillForActor(req.user, sessionId); }
  @Post('jobs/:jobId/reprint') @Roles(Role.RESTAURANT_ADMIN)
  reprint(@Req() req: RequestWithActor, @Param('jobId') jobId: string) { return this.printer.reprintFailed(req.user, jobId); }
  @Get('jobs/recent') recent(@Req() req: RequestWithActor) { return this.printer.recent(req.user); }
}

@Controller('printer/agent')
export class PrinterAgentController {
  constructor(private readonly printer: PrinterService) {}
  @Post('claim') claim(@Headers('x-menuflow-printer-token') token: string | undefined, @Body() body: ClaimDto) { return this.printer.claim(token, body); }
  @Post('jobs/:jobId/start') start(@Headers('x-menuflow-printer-token') token: string | undefined, @Param('jobId') jobId: string, @Body() body: StartDto) { return this.printer.startPrint(token, jobId, body); }
  @Patch('jobs/:jobId') acknowledge(@Headers('x-menuflow-printer-token') token: string | undefined, @Param('jobId') jobId: string, @Body() body: AckDto) { return this.printer.acknowledge(token, jobId, body); }
}
