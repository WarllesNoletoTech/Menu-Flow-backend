import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { zonedDateRange } from '../common/date-range';
import {
  BillingInvoice, BillingInvoiceStatus, EstablishmentTypeDefinition, Order, Restaurant,
  RestaurantSettings, TableSession, User,
} from '../common/schemas';
import { RestaurantDevelopmentSettings } from '../restaurants/restaurant-development-settings.schema';
import { WhatsappConnection, WhatsappMessage } from '../whatsapp/whatsapp.schemas';

const TIMEZONE = 'America/Sao_Paulo';
const DAY = 86_400_000;
const MAX_RANGE_DAYS = 366;
const QUERY_TIMEOUT_MS = 8_000;
const STORE_TYPE_LABELS: Record<string, string> = {
  RESTAURANT: 'Restaurante', PHARMACY: 'Farmácia', CLOTHING: 'Vestuário', OTHER: 'Outros',
};
const IN_TRANSIT = [
  'PENDENTE', 'ACAMINHO', 'CHEGOU_ESTABELECIMENTO', 'COLETADO', 'CHEGOU_DESTINO', 'AGUARDANDO_CODIGO',
];

type AnalyticsFilter = { start: string; end: string; restaurantId?: string; state?: string; city?: string };
type Store = Pick<Restaurant, 'name' | 'tradeName' | 'city' | 'state' | 'establishmentType' | 'establishmentTypeId' | 'open' | 'blocked'>
  & { _id: Types.ObjectId; createdAt?: Date };
type SummaryPoint = {
  date: string;
  placedOrders: number;
  completedOrders: number;
  cancelledOrders: number;
  newStores: number;
  merchantVolumeCents: number;
  monthlyPaidCents: number;
  monthlyPaidCount: number;
  developmentFeeCents: number;
  developmentFeeOrders: number;
};
type OrderStatusRow = { _id: { date: string; status: string }; count: number };
type FeeStoreRow = { _id: string; orderCount: number; amountCents: number };
type MoneyPoint = { _id: string; amountCents: number };
const dateKey = (timestamp: number) => new Date(timestamp).toISOString().slice(0, 10);
const storeName = (store: Store) => store.tradeName || store.name;
const place = (store: Store) => [store.city, store.state].filter(Boolean).join(' / ') || 'Sem cidade cadastrada';
const calendarDate = (field: string) => ({ $dateToString: { format: '%Y-%m-%d', date: field, timezone: TIMEZONE } });
const numeric = (name: keyof Omit<SummaryPoint, 'date'>, points: SummaryPoint[]) => points.reduce((sum, point) => sum + point[name], 0);
const emptyPoint = (date: string): SummaryPoint => ({
  date, placedOrders: 0, completedOrders: 0, cancelledOrders: 0, newStores: 0, merchantVolumeCents: 0,
  monthlyPaidCents: 0, monthlyPaidCount: 0, developmentFeeCents: 0, developmentFeeOrders: 0,
});
const localDate = new Intl.DateTimeFormat('sv-SE', { timeZone: TIMEZONE, dateStyle: 'short' });

export function adminAnalyticsPeriod(start: string, end: string) {
  const current = zonedDateRange(start, end, TIMEZONE);
  const first = Date.parse(start);
  const last = Date.parse(end);
  const days = Math.round((last - first) / DAY) + 1;
  if (days > MAX_RANGE_DAYS) throw new BadRequestException('Selecione um período de até 366 dias.');
  const previousStart = dateKey(first - days * DAY);
  const previousEnd = dateKey(first - DAY);
  const previous = zonedDateRange(previousStart, previousEnd, TIMEZONE);
  return {
    start, end, previousStart, previousEnd, current, previous,
    dates: { $gte: previous.start, $lte: current.end },
    currentDates: { $gte: current.start, $lte: current.end },
    keys: Array.from({ length: days * 2 }, (_, index) => dateKey(first + (index - days) * DAY)),
  };
}

