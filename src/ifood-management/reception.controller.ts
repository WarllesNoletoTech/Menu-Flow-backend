import { Body, ConflictException, Controller, Get, Header, Patch, Req, UseGuards } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { IFOOD_UUID, Restaurant, RestaurantSettings } from '../common/schemas';
import { canAcceptOrdersNow } from '../restaurants/business-hours';
import { ifoodApplicationMode } from '../restaurants/ifood-application-mode';
import { logisticsConfigured } from '../restaurants/ifood-logistics-trial-policy';
import { pdvConfigured } from '../restaurants/ifood-orders';
import { Actor, check, receptionStore } from './access';

@Controller('order-reception')
@UseGuards(JwtGuard, RolesGuard)
@Roles(Role.RESTAURANT_ADMIN, Role.EMPLOYEE)
export class OrderReceptionController {
  constructor(
    @InjectModel(Restaurant.name) private readonly stores: Model<Restaurant>,
    @InjectModel(RestaurantSettings.name) private readonly settings: Model<RestaurantSettings>,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store, private')
  async read(@Req() req: Actor) {
    const id = receptionStore(req);
    const [store, settings] = await Promise.all([
      this.stores
        .findOne({ _id: id, blocked: false })
        .select(
          'open timezone tradeName name ifoodWidgetMerchantId ifoodPdvSince ifoodLogisticsMode ifoodLogisticsMerchantId',
        )
        .lean(),
      this.settings.findOne({ restaurantId: new Types.ObjectId(id) }).select('openingHours').lean(),
    ]);
    if (!store) throw new ConflictException('Loja indisponível. Atualize a página.');
    const merchant = store.ifoodWidgetMerchantId;
    const apps: string[] = [];
    if (merchant && IFOOD_UUID.test(merchant) && ifoodApplicationMode() !== 'conflict') {
      if (store.ifoodPdvSince && pdvConfigured()) apps.push('pdv');
      if (
        store.ifoodLogisticsMerchantId === merchant &&
        ['TEST', 'LIVE'].includes(store.ifoodLogisticsMode ?? '') &&
        logisticsConfigured()
      )
        apps.push('logistics');
    }
    const availability = canAcceptOrdersNow({
      blocked: false,
      acceptingOrders: store.open,
      openingHours: settings?.openingHours ?? [],
      timezone: store.timezone,
    });
    return {
      name: store.tradeName || store.name,
      restaurantId: id,
      open: store.open,
      receiving: availability.canAcceptOrdersNow,
      hours: availability.openingStatus.status,
      apps,
      merchantId: apps.length ? merchant : undefined,
    };
  }

  @Patch()
  async change(@Req() req: Actor, @Body() body: { open: boolean; restaurantId: string }) {
    const id = receptionStore(req);
    check(typeof body?.open === 'boolean' && body.restaurantId === id, 'Confira a loja e atualize a página.');
    // A stale screen must never toggle a newer state in the opposite direction.
    const result = await this.stores.updateOne(
      { _id: id, blocked: false, open: !body.open },
      { $set: { open: body.open } },
    );
    if (!result.matchedCount)
      throw new ConflictException('A situação da loja mudou. Atualize antes de continuar.');
    return this.read(req);
  }
}
