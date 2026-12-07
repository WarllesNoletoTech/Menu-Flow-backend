import { BadRequestException, Body, Controller, Header, HttpCode, NotFoundException, Post, Req, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { Model, PipelineStage, Types } from 'mongoose';
import { JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { Order } from '../common/schemas';
import { CRM_PAGE_SIZE, CRM_PHONE_PATTERN, CRM_SEGMENTS, CRM_SORTS, CrmSegment, CrmSort, crmDetailPipeline, crmListPipeline } from './merchant-crm-query';

class CrmListDto {
  @IsOptional() @IsInt() @Min(1) @Max(10000) page?: number;
  @IsOptional() @IsString() @MaxLength(80) search?: string;
  @IsOptional() @IsIn([...CRM_SEGMENTS]) segment?: CrmSegment;
  @IsOptional() @IsIn([...CRM_SORTS]) sort?: CrmSort;
}
class CrmDetailDto {
  @IsString() @Matches(CRM_PHONE_PATTERN) phone!: string;
  @IsOptional() @IsInt() @Min(1) @Max(10000) page?: number;
}
type MerchantRequest = { user: { restaurantId: string } };
@Controller('merchant/crm')
@UseGuards(JwtGuard, RolesGuard)
@Roles(Role.RESTAURANT_ADMIN)
export class MerchantCrmController {
  constructor(@InjectModel(Order.name) private readonly orders: Model<Order>) {}
  private tenant(req: MerchantRequest) {
    if (!/^[a-f0-9]{24}$/i.test(req.user.restaurantId || '')) throw new BadRequestException('Estabelecimento inválido.');
    return new Types.ObjectId(req.user.restaurantId);
  }
  private async read<T>(pipeline: object[]): Promise<T | undefined> {
    try {
      const [result] = await this.orders.aggregate<T>(pipeline as PipelineStage[]).allowDiskUse(true).option({ maxTimeMS: 10000 }).exec();
      return result;
    } catch {
      throw new ServiceUnavailableException('Não foi possível consultar os clientes agora. Tente novamente.');
    }
  }
  @Post('list') @HttpCode(200) @Header('Cache-Control', 'private, no-store')
  async list(@Req() req: MerchantRequest, @Body() dto: CrmListDto) {
    const page = dto.page ?? 1;
    const result = await this.read<{ summary: object[]; count: { value: number }[]; rows: object[] }>(crmListPipeline(this.tenant(req), new Date(), { ...dto, page }));
    return { summary: result?.summary[0] ?? { customers: 0, returning: 0, inactive: 0, new: 0, orders: 0, totalCents: 0, averageCents: 0 }, rows: result?.rows ?? [], count: result?.count[0]?.value ?? 0, page, pageSize: CRM_PAGE_SIZE };
  }
  @Post('detail') @HttpCode(200) @Header('Cache-Control', 'private, no-store')
  async detail(@Req() req: MerchantRequest, @Body() dto: CrmDetailDto) {
    const page = dto.page ?? 1;
    const result = await this.read<{ profile: { orders: number }[]; history: object[]; favorites: object[] }>(crmDetailPipeline(this.tenant(req), new Date(), dto.phone, page));
    if (!result?.profile[0]) throw new NotFoundException('Cliente não encontrado.');
    return { profile: result.profile[0], history: result.history, favorites: result.favorites, page, pageSize: CRM_PAGE_SIZE, count: result.profile[0].orders };
  }
}
