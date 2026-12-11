import { Body, Controller, Delete, Get, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { IsBoolean, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';
import { JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { CustomersService } from './customers.service';
import { addressFieldLimits as limits } from './customer-address';

class AddressDto {
  @IsString() @MaxLength(limits.label) label!: string;
  @IsString() @MaxLength(limits.street) street!: string;
  @IsString() @MaxLength(limits.number) number!: string;
  @IsString() @MaxLength(limits.neighborhood) neighborhood!: string;
  @IsString() @MaxLength(limits.city) city!: string;
  @IsString() @MaxLength(limits.state) state!: string;
  @IsString() @MaxLength(limits.zipCode) zipCode!: string;
  @ValidateIf((_, value) => value !== undefined) @IsString() @MaxLength(limits.complement) complement?: string;
  @ValidateIf((_, value) => value !== undefined) @IsString() @MaxLength(limits.reference) reference?: string;
  @ValidateIf((_, value) => value !== undefined) @IsBoolean() primary?: boolean;
}

// Partial<AddressDto> alone erases to Object and bypasses runtime validation.
class UpdateAddressDto {
  @ValidateIf((_, value) => value !== undefined) @IsString() @MaxLength(limits.label) label?: string;
  @ValidateIf((_, value) => value !== undefined) @IsString() @MaxLength(limits.street) street?: string;
  @ValidateIf((_, value) => value !== undefined) @IsString() @MaxLength(limits.number) number?: string;
  @ValidateIf((_, value) => value !== undefined) @IsString() @MaxLength(limits.neighborhood) neighborhood?: string;
  @ValidateIf((_, value) => value !== undefined) @IsString() @MaxLength(limits.city) city?: string;
  @ValidateIf((_, value) => value !== undefined) @IsString() @MaxLength(limits.state) state?: string;
  @ValidateIf((_, value) => value !== undefined) @IsString() @MaxLength(limits.zipCode) zipCode?: string;
  @ValidateIf((_, value) => value !== undefined) @IsString() @MaxLength(limits.complement) complement?: string;
  @ValidateIf((_, value) => value !== undefined) @IsString() @MaxLength(limits.reference) reference?: string;
  @ValidateIf((_, value) => value !== undefined) @IsBoolean() primary?: boolean;
}
class UpdateProfileDto { @IsOptional() @IsString() name?: string; @IsOptional() @IsString() phone?: string; }
@Controller('customer') @UseGuards(JwtGuard, RolesGuard) @Roles(Role.CUSTOMER)
export class CustomersController { constructor(private readonly customers: CustomersService) {} @Get('me') me(@Req() req: { user: { sub: string } }) { return this.customers.profile(req.user.sub); } @Patch('me') update(@Req() req: { user: { sub: string } }, @Body() body: UpdateProfileDto) { return this.customers.updateProfile(req.user.sub, body); } @Post('addresses') add(@Req() req: { user: { sub: string } }, @Body() body: AddressDto) { return this.customers.addAddress(req.user.sub, body); } @Patch('addresses/:addressId') edit(@Req() req: { user: { sub: string } }, @Param('addressId') addressId: string, @Body() body: UpdateAddressDto) { return this.customers.updateAddress(req.user.sub, addressId, body); } @Delete('addresses/:addressId') remove(@Req() req: { user: { sub: string } }, @Param('addressId') addressId: string) { return this.customers.removeAddress(req.user.sub, addressId); } }