@Injectable()
export class AdminAnalyticsService {
  constructor(
    @InjectModel(Restaurant.name) private readonly restaurants: Model<Restaurant>,
    @InjectModel(EstablishmentTypeDefinition.name) private readonly types: Model<EstablishmentTypeDefinition>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Order.name) private readonly orders: Model<Order>,
    @InjectModel(TableSession.name) private readonly tableSessions: Model<TableSession>,
    @InjectModel(BillingInvoice.name) private readonly invoices: Model<BillingInvoice>,
    @InjectModel(RestaurantSettings.name) private readonly settings: Model<RestaurantSettings>,
    @InjectModel(RestaurantDevelopmentSettings.name) private readonly developmentSettings: Model<RestaurantDevelopmentSettings>,
    @InjectModel(WhatsappConnection.name) private readonly whatsappConnections: Model<WhatsappConnection>,
    @InjectModel(WhatsappMessage.name) private readonly whatsappMessages: Model<WhatsappMessage>,
  ) {}

  async overview(query: AnalyticsFilter) {
    const period = adminAnalyticsPeriod(query.start, query.end);
    const { all, stores, links } = await this.scope(query);
    const restaurantId = { $in: links };
    const [ordered, completed, tableSales, paidInvoices, dues, users, typeLabels, connected, aiEnabled] = await Promise.all([
      this.orders.aggregate<{ daily: OrderStatusRow[]; ranking: Array<{ _id: string; count: number }> }>([
        { $match: { restaurantId, createdAt: period.dates } },
        { $facet: {
          daily: [{ $group: { _id: { date: calendarDate('$createdAt'), status: '$status' }, count: { $sum: 1 } } }],
          ranking: [
            { $match: { createdAt: period.currentDates } },
            { $group: { _id: { $toString: '$restaurantId' }, count: { $sum: 1 } } },
            { $sort: { count: -1, _id: 1 } },
            { $limit: 10 },
          ],
        } },
      ]).option({ maxTimeMS: QUERY_TIMEOUT_MS }),
      this.orders.aggregate<{
        daily: Array<MoneyPoint & { feeCents: number; feeOrders: number }>;
        feesByStore: FeeStoreRow[];
      }>([
        { $match: { restaurantId, status: 'COMPLETED', fulfillment: { $ne: 'TABLE' }, completedAt: period.dates } },
        { $project: {
          restaurantId: { $toString: '$restaurantId' },
          completedAt: 1,
          totalCents: { $ifNull: ['$totalCents', { $round: [{ $multiply: [{ $ifNull: ['$total', 0] }, 100] }, 0] }] },
          feeCents: { $max: [0, { $ifNull: ['$developmentFeeCents', 0] }] },
          legacyFeeCents: { $ifNull: ['$customerServiceFeeCents', 0] },
        } },
        { $facet: {
          daily: [{ $group: {
            _id: calendarDate('$completedAt'),
            amountCents: { $sum: { $max: [0, { $subtract: ['$totalCents', { $add: ['$feeCents', '$legacyFeeCents'] }] }] } },
            feeCents: { $sum: '$feeCents' },
            feeOrders: { $sum: { $cond: [{ $gt: ['$feeCents', 0] }, 1, 0] } },
          } }],
          feesByStore: [
            { $match: { completedAt: period.currentDates, feeCents: { $gt: 0 } } },
            { $group: { _id: '$restaurantId', orderCount: { $sum: 1 }, amountCents: { $sum: '$feeCents' } } },
            { $sort: { amountCents: -1, _id: 1 } },
          ],
        } },
      ]).option({ maxTimeMS: QUERY_TIMEOUT_MS }),
      this.tableSessions.aggregate<MoneyPoint>([
        { $match: { restaurantId, status: 'CLOSED', closedAt: period.dates } },
        { $group: { _id: calendarDate('$closedAt'), amountCents: { $sum: '$totalCents' } } },
      ]).option({ maxTimeMS: QUERY_TIMEOUT_MS }),
      this.invoices.aggregate<MoneyPoint & { count: number }>([
        { $match: { restaurantId, status: BillingInvoiceStatus.PAID, paidAt: period.dates } },
        { $group: { _id: calendarDate('$paidAt'), count: { $sum: 1 }, amountCents: { $sum: '$amountCents' } } },
      ]).option({ maxTimeMS: QUERY_TIMEOUT_MS }),
      this.invoices.aggregate<MoneyPoint & { count: number }>([
        { $match: { restaurantId, dueDate: period.currentDates } },
        { $group: {
          _id: { $cond: [
            { $and: [{ $eq: ['$status', BillingInvoiceStatus.OPEN] }, { $lt: ['$dueDate', new Date()] }] },
            BillingInvoiceStatus.OVERDUE, '$status',
          ] },
          count: { $sum: 1 },
          amountCents: { $sum: '$amountCents' },
        } },
      ]).option({ maxTimeMS: QUERY_TIMEOUT_MS }),
      this.users.collection.countDocuments({
        deletedAt: null,
        ...(query.city || query.state || query.restaurantId ? { restaurantId } : {}),
      }, { maxTimeMS: QUERY_TIMEOUT_MS }),
      this.types.find().select('name').lean().maxTimeMS(QUERY_TIMEOUT_MS),
      this.whatsappConnections.collection.countDocuments({
        restaurantId, phoneNumberId: { $type: 'string', $ne: '' }, verifiedAt: { $type: 'date' },
      }, { maxTimeMS: QUERY_TIMEOUT_MS }),
      this.developmentSettings.countDocuments({ _id: { $in: stores.map(store => store._id) }, aiEnabled: true }).maxTimeMS(QUERY_TIMEOUT_MS),
    ]);

    const points = new Map(period.keys.map(key => [key, emptyPoint(key)]));
    const statusCounts = new Map<string, number>();
    for (const row of ordered[0]?.daily ?? []) {
      const point = points.get(row._id.date);
      if (!point) continue;
      point.placedOrders += row.count;
      if (row._id.status === 'COMPLETED') point.completedOrders += row.count;
      if (row._id.status === 'CANCELLED') point.cancelledOrders += row.count;
      if (point.date >= query.start) statusCounts.set(row._id.status, (statusCounts.get(row._id.status) ?? 0) + row.count);
    }
    for (const row of completed[0]?.daily ?? []) {
      const point = points.get(row._id);
      if (!point) continue;
      point.merchantVolumeCents += row.amountCents;
      point.developmentFeeCents += row.feeCents;
      point.developmentFeeOrders += row.feeOrders;
    }
    for (const row of tableSales) {
      const point = points.get(row._id);
      if (point) point.merchantVolumeCents += row.amountCents;
    }
    for (const row of paidInvoices) {
      const point = points.get(row._id);
      if (!point) continue;
      point.monthlyPaidCents += row.amountCents;
      point.monthlyPaidCount += row.count;
    }
    for (const store of stores) {
      const point = store.createdAt instanceof Date ? points.get(localDate.format(store.createdAt)) : undefined;
      if (point) point.newStores += 1;
    }

    const daily = [...points.values()].filter(point => point.date >= query.start);
    const previous = [...points.values()].filter(point => point.date < query.start);
    const nameFor = new Map(stores.map(store => [store._id.toString(), storeName(store)]));
    const typeFor = new Map(typeLabels.map(type => [type._id.toString(), type.name]));
    const current = this.periodTotals(daily);
    return {
      period: { start: period.start, end: period.end, previousStart: period.previousStart, previousEnd: period.previousEnd, timezone: TIMEZONE },
      current,
      previous: this.periodTotals(previous),
      daily,
      stores: {
        total: stores.length,
        active: stores.filter(store => !store.blocked && store.open).length,
        paused: stores.filter(store => !store.blocked && !store.open).length,
        blocked: stores.filter(store => store.blocked).length,
        byCity: this.countBy(stores, place),
        byType: this.countBy(stores, store => typeFor.get(String(store.establishmentTypeId)) ?? STORE_TYPE_LABELS[store.establishmentType] ?? 'Sem segmento'),
      },
      users,
      whatsappConnected: connected,
      aiConfigured: aiEnabled,
      orderStatuses: [...statusCounts].map(([status, count]) => ({ status, count })),
      orderRanking: (ordered[0]?.ranking ?? []).map(row => ({ restaurantId: row._id, name: nameFor.get(row._id) ?? 'Estabelecimento', count: row.count })),
      invoiceDueStatuses: dues.map(row => ({ status: row._id, count: row.count, amountCents: row.amountCents })),
      developmentFees: {
        orderCount: current.developmentFeeOrders,
        amountCents: current.developmentFeeCents,
        byStore: (completed[0]?.feesByStore ?? []).map(row => ({
          restaurantId: row._id, name: nameFor.get(row._id) ?? 'Estabelecimento', orderCount: row.orderCount, amountCents: row.amountCents,
        })),
        daily: daily.map(point => ({ date: point.date, orderCount: point.developmentFeeOrders, amountCents: point.developmentFeeCents })),
      },
      filters: {
        states: [...new Set(all.map(store => store.state).filter((state): state is string => Boolean(state)))].sort(),
        establishments: all.map(store => ({ id: store._id.toString(), name: storeName(store), state: store.state ?? '', city: store.city ?? '' })),
      },
    };
  }

  async rappidex(query: AnalyticsFilter) {
    const period = adminAnalyticsPeriod(query.start, query.end);
    const { stores, links } = await this.scope(query);
    const names = new Map(stores.map(store => [store._id.toString(), storeName(store)]));
    const [rows, enabledStores] = await Promise.all([
      this.orders.aggregate<{
        statuses: Array<{ _id: string | null; count: number }>;
        latest: Array<{ restaurantId: Types.ObjectId; orderNumber: string; rappidexDeliveryId: string; rappidexStatus: string; rappidexStatusLabel: string; rappidexSyncedAt: Date }>;
        completedDuration: Array<{ mean: number }>;
      }>([
        { $match: { restaurantId: { $in: links }, fulfillment: 'DELIVERY', rappidexDeliveryId: { $type: 'string', $ne: '' }, rappidexSyncedAt: period.currentDates } },
        { $facet: {
          statuses: [{ $group: { _id: '$rappidexStatus', count: { $sum: 1 } } }],
          latest: [
            { $sort: { rappidexSyncedAt: -1, _id: -1 } },
            { $limit: 20 },
            { $project: { _id: 0, restaurantId: 1, orderNumber: 1, rappidexDeliveryId: 1, rappidexStatus: 1, rappidexStatusLabel: 1, rappidexSyncedAt: 1 } },
          ],
          completedDuration: [
            { $match: { rappidexStatus: 'FINALIZADO', completedAt: { $type: 'date' }, $expr: { $gte: ['$completedAt', '$rappidexSyncedAt'] } } },
            { $group: { _id: null, mean: { $avg: { $subtract: ['$completedAt', '$rappidexSyncedAt'] } } } },
          ],
        } },
      ]).option({ maxTimeMS: QUERY_TIMEOUT_MS }),
      this.settings.collection.countDocuments({ restaurantId: { $in: links }, rappidexEnabled: true }, { maxTimeMS: QUERY_TIMEOUT_MS }),
    ]);
    const report = rows[0];
    const statuses = new Map(report?.statuses.map(row => [row._id, row.count]) ?? []);
    const duration = report?.completedDuration[0]?.mean;
    return {
      enabledStores,
      sent: [...statuses.values()].reduce((sum, value) => sum + value, 0),
      waitingRelease: statuses.get('AGUARDANDO_LIBERACAO') ?? 0,
      inProgress: IN_TRANSIT.reduce((sum, status) => sum + (statuses.get(status) ?? 0), 0),
      delivered: statuses.get('FINALIZADO') ?? 0,
      cancelled: statuses.get('CANCELADO') ?? 0,
      averageFromSyncMinutes: duration === undefined ? null : Math.round(duration / 60_000),
      latest: (report?.latest ?? []).map(row => ({ ...row, restaurantName: names.get(String(row.restaurantId)) })),
    };
  }

  async whatsapp(query: AnalyticsFilter) {
    const period = adminAnalyticsPeriod(query.start, query.end);
    const { links } = await this.scope(query);
    const retentionStart = new Date(Date.now() - 30 * DAY);
    const scopeStart = new Date(Math.max(retentionStart.getTime(), period.current.start.getTime()));
    const [rows] = await this.whatsappMessages.aggregate<{
      activity: Array<{ _id: string; incoming: number; outgoing: number; manual: number; automatic: number }>;
      conversations: Array<{ count: number }>;
    }>([
      { $match: {
        restaurantId: { $in: links },
        createdAt: { $gte: scopeStart, $lte: period.current.end },
        $or: [{ direction: 'IN' }, { direction: 'OUT', status: { $in: ['sent', 'delivered', 'read'] } }],
      } },
      { $facet: {
        activity: [{ $group: {
          _id: calendarDate('$createdAt'),
          incoming: { $sum: { $cond: [{ $eq: ['$direction', 'IN'] }, 1, 0] } },
          outgoing: { $sum: { $cond: [{ $eq: ['$direction', 'OUT'] }, 1, 0] } },
          manual: { $sum: { $cond: [{ $regexMatch: { input: '$key', regex: '^manual:' } }, 1, 0] } },
          automatic: { $sum: { $cond: [{ $regexMatch: { input: '$key', regex: '^bot:' } }, 1, 0] } },
        } }],
        conversations: [{ $group: { _id: '$conversationId' } }, { $count: 'count' }],
      } },
    ]).option({ maxTimeMS: QUERY_TIMEOUT_MS });
    const activity = rows?.activity ?? [];
    const byDate = new Map(activity.map(point => [point._id, point]));
    return {
      partial: scopeStart > period.current.start,
      conversations: rows?.conversations[0]?.count ?? 0,
      incoming: activity.reduce((sum, point) => sum + point.incoming, 0),
      outgoing: activity.reduce((sum, point) => sum + point.outgoing, 0),
      manual: activity.reduce((sum, point) => sum + point.manual, 0),
      automatic: activity.reduce((sum, point) => sum + point.automatic, 0),
      daily: period.keys.filter(date => date >= query.start && date >= localDate.format(scopeStart)).map(date => ({
        date, incoming: byDate.get(date)?.incoming ?? 0, outgoing: byDate.get(date)?.outgoing ?? 0,
      })),
    };
  }

  private async scope(query: AnalyticsFilter) {
    const all = await this.restaurants.find().select('name tradeName city state open blocked createdAt establishmentType establishmentTypeId')
      .sort({ name: 1 }).lean<Store[]>().maxTimeMS(QUERY_TIMEOUT_MS);
    const stores = all.filter(store =>
      (!query.restaurantId || store._id.toString() === query.restaurantId) &&
      (!query.state || store.state === query.state) &&
      (!query.city || store.city === query.city),
    );
    const links = stores.flatMap(store => [store._id, store._id.toHexString()]);
    return { all, stores, links };
  }

  private countBy(stores: Store[], label: (store: Store) => string) {
    const counts = new Map<string, number>();
    for (const store of stores) {
      const name = label(store);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return [...counts].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value);
  }

  private periodTotals(points: SummaryPoint[]) {
    return {
      placedOrders: numeric('placedOrders', points),
      completedOrders: numeric('completedOrders', points),
      cancelledOrders: numeric('cancelledOrders', points),
      newStores: numeric('newStores', points),
      merchantVolumeCents: numeric('merchantVolumeCents', points),
      monthlyPaidCents: numeric('monthlyPaidCents', points),
      monthlyPaidCount: numeric('monthlyPaidCount', points),
      developmentFeeCents: numeric('developmentFeeCents', points),
      developmentFeeOrders: numeric('developmentFeeOrders', points),
    };
  }
}
