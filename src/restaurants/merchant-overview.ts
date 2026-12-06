import { BadRequestException, Controller, Get, Header, Injectable, NotFoundException, Query, Req, UseGuards } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { JwtGuard } from '../auth/jwt.guard';
import { zonedDateRange } from '../common/date-range';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { Order, Product, Restaurant, RestaurantTable, TableSession, User } from '../common/schemas';

type MerchantRequest = { user: { restaurantId: string } };
type Bucket<T = string> = { _id: T; count: number };
const liveStatuses = ['PENDING', 'ACCEPTED', 'PREPARING', 'READY', 'DELIVERED_TO_TABLE', 'OUT_FOR_DELIVERY'];

@Injectable()
export class MerchantOverviewService {
  constructor(
    @InjectModel(Order.name) private readonly orders: Model<Order>,
    @InjectModel(Restaurant.name) private readonly restaurants: Model<Restaurant>,
    @InjectModel(RestaurantTable.name) private readonly tables: Model<RestaurantTable>,
    @InjectModel(TableSession.name) private readonly sessions: Model<TableSession>,
    @InjectModel(Product.name) private readonly products: Model<Product>,
    @InjectModel(User.name) private readonly users: Model<User>,
  ) {}

  async live(id: string) {
    const restaurantId = restaurantObjectId(id);
    const tableFilter = { restaurantId, active: true };
    const [statuses, recent, totalTables, occupiedIds, availableProducts, employeeCount] = await Promise.all([
      this.orders.aggregate<Bucket>([
        { $match: { restaurantId, status: { $in: liveStatuses } } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      this.orders.find({ restaurantId }).sort({ createdAt: -1 }).limit(6)
        .select('orderNumber customerName status fulfillment createdAt totalCents total').lean(),
      this.tables.countDocuments(tableFilter),
      this.sessions.distinct('tableIds', { restaurantId, status: { $in: ['OPEN', 'AWAITING_PAYMENT'] } }),
      this.products.countDocuments({ restaurantId, archivedAt: { $exists: false }, available: true }),
      this.users.countDocuments({ restaurantId, role: Role.EMPLOYEE, deletedAt: null }),
    ]);
    const occupiedTables = occupiedIds.length
      ? await this.tables.countDocuments({ ...tableFilter, _id: { $in: occupiedIds } })
      : 0;
    return { statuses, recent, availableProducts, employeeCount, tables: { total: totalTables, occupied: occupiedTables } };
  }

  async period(id: string, startDate: string, endDate: string) {
    const restaurantId = restaurantObjectId(id);
    const restaurant = await this.restaurants.findById(restaurantId).select('timezone').lean();
    if (!restaurant) throw new NotFoundException('Estabelecimento não encontrado.');
    const timezone = validTimezone(restaurant.timezone);
    const { start, end } = zonedDateRange(startDate, endDate, timezone);
    const dayCount = (Date.parse(endDate) - Date.parse(startDate)) / 86_400_000 + 1;
    if (dayCount > 31) throw new BadRequestException('Selecione no máximo 31 dias por consulta.');

    const [activity, clients] = await Promise.all([
      this.orders.aggregate<{ statuses: Bucket[]; fulfillment: Bucket[]; hourly: Bucket<number>[]; weekdays: Bucket<number>[] }>([
        { $match: { restaurantId, createdAt: { $gte: start, $lte: end } } },
        { $project: { status: 1, fulfillment: 1, createdAt: 1 } },
        { $facet: {
          statuses: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
          fulfillment: [{ $group: { _id: '$fulfillment', count: { $sum: 1 } } }],
          hourly: [{ $group: { _id: { $hour: { date: '$createdAt', timezone } }, count: { $sum: 1 } } }],
          weekdays: [{ $group: { _id: { $dayOfWeek: { date: '$createdAt', timezone } }, count: { $sum: 1 } } }],
        } },
      ]).option({ allowDiskUse: true }),
      this.orders.aggregate<{ total: number; recurring: number }>([
        { $match: {
          restaurantId,
          status: 'COMPLETED',
          completedAt: { $gte: start, $lte: end },
          fulfillment: { $in: ['DELIVERY', 'PICKUP'] },
          customerId: { $exists: true, $ne: null },
        } },
        { $project: { customer: { $convert: { input: '$customerId', to: 'objectId', onError: null, onNull: null } } } },
        { $match: { customer: { $ne: null } } },
        { $group: { _id: '$customer', orders: { $sum: 1 } } },
        { $group: { _id: null, total: { $sum: 1 }, recurring: { $sum: { $cond: [{ $gte: ['$orders', 2] }, 1, 0] } } } },
        { $project: { _id: 0, total: 1, recurring: 1 } },
      ]).option({ allowDiskUse: true }),
    ]);

    return {
      timezone,
      ...(activity[0] ?? { statuses: [], fulfillment: [], hourly: [], weekdays: [] }),
      customers: clients[0] ?? { total: 0, recurring: 0 },
    };
  }
}

function restaurantObjectId(id: string) {
  if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Estabelecimento inválido.');
  return new Types.ObjectId(id);
}

function validTimezone(value?: string) {
  if (value) {
    try {
      return new Intl.DateTimeFormat('pt-BR', { timeZone: value }).resolvedOptions().timeZone;
    } catch {
      // Legacy timezone values may be invalid. Match the standard reporting fallback.
    }
  }
  return 'America/Sao_Paulo';
}

@Controller('restaurants/me/overview')
@Roles(Role.RESTAURANT_ADMIN)
@UseGuards(JwtGuard, RolesGuard)
export class MerchantOverviewController {
  constructor(private readonly overview: MerchantOverviewService) {}

  @Get('live')
  @Header('Cache-Control', 'no-store, private')
  live(@Req() request: MerchantRequest) {
    return this.overview.live(request.user.restaurantId);
  }

  @Get()
  @Header('Cache-Control', 'no-store, private')
  period(@Req() request: MerchantRequest, @Query('start') start: string, @Query('end') end: string) {
    return this.overview.period(request.user.restaurantId, start, end);
  }
}
