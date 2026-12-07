import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Req, Res, UploadedFiles, UseGuards, UseInterceptors } from '@nestjs/common';
import { IsBoolean, IsInt, IsOptional, IsString, MaxLength, Min, MinLength, Validate, ValidateIf } from 'class-validator';
import { ValidatorConstraint, ValidatorConstraintInterface, validateSync } from 'class-validator';
import { JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { HomeBannersService } from './home-banners.service';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { plainToInstance } from 'class-transformer';
import { BannerImageFile, encodeBannerImage, MAX_BANNER_IMAGE_BYTES } from './home-banner-image';

export function isSafeHttpsUrl(value: string) { try { const url = new URL(value.trim()); return url.protocol === 'https:'; } catch { return false; } }
export function isSafeTargetUrl(value: string) { const target = value.trim(); return target.startsWith('/') ? !target.startsWith('//') && !/[\\\r\n]/.test(target) : isSafeHttpsUrl(target); }
@ValidatorConstraint({ name: 'safeImageUrl' }) class SafeImageUrl implements ValidatorConstraintInterface { validate(value: unknown) { return typeof value === 'string' && isSafeHttpsUrl(value); } defaultMessage() { return 'Informe uma URL segura iniciada por https://.'; } }
@ValidatorConstraint({ name: 'safeTargetUrl' }) class SafeTargetUrl implements ValidatorConstraintInterface { validate(value: unknown) { return typeof value === 'string' && isSafeTargetUrl(value); } defaultMessage() { return 'Informe um caminho interno ou uma URL segura iniciada por https://.'; } }

export class CreateHomeBannerDto {
  @IsString() @MinLength(1) @MaxLength(120) name!: string;
  @IsOptional() @IsString() @MaxLength(160) title?: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
  @IsString() @Validate(SafeImageUrl) desktopImageUrl!: string;
  @IsString() @Validate(SafeImageUrl) mobileImageUrl!: string;
  @IsOptional() @ValidateIf((_, value) => value !== '') @IsString() @MaxLength(2048) @Validate(SafeTargetUrl) targetUrl?: string;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsInt() @Min(0) sortOrder?: number;
}
export class UpdateHomeBannerDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(120) name?: string;
  @IsOptional() @IsString() @MaxLength(160) title?: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
  @IsOptional() @IsString() @Validate(SafeImageUrl) desktopImageUrl?: string;
  @IsOptional() @IsString() @Validate(SafeImageUrl) mobileImageUrl?: string;
  @IsOptional() @ValidateIf((_, value) => value !== '') @IsString() @MaxLength(2048) @Validate(SafeTargetUrl) targetUrl?: string;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsInt() @Min(0) sortOrder?: number;
}
type BannerFiles = { desktop?: BannerImageFile[]; mobile?: BannerImageFile[] };
const imageUpload = () => FileFieldsInterceptor([{ name: 'desktop', maxCount: 1 }, { name: 'mobile', maxCount: 1 }], { limits: { fileSize: MAX_BANNER_IMAGE_BYTES, files: 2, fields: 1, fieldSize: 16384, parts: 3 } });
function uploadBody<T extends CreateHomeBannerDto | UpdateHomeBannerDto>(raw: string, files: BannerFiles, dto: new () => T, creating: boolean): T {
  let input: unknown;
  try { input = JSON.parse(raw); } catch { throw new BadRequestException('Dados do banner inválidos.'); }
  if (!input || typeof input !== 'object' || Array.isArray(input) || 'desktopImageUrl' in input || 'mobileImageUrl' in input) throw new BadRequestException('Dados do banner inválidos.');
  const desktop = files?.desktop?.[0]; const mobile = files?.mobile?.[0];
  if (creating && (!desktop || !mobile)) throw new BadRequestException('Envie as imagens para computador e celular.');
  const desktopData = desktop ? encodeBannerImage(desktop) : undefined; const mobileData = mobile ? encodeBannerImage(mobile) : undefined;
  if ((desktop && !desktopData) || (mobile && !mobileData)) throw new BadRequestException('Envie imagens JPG, PNG ou WebP válidas, de até 3 MB cada.');
  // Validate the same metadata as the legacy JSON API. Image fields are set exclusively from uploaded bytes.
  const body = plainToInstance(dto, { ...input, ...(creating ? { desktopImageUrl: 'https://upload.invalid/desktop', mobileImageUrl: 'https://upload.invalid/mobile' } : {}) });
  const errors = validateSync(body, { whitelist: true, forbidNonWhitelisted: true, forbidUnknownValues: true });
  if (errors.length) throw new BadRequestException('Confira os dados do banner.');
  if (desktopData) body.desktopImageUrl = desktopData;
  if (mobileData) body.mobileImageUrl = mobileData;
  return body;
}
@Controller('admin/home-banners') @UseGuards(JwtGuard, RolesGuard) @Roles(Role.SUPER_ADMIN)
export class HomeBannersController {
  constructor(private readonly service: HomeBannersService) {}
  @Get() list(): Promise<Array<Record<string, unknown>>> { return this.service.adminList(); }
  @Post('upload') @UseInterceptors(imageUpload()) createUpload(@Body('payload') payload: string, @UploadedFiles() files: BannerFiles, @Req() request: { user: { sub: string } }) { return this.service.create(uploadBody(payload, files, CreateHomeBannerDto, true), request.user.sub); }
  @Patch(':id/upload') @UseInterceptors(imageUpload()) updateUpload(@Param('id') id: string, @Body('payload') payload: string, @UploadedFiles() files: BannerFiles, @Req() request: { user: { sub: string } }) { return this.service.update(id, uploadBody(payload, files, UpdateHomeBannerDto, false), request.user.sub); }
  @Post() create(@Body() body: CreateHomeBannerDto, @Req() request: { user: { sub: string } }) { return this.service.create(body, request.user.sub); }
  @Patch(':id') update(@Param('id') id: string, @Body() body: UpdateHomeBannerDto, @Req() request: { user: { sub: string } }) { return this.service.update(id, body, request.user.sub); }
  @Delete(':id') remove(@Param('id') id: string, @Req() request: { user: { sub: string } }) { return this.service.remove(id, request.user.sub); }
}
@Controller('public/home-banners') export class PublicHomeBannersController {
  constructor(private readonly service: HomeBannersService) {}
  @Get() list() { return this.service.publicList(); }
  @Get(':id/image/:kind') async image(@Param('id') id: string, @Param('kind') kind: string, @Res() res: { set: (headers: Record<string,string>) => unknown; send: (body: Buffer) => unknown }) {
    const image = await this.service.image(id, kind);
    res.set({ 'Content-Type': image.mime, 'Content-Length': String(image.bytes.length), 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' });
    return res.send(image.bytes);
  }
}
