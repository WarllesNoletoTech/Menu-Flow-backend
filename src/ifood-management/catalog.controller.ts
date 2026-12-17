import {
  BadGatewayException,
  Body,
  Controller,
  Get,
  Header,
  Param,
  Patch,
  Post,
  Put,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { Actor, ManagementAccess, Target, key, label } from './access';
import { Change, Flat, categoryItems, editItem, encodedPhoto, newItem, normalize, patch } from './catalog';

@Controller('ifood-management/pdv/:restaurantId/:merchantId/catalog')
@UseGuards(JwtGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN, Role.RESTAURANT_ADMIN)
export class IfoodCatalogController {
  constructor(private readonly access: ManagementAccess) {}
  private scope(req: Actor, p: Target) {
    return this.access.scope(req, { ...p, app: 'pdv' }, true);
  }
  @Get('catalogs')
  @Header('Cache-Control', 'private, no-store')
  catalogs(@Req() req: Actor, @Param() p: Target) {
    return this.scope(req, p)('/catalogs');
  }
  @Get('catalogs/:catalogId/categories')
  @Header('Cache-Control', 'private, no-store')
  categories(@Req() req: Actor, @Param() p: Target, @Param('catalogId') id: string) {
    return this.scope(req, p)('/catalogs/' + key(id) + '/categories?include_items=true');
  }
  @Get('categories/:categoryId/items')
  @Header('Cache-Control', 'private, no-store')
  async items(@Req() req: Actor, @Param() p: Target, @Param('categoryId') id: string) {
    const result = await this.scope(req, p)('/categories/' + key(id) + '/items');
    return categoryItems(result, id);
  }
  @Post('catalogs/:catalogId/categories')
  category(
    @Req() req: Actor,
    @Param() p: Target,
    @Param('catalogId') id: string,
    @Body('name') name: string,
  ) {
    return this.scope(req, p)('/catalogs/' + key(id) + '/categories', 'POST', {
      name: label(name),
      template: 'DEFAULT',
      status: 'AVAILABLE',
    });
  }
  @Post('images')
  @UseInterceptors(FileInterceptor('file', { limits: { files: 1, fileSize: 5_000_000, fields: 0 } }))
  async upload(
    @Req() req: Actor,
    @Param() p: Target,
    @UploadedFile() file: { buffer: Buffer; mimetype: string },
  ) {
    const response = await this.scope(req, p)<{ imagePath: string }>(
      '/image/upload',
      'POST',
      encodedPhoto(file),
    );
    if (!response?.imagePath) throw new BadGatewayException('O iFood não retornou o caminho da imagem.');
    return { imagePath: response.imagePath };
  }
  @Post('items')
  async create(@Req() req: Actor, @Param() p: Target, @Body() data: Parameters<typeof newItem>[0]) {
    const flat = newItem(data);
    await this.scope(req, p)('/items', 'PUT', flat);
    return { id: flat.item.id };
  }
  @Get('items/:itemId')
  @Header('Cache-Control', 'private, no-store')
  async read(@Req() req: Actor, @Param() p: Target, @Param('itemId') id: string) {
    return normalize(await this.scope(req, p)<Flat>('/items/' + key(id) + '/flat'), id);
  }
  @Put('items/:itemId')
  async change(
    @Req() req: Actor,
    @Param() p: Target,
    @Param('itemId') id: string,
    @Body() data: Parameters<typeof editItem>[1],
  ) {
    const current = await this.read(req, p, id);
    await this.scope(req, p)('/items', 'PUT', editItem(current, data));
    return { id };
  }
  @Patch(':kind/:field')
  async update(
    @Req() req: Actor,
    @Param() p: Target,
    @Param('kind') kind: string,
    @Param('field') field: string,
    @Body('changes') rows: Change[],
  ) {
    const action = patch(kind, field, rows);
    const result = await this.scope(req, p)<{ batchId?: string }>(action.path, 'PATCH', action.payload);
    return { batchId: result?.batchId ?? null };
  }
  @Get('batch/:batchId')
  @Header('Cache-Control', 'private, no-store')
  batch(@Req() req: Actor, @Param() p: Target, @Param('batchId') id: string) {
    return this.scope(req, p)('/batch/' + key(id));
  }
}
