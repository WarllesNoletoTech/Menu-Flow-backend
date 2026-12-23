import { employeeAccess } from '../auth/employee-access';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { createHash, randomBytes } from 'crypto';
import { ClientSession, Error as MongooseError, HydratedDocument, Model, Types } from 'mongoose';
import { Role } from '../common/roles';
import { Order, Restaurant, RestaurantSettings, RestaurantTable, TableEvent, TableSession, User } from '../common/schemas';
import { OrdersService, type CheckoutItem } from '../orders/orders.service';
import type { TablePermission } from './table-permissions';
import { PrinterService } from '../printer/printer.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CashRegisterService } from '../cash-register/cash-register.service';
import { financialOperationKey } from '../common/financial-operation-key';

export type TableActor = { sub: string; role: Role; restaurantId: string };

import { applyTableTotals, billableSubtotal, nonBillableStatuses } from '../common/table-totals';

@Injectable()
export class TablesService {
  private readonly logger = new Logger(TablesService.name);
  constructor(
    @InjectModel(RestaurantTable.name) private readonly tables: Model<RestaurantTable>,
    @InjectModel(TableSession.name) private readonly sessions: Model<TableSession>,
    @InjectModel(TableEvent.name) private readonly tableEvents: Model<TableEvent>,
    @InjectModel(Order.name) private readonly orders: Model<Order>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(RestaurantSettings.name) private readonly settings: Model<RestaurantSettings>,
    private readonly ordersService: OrdersService,
    private readonly printer: PrinterService,
    private readonly notifications: NotificationsService,
    private readonly cashRegister: CashRegisterService,
    @InjectModel(Restaurant.name) private readonly restaurants: Model<Restaurant>,
  ) {}

  async context(actor: TableActor) {
    const member=await this.assertPermission(actor, 'TABLES_VIEW');
    const sector=member?.employeePosition;
    const prep=sector==='KITCHEN'||sector==='BAR';
    const rid = this.rid(actor);
    const [settings, tables, sessions] = await Promise.all([
      this.settings.findOne({ restaurantId: rid }).select('tableServiceEnabled waiterAppEnabled serviceFeePercent qrOrderingEnabled qrRequireWaiterApproval').lean(),
      this.tables.find({ restaurantId: rid }).sort({ sortOrder: 1, number: 1 }).lean(),
      this.sessions.find({ restaurantId: rid, status: { $ne: 'CLOSED' } }).populate('waiterId', 'name').sort({ openedAt: 1 }).lean(),
    ]);
    const sessionIds = sessions.map((session) => session._id);
    const orders = sessionIds.length
      ? await this.orders.find({ restaurantId: rid, tableSessionId: { $in: sessionIds } }).sort({ createdAt: 1 }).lean()
      : [];
    const ordersBySession = new Map<string, typeof orders>();
    for (const order of orders) {
      const key = order.tableSessionId?.toString();
      if (!key) continue;
      const list = ordersBySession.get(key) ?? [];
      list.push(order);
      ordersBySession.set(key, list);
    }
    return {
      restaurantSlug: settings?.tableServiceEnabled && settings.qrOrderingEnabled
        ? (await this.restaurants.findById(rid).select('slug').lean())?.slug
        : undefined,
      settings: {
        tableServiceEnabled: settings?.tableServiceEnabled ?? false,
        waiterAppEnabled: settings?.waiterAppEnabled ?? false,
        serviceFeePercent: settings?.serviceFeePercent ?? 10,
        qrOrderingEnabled: settings?.qrOrderingEnabled ?? false,
        qrRequireWaiterApproval: settings?.qrRequireWaiterApproval ?? true,
      },
      tables,
      sessions: sessions.map((session) => {
        const orders = ordersBySession.get(session._id.toString()) ?? [];
        if(prep)return this.preparationView(session,orders,sector);
        this.applyTotals(session, this.billableSubtotal(orders));
        return { ...session, orders };
      }),
    };
  }

  async waiters(actor: TableActor) {
    await this.assertPermission(actor, 'TABLES_VIEW');
    const items = await this.users.find({ restaurantId: this.rid(actor), role: Role.EMPLOYEE, active: true, deletedAt: null, permissions: 'TABLES_VIEW' })
      .select('name employeePosition permissions').sort({ name: 1 }).lean();
    return items.map((item) => ({ id: item._id.toString(), name: item.name, employeePosition: item.employeePosition, permissions: item.permissions ?? [] }));
  }

  async bulkCreate(actor: TableActor, input: { from: number; to: number; prefix?: string; capacity?: number }) {
    this.assertOwner(actor);
    const rid = this.rid(actor);
    if (input.to < input.from) throw new BadRequestException('A mesa final deve ser maior ou igual à inicial.');
    if (input.to - input.from + 1 > 200) throw new BadRequestException('Crie no máximo 200 mesas por vez.');
    const prefix = input.prefix?.trim() || 'Mesa';
    const existing = new Set((await this.tables.find({ restaurantId: rid, number: { $gte: input.from, $lte: input.to } }).select('number').lean()).map((table) => table.number));
    const docs = [];
    for (let number = input.from; number <= input.to; number += 1) {
      if (existing.has(number)) continue;
      docs.push({
        restaurantId: rid,
        number,
        name: `${prefix} ${String(number).padStart(2, '0')}`,
        capacity: input.capacity ?? 4,
        active: true,
        sortOrder: number,
        qrToken: randomBytes(18).toString('base64url'),
      });
    }
    if (docs.length) await this.tables.insertMany(docs, { ordered: false });
    return { created: docs.length, skipped: existing.size };
  }

  async updateTable(actor: TableActor, tableId: string, input: { name?: string; capacity?: number; active?: boolean }) {
    this.assertOwner(actor);
    const rid = this.rid(actor);
    const tid = this.oid(tableId, 'Mesa não encontrada.');
    return this.sessions.db.transaction(async (mongoSession) => {
      const table = await this.lockTable(rid, tid, mongoSession, false);
      if (input.active === false && await this.sessions.exists({ restaurantId: rid, tableIds: tid, status: { $ne: 'CLOSED' } }).session(mongoSession)) {
        throw new ConflictException('Feche a comanda desta mesa antes de desativá-la.');
      }
      table.set(input);
      await table.save({ session: mongoSession });
      return table.toObject();
    });
  }

  async open(actor: TableActor, tableId: string, input: { customerName?: string; peopleCount?: number; waiterId?: string }) {
    await this.assertPermission(actor, 'TABLES_OPEN');
    const rid = this.rid(actor);
    await this.assertEnabled(rid);
    const tid = this.oid(tableId, 'Mesa não encontrada.');
    try {
      const sessionId = await this.sessions.db.transaction(async (mongoSession) => {
        const table = await this.lockTable(rid, tid, mongoSession);
        if (await this.sessions.exists({ restaurantId: rid, tableIds: table._id, status: { $ne: 'CLOSED' } }).session(mongoSession)) throw new ConflictException('Esta mesa já possui uma comanda aberta.');
        const waiterId = input.waiterId ? await this.validWaiter(rid, input.waiterId, mongoSession) : (actor.role === Role.EMPLOYEE ? this.oid(actor.sub, 'Funcionário inválido.') : undefined);
        const settings = await this.settings.findOne({ restaurantId: rid }).session(mongoSession).lean();
        const [session] = await this.sessions.create([{
          restaurantId: rid, primaryTableId: table._id, tableIds: [table._id],
          status: 'OPEN', active: true, openedBy: this.oid(actor.sub, 'Responsável inválido.'),
          waiterId, customerName: input.customerName?.trim() || undefined, peopleCount: input.peopleCount ?? 1,
          serviceFeePercent: settings?.serviceFeePercent ?? 10, subtotalCents: 0,
          serviceFeeCents: 0, discountCents: 0, totalCents: 0, paidCents: 0, balanceCents: 0, openedAt: new Date(),
        }], { session: mongoSession });
        await this.event(actor, session._id, 'TABLE_OPENED', table._id, { tableName: table.name, peopleCount: session.peopleCount, customerName: session.customerName }, mongoSession);
        return session._id.toString();
      });
      return this.session(actor, sessionId);
    } catch (error) {
      if ((error as { code?: number }).code === 11000) throw new ConflictException('Esta mesa acabou de ser aberta por outro usuário. Atualize a tela.');
      throw error;
    }
  }

  // Touch the table in the same transaction as opening, transferring, merging or
  // disabling it; a snapshot-only read would allow concurrent deactivation.
  private async lockTable(rid: Types.ObjectId, tableId: Types.ObjectId, mongoSession: ClientSession, requireActive = true) {
    const table = await this.tables.findOneAndUpdate(
      { _id: tableId, restaurantId: rid, ...(requireActive ? { active: true } : {}) },
      { $inc: { __v: 1 } }, { new: true, session: mongoSession, timestamps: false },
    );
    if (!table) throw new NotFoundException('Mesa não encontrada ou desativada.');
    return table;
  }

  private preparationView(session:Pick<TableSession,'tableIds'|'primaryTableId'> & {_id:Types.ObjectId}, orders:Order[], sector:string) {
    return {_id:session._id,tableIds:session.tableIds,primaryTableId:session.primaryTableId,
      orders:orders.flatMap(order=>{
        const items=order.items.filter(item=>((item as {productionSector?:string}).productionSector??'KITCHEN')===sector)
          .map(({productName,quantity,observation,addons})=>({productName,quantity,observation,productionSector:sector,
            addons:addons?.map(({name})=>({name}))}));
        return !items.length?[]:[{_id:(order as Order & {_id:Types.ObjectId})._id,orderNumber:order.orderNumber,
          createdAt:(order as Order & {createdAt:Date}).createdAt,status:order.status,items,
          productionStates:order.productionStates?.filter(state=>state.sector===sector).map(({status,sector})=>({status,sector}))}];
      })};
  }
  async session(actor: TableActor, sessionId: string) {
    const member=await this.assertPermission(actor, 'TABLES_VIEW');
    const rid = this.rid(actor);
    const sid = this.oid(sessionId, 'Comanda não encontrada.');
    const session = await this.sessions.findOne({ _id: sid, restaurantId: rid })
      .populate('waiterId', 'name email phone employeePosition')
      .populate('tableIds', 'number name capacity active qrToken')
      .lean();
    if (!session) throw new NotFoundException('Comanda não encontrada.');
    const orders = await this.orders.find({ restaurantId: rid, tableSessionId: session._id }).sort({ createdAt: 1 }).lean();
    if(member?.employeePosition==='KITCHEN'||member?.employeePosition==='BAR')return this.preparationView(session,orders,member.employeePosition);
    this.applyTotals(session, this.billableSubtotal(orders));
    return { ...session, orders };
  }

  async events(actor: TableActor, sessionId: string) {
    const member=await this.assertPermission(actor, 'TABLES_VIEW');
    if(member?.employeePosition==='KITCHEN'||member?.employeePosition==='BAR')return [];
    const rid = this.rid(actor);
    const sid = this.oid(sessionId, 'Comanda não encontrada.');
    if (!(await this.sessions.exists({ _id: sid, restaurantId: rid }))) throw new NotFoundException('Comanda não encontrada.');
    return this.tableEvents.find({ restaurantId: rid, tableSessionId: sid }).populate('actorId', 'name').sort({ createdAt: -1 }).limit(200).lean();
  }

  async addOrder(actor: TableActor, sessionId: string, items: CheckoutItem[], key?: string) {
    await this.assertPermission(actor, 'TABLES_ORDER');
    const rid = this.rid(actor);
    await this.assertEnabled(rid);
    if (!key || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(key))
      throw new BadRequestException('Chave de pedido inválida. Atualize o painel do garçom.');
    const sid = this.oid(sessionId, 'Comanda não encontrada.');
    const idempotencyKey = `table-waiter:${rid}:${sid}:${actor.sub}:${key.toLowerCase()}`;
    const fingerprint = createHash('sha256').update(JSON.stringify(items.map(item => ({
      productId: item.productId, quantity: item.quantity, observation: item.observation ?? '',
      addons: (item.addons ?? []).map(a => ({ groupId: a.groupId, addonId: a.addonId })),
    })))).digest('hex');
    const result = await this.sessions.db.transaction(async (mongoSession) => {
      // Check the durable receipt first, including after the bill has closed.
      const existing = await this.orders.findOne({ restaurantId: rid, tableSessionId: sid, idempotencyKey })
        .session(mongoSession).select('+tableRequestFingerprint').lean();
      if (existing) {
        if (existing.tableRequestFingerprint !== fingerprint) throw new ConflictException('A chave já pertence a outro pedido.');
        return undefined;
      }
      // Force a write to the same session document used by payment and closing.
      const session = await this.lockQrSession(rid, sid, mongoSession);
      const table = await this.tables.findOne({ _id: session.primaryTableId, restaurantId: rid }).session(mongoSession).lean();
      if (!table) throw new NotFoundException('Mesa não encontrada.');
      const restaurant = await this.restaurants.findById(rid).session(mongoSession).select('name tradeName').lean();
      if (!restaurant) throw new NotFoundException('Estabelecimento não encontrado.');
      const order = await this.ordersService.createTableOrder(actor.restaurantId, {
        tableId: table._id.toString(), tableSessionId: sid.toString(),
        waiterId: session.waiterId?.toString() || (actor.role === Role.EMPLOYEE ? actor.sub : undefined),
        tableName: table.name, items,
      }, actor.sub, { session: mongoSession, idempotencyKey, requiresApproval: false, fingerprint });
      await this.calculateTotals(session, mongoSession);
      await session.save({ session: mongoSession });
      await this.event(actor, sid, 'ORDER_ADDED', table._id, { orderId: order._id.toString(), orderNumber: order.orderNumber, totalCents: order.totalCents }, mongoSession);
      return { order, restaurant };
    });
    if (result) {
      this.ordersService.announceTableOrder(actor.restaurantId, result.restaurant.tradeName || result.restaurant.name, result.order);
      await this.queueOrderProduction(actor.restaurantId, result.order);
    }
    return this.session(actor, sessionId);
  }

  async qrContext(restaurantId: string, token: string) {
    const rid = this.oid(restaurantId, 'Mesa não encontrada.');
    const { table, settings } = await this.qrTable(rid, token);
    const session = await this.sessions.exists({ restaurantId: rid, tableIds: table._id, status: 'OPEN' });
    return { tableName: table.name, sessionId: session?._id.toString() ?? null, requiresApproval: settings.qrRequireWaiterApproval !== false };
  }

  async submitQrOrder(restaurantId: string, token: string, key: string | undefined, input: {
    sessionId: string;
    items: CheckoutItem[];
    confirmedSubtotalCents: number;
  }, customerId: string) {
    const rid = this.oid(restaurantId, 'Mesa não encontrada.');
    const sessionId = this.oid(input.sessionId, 'Comanda não encontrada.');
    const customer = this.oid(customerId, 'Cliente autenticado inválido.');
    if (!key || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(key))
      throw new BadRequestException('Chave de confirmação inválida.');
    if (input.items.reduce((quantity, item) => quantity + item.quantity, 0) > 100 ||
        input.items.some(item => (item.addons?.length ?? 0) > 50))
      throw new BadRequestException('O pedido ultrapassa o limite de itens ou adicionais.');
    const fingerprint = createHash('sha256').update(JSON.stringify({
      version: 1,
      confirmedSubtotalCents: input.confirmedSubtotalCents,
      items: input.items.map(item => ({
        productId: item.productId, quantity: item.quantity, observation: item.observation ?? '',
        addons: item.addons?.map(addon => ({ groupId: addon.groupId, addonId: addon.addonId })) ?? null,
      })),
    })).digest('hex');

    const result = await this.sessions.db.transaction(async (mongoSession) => {
      const { table, settings, restaurant } = await this.qrTable(rid, token, mongoSession);
      const idempotencyKey = `table-qr:${table._id}:${sessionId}:${key.toLowerCase()}`;
      const existing = await this.orders.findOne({ restaurantId: rid, tableSessionId: sessionId, idempotencyKey })
        .session(mongoSession).select('orderNumber status customerId +tableRequestFingerprint').lean();
      if (existing) {
        if (existing.customerId?.toString() !== customer.toHexString() || existing.tableRequestFingerprint !== fingerprint)
          throw new ConflictException({ code: 'CHECKOUT_KEY_CONFLICT', message: 'Esta chave já está associada a uma confirmação anterior. Verifique se o pedido foi registrado antes de iniciar outro.' });
        return { order: existing, created: false as const };
      }

      const tableSession = await this.lockQrSession(rid, sessionId, mongoSession, table._id);
      const order = await this.ordersService.createTableOrder(restaurantId, {
        tableId: table._id.toString(),
        tableSessionId: sessionId.toString(),
        waiterId: tableSession.waiterId?.toString(),
        tableName: table.name,
        items: input.items,
      }, undefined, {
        session: mongoSession,
        idempotencyKey,
        requiresApproval: settings.qrRequireWaiterApproval !== false,
        confirmedSubtotalCents: input.confirmedSubtotalCents,
        fingerprint,
        customerId: customer.toHexString(),
      });
      if (order.status !== 'PENDING_TABLE_APPROVAL') {
        await this.calculateTotals(tableSession, mongoSession);
        await tableSession.save({ session: mongoSession });
      }
      return { order, created: true as const, restaurant };
    });
    if (result.created && result.order.status !== 'PENDING_TABLE_APPROVAL') {
      this.ordersService.announceTableOrder(restaurantId, result.restaurant.tradeName || result.restaurant.name, result.order);
      await this.queueOrderProduction(restaurantId, result.order);
    }
    return { orderNumber: result.order.orderNumber, status: result.order.status };
  }

  async approveQrOrder(actor: TableActor, sessionId: string, orderId: string) {
    await this.assertPermission(actor, 'TABLES_ORDER');
    const rid = this.rid(actor);
    const actorId = this.oid(actor.sub, 'Responsável inválido.');
    const approved = await this.sessions.db.transaction(async (mongoSession) => {
      const session = await this.lockQrSession(rid, this.oid(sessionId, 'Comanda não encontrada.'), mongoSession);
      const order = await this.orders.findOne({
        _id: this.oid(orderId, 'Pedido não encontrado.'), restaurantId: rid,
        tableSessionId: session._id, fulfillment: 'TABLE', status: 'PENDING_TABLE_APPROVAL',
      }).session(mongoSession);
      if (!order) throw new ConflictException('Este pedido já foi analisado ou não pertence a esta comanda.');
      const now = new Date();
      order.productionStates = this.productionStatesFromItems(order.items);
      order.status = order.productionStates.length ? 'PREPARING' : 'READY';
      order.printerAutoPending = order.status === 'PREPARING';
      order.waiterId = session.waiterId ?? (actor.role === Role.EMPLOYEE ? actorId : undefined);
      order.acceptedAt = now;
      order.acceptedBy = actorId;
      if (order.status === 'PREPARING') order.preparingAt = now;
      else order.readyAt = now;
      order.statusHistory.push({ status: order.status, changedAt: now, changedBy: actorId });
      await order.save({ session: mongoSession });
      await this.calculateTotals(session, mongoSession);
      await session.save({ session: mongoSession });
      await this.event(actor, session._id, 'QR_ORDER_APPROVED', order.tableId, { orderNumber: order.orderNumber }, mongoSession);
      return order.toObject();
    });
    this.ordersService.publishTableOrderUpdate(actor.restaurantId, approved);
    await this.queueOrderProduction(actor.restaurantId, approved);
    return this.session(actor, sessionId);
  }

  private async qrTable(rid: Types.ObjectId, token: string, mongoSession?: ClientSession) {
    if (!/^[A-Za-z0-9_-]{24}$/.test(token)) throw new NotFoundException('Mesa não encontrada.');
    const table = await this.tables.findOne({ restaurantId: rid, qrToken: token, active: true }).session(mongoSession ?? null).select('name').lean();
    if (!table) throw new NotFoundException('Mesa não encontrada.');
    const restaurant = await this.restaurants.findOne({ _id: rid, blocked: { $ne: true } }).session(mongoSession ?? null).select('name tradeName').lean();
    const settings = await this.settings.findOne({ restaurantId: rid, tableServiceEnabled: true, qrOrderingEnabled: true }).session(mongoSession ?? null).select('qrRequireWaiterApproval').lean();
    if (!restaurant || !settings) throw new NotFoundException('Pedidos por QR indisponíveis para esta mesa.');
    return { table, settings, restaurant };
  }

  private async lockQrSession(rid: Types.ObjectId, sessionId: Types.ObjectId, mongoSession: ClientSession, tableId?: Types.ObjectId) {
    const session = await this.sessions.findOneAndUpdate(
      { _id: sessionId, restaurantId: rid, status: 'OPEN', ...(tableId ? { tableIds: tableId } : {}) },
      { $inc: { qrOrderVersion: 1 } },
      { session: mongoSession, new: true },
    );
    if (!session) throw new ConflictException('A comanda mudou ou deixou de aceitar pedidos. Atualize a página ou chame o garçom.');
    return session;
  }

  private async queueOrderProduction(restaurantId: string, order: { _id: Types.ObjectId; orderNumber?: string }) {
    try {
      const printResult = await this.printer.flushTableOrder(restaurantId, order._id.toString());
      if (!(printResult as any)?.queued && (printResult as any)?.reason && (printResult as any)?.reason !== 'NO_PRINTABLE_ITEMS') {
        this.logger.warn(`Pedido ${order.orderNumber || order._id} sem impressão automática: ${(printResult as any).reason}`);
      }
    } catch (error) {
      this.logger.error(`Falha ao enfileirar impressão automática do pedido ${order.orderNumber || order._id}`, error instanceof Error ? error.stack : String(error));
    }
  }

  async markOrderReady(actor: TableActor, sessionId: string, orderId: string, sector?: 'KITCHEN' | 'BAR') {
    const member=await this.assertPermission(actor, 'TABLES_KITCHEN');
    if(member && ['KITCHEN','BAR'].includes(member.employeePosition??'') && sector!==member.employeePosition)
      throw new ForbiddenException('Escolha um pedido do seu setor.');
    const rid = this.rid(actor);
    const session = await this.activeSession(rid, sessionId);
    const order = await this.orders.findOne({ _id: this.oid(orderId, 'Pedido não encontrado.'), restaurantId: rid, tableSessionId: session._id, fulfillment: 'TABLE' });
    if (!order) throw new NotFoundException('Pedido de mesa não encontrado nesta comanda.');
    if (order.status === 'READY') return this.session(actor, sessionId);
    if (order.status !== 'PREPARING') throw new ConflictException('Somente pedidos em preparo podem ser marcados como prontos.');

    const states = (order.productionStates?.length ? order.productionStates : this.productionStatesFromItems(order.items as any[])).map((state: any) => ({
      sector: state.sector as 'KITCHEN' | 'BAR',
      status: state.status as 'PREPARING' | 'READY',
      readyAt: state.readyAt,
      readyBy: state.readyBy,
    }));
    if (!states.length) states.push({ sector: 'KITCHEN', status: 'PREPARING', readyAt: undefined, readyBy: undefined });
    const selected = sector ? states.filter((state) => state.sector === sector) : states.filter((state) => state.status !== 'READY');
    if (!selected.length && sector) throw new ConflictException('Este setor não possui itens neste pedido.');
    const now = new Date();
    const actorId = this.oid(actor.sub, 'Responsável inválido.');
    for (const state of states) {
      if ((!sector || state.sector === sector) && state.status !== 'READY') {
        state.status = 'READY';
        state.readyAt = now;
        state.readyBy = actorId;
      }
    }
    order.productionStates = states as any;
    await order.save();
    if (sector) {
      void this.printer.discardAutoProduction(order._id.toString(), sector).catch(() => undefined);
      await this.event(actor, session._id, 'ORDER_SECTOR_READY', order.tableId ?? session.primaryTableId, { orderId: order._id.toString(), orderNumber: order.orderNumber, sector });
    }

    if (states.every((state) => state.status === 'READY')) {
      await this.ordersService.updateStatus(actor.restaurantId, order._id.toString(), 'READY', actor.sub);
      void this.printer.discardAutoKitchen(order._id.toString()).catch(() => undefined);
      await this.event(actor, session._id, 'ORDER_READY', order.tableId ?? session.primaryTableId, { orderId: order._id.toString(), orderNumber: order.orderNumber });
    }
    return this.session(actor, sessionId);
  }

  async deliverOrder(actor: TableActor, sessionId: string, orderId: string) {
    await this.assertPermission(actor, 'TABLES_DELIVER');
    const rid = this.rid(actor);
    const session = await this.activeSession(rid, sessionId);
    const order = await this.orders.findOne({ _id: this.oid(orderId, 'Pedido não encontrado.'), restaurantId: rid, tableSessionId: session._id, fulfillment: 'TABLE' }).lean();
    if (!order) throw new NotFoundException('Pedido de mesa não encontrado nesta comanda.');
    if (order.status !== 'READY') throw new ConflictException('Somente pedidos prontos podem ser entregues na mesa.');
    await this.ordersService.updateStatus(actor.restaurantId, order._id.toString(), 'DELIVERED_TO_TABLE', actor.sub);
    await this.event(actor, session._id, 'ORDER_DELIVERED', order.tableId ?? session.primaryTableId, { orderId: order._id.toString(), orderNumber: order.orderNumber });
    return this.session(actor, sessionId);
  }

  async cancelOrder(actor: TableActor, sessionId: string, orderId: string, reason?: string) {
    await this.assertPermission(actor, 'TABLES_CANCEL');
    await this.ordersService.cancelTableOrder(actor.restaurantId, orderId, actor.sub, reason?.trim() || 'Cancelado pelo salão.', sessionId);
    return this.session(actor, sessionId);
  }

  async requestBill(actor: TableActor, sessionId: string) {
    await this.assertPermission(actor, 'TABLES_REQUEST_BILL');
    const rid = this.rid(actor);
    const updatedSession = await this.sessions.db.transaction(async (mongoSession) => {
      const fresh = await this.lockActiveSession(rid, sessionId, mongoSession);
      if (fresh.status === 'AWAITING_PAYMENT') return undefined;
      await this.calculateTotals(fresh, mongoSession);
      if (await this.orders.exists({ restaurantId: rid, tableSessionId: fresh._id, status: 'PENDING_TABLE_APPROVAL' }).session(mongoSession))
        throw new ConflictException('Aprove ou cancele os pedidos por QR antes de solicitar a conta.');
      if (fresh.subtotalCents <= 0) throw new ConflictException('Adicione pelo menos um pedido à mesa antes de solicitar a conta.');
      fresh.status = 'AWAITING_PAYMENT';
      await fresh.save({ session: mongoSession });
      await this.event(actor, fresh._id, 'BILL_REQUESTED', fresh.primaryTableId, { totalCents: fresh.totalCents, balanceCents: fresh.balanceCents }, mongoSession);
      return fresh;
    });
    if (!updatedSession) return this.session(actor, sessionId);
    const primaryTable = await this.tables.findById(updatedSession.primaryTableId).select('name').lean();
    void this.notifications.notifyTableBillRequested({
      restaurantId: actor.restaurantId,
      tableName: primaryTable?.name || 'Mesa',
      totalCents: updatedSession.totalCents,
    }).catch(() => undefined);
    try {
      await this.printer.queueBill(actor.restaurantId, updatedSession._id.toString(), true);
    } catch (error) {
      this.logger.error(`Falha ao enfileirar pré-conta automática da mesa ${primaryTable?.name || updatedSession._id}`, error instanceof Error ? error.stack : String(error));
    }
    return this.session(actor, sessionId);
  }

  async addPayment(actor: TableActor, sessionId: string, input: { amountCents: number; method: string; note?: string }, key?: string) {
    await this.assertPermission(actor, 'TABLES_PAYMENT');
    const requestKey = financialOperationKey(key);
    await this.sessions.db.transaction(async (mongoSession) => {
      const fresh = await this.sessions.findOne({ restaurantId: this.rid(actor), _id: this.oid(sessionId, 'Comanda não encontrada.') }).session(mongoSession);
      const previous = requestKey && fresh?.payments.find(payment =>
        payment.requestKey === requestKey && String(payment.recordedBy) === actor.sub,
      );
      if (previous) {
        if ((previous.receivedCents ?? previous.amountCents) !== input.amountCents ||
            previous.method !== input.method || (previous.requestNote || undefined) !== (input.note?.trim() || undefined))
          throw new ConflictException('A chave pertence a outro pagamento desta comanda.');
        return;
      }
      if (!fresh || fresh.status === 'CLOSED') throw new NotFoundException('Comanda aberta não encontrada.');
      if (fresh.status !== 'AWAITING_PAYMENT') throw new ConflictException('Solicite a conta antes de registrar pagamentos.');
      const locked = await this.lockActiveSession(this.rid(actor), sessionId, mongoSession);
      await this.calculateTotals(locked, mongoSession);
      if (!locked.balanceCents) throw new BadRequestException('A comanda não tem saldo pendente.');
      if (input.method !== 'CASH' && input.amountCents > locked.balanceCents) throw new BadRequestException('O pagamento não pode ser maior que o saldo pendente.');
      await this.savePayment(actor, locked, { ...input, requestKey }, mongoSession);
    });
    return this.session(actor, sessionId);
  }

  private async savePayment(
    actor: TableActor,
    fresh: HydratedDocument<TableSession>,
    input: { amountCents: number; method: string; note?: string; requestKey?: string },
    mongoSession: ClientSession,
    quickClose = false,
  ) {
    const receivedCents = input.method === 'CASH' ? input.amountCents : undefined;
    const appliedCents = Math.min(input.amountCents, fresh.balanceCents);
    const changeCents = Math.max(0, (receivedCents ?? 0) - fresh.balanceCents);
    const paymentNote = [
      input.note?.trim(),
      changeCents > 0 ? `Recebido ${this.money(receivedCents!)} · Troco ${this.money(changeCents)}` : undefined,
    ].filter(Boolean).join(' · ') || undefined;
    fresh.payments = [...(fresh.payments ?? []), {
      amountCents: appliedCents,
      receivedCents,
      changeCents: changeCents || undefined,
      method: input.method,
      recordedBy: this.oid(actor.sub, 'Responsável inválido.'),
      recordedAt: new Date(),
      note: paymentNote,
      ...(input.requestKey ? { requestKey: input.requestKey, requestNote: input.note?.trim() || undefined } : {}),
    }];
    fresh.paidCents = fresh.payments.reduce((sum, payment) => sum + Number(payment.amountCents || 0), 0);
    fresh.balanceCents = Math.max(0, fresh.totalCents - fresh.paidCents);
    await fresh.save({ session: mongoSession });
    await this.cashRegister.recordSale(actor, {
      amountCents: appliedCents,
      method: input.method,
      sourceId: fresh._id.toString(),
      sourceKey: `TABLE_PAYMENT:${fresh._id.toString()}:${fresh.payments.length}`,
      note: `${quickClose ? 'Fechamento rápido · ' : ''}Comanda ${fresh._id.toString().slice(-6).toUpperCase()}${paymentNote ? ` · ${paymentNote}` : ''}`,
    }, mongoSession);
    await this.event(actor, fresh._id, 'PAYMENT_ADDED', fresh.primaryTableId, {
      amountCents: appliedCents, receivedCents, changeCents, method: input.method, balanceCents: fresh.balanceCents,
      ...(quickClose ? { quickClose: true } : {}),
    }, mongoSession);
  }

  async settleAndClose(actor: TableActor, sessionId: string, input: { method: string; receivedCents?: number }) {
    await this.assertPermission(actor, 'TABLES_PAYMENT');
    await this.assertPermission(actor, 'TABLES_CLOSE');
    const result = await this.sessions.db.transaction(async (mongoSession) => {
      const fresh = await this.lockActiveSession(this.rid(actor), sessionId, mongoSession);
      if (fresh.status !== 'AWAITING_PAYMENT') throw new ConflictException('Solicite a conta antes de fechar a mesa.');
      await this.assertNoActiveOrders(fresh, mongoSession);
      await this.calculateTotals(fresh, mongoSession);
      if (fresh.balanceCents > 0) {
        const amountCents = input.method === 'CASH' ? input.receivedCents ?? fresh.balanceCents : fresh.balanceCents;
        if (amountCents < fresh.balanceCents) throw new BadRequestException('O valor recebido em dinheiro é menor que o saldo da conta.');
        await this.savePayment(actor, fresh, { amountCents, method: input.method }, mongoSession, true);
      }
      return this.finishClose(actor, fresh, mongoSession, true);
    });
    await this.afterClose(actor, result);
    return this.session(actor, sessionId);
  }

  async setDiscount(actor: TableActor, sessionId: string, discountCents: number) {
    await this.assertPermission(actor, 'TABLES_DISCOUNT');
    await this.sessions.db.transaction(async (mongoSession) => {
      const fresh = await this.activeSession(this.rid(actor), sessionId, mongoSession);
      await this.calculateTotals(fresh, mongoSession);
      const beforeDiscount = fresh.subtotalCents + fresh.serviceFeeCents;
      const maximumDiscount = Math.max(0, beforeDiscount - fresh.paidCents);
      if (discountCents > maximumDiscount)
        throw new BadRequestException('O desconto não pode deixar o total menor que o valor já pago.');
      fresh.discountCents = discountCents;
      this.applyTotals(fresh, fresh.subtotalCents);
      await fresh.save({ session: mongoSession });
      await this.event(actor, fresh._id, 'DISCOUNT_CHANGED', fresh.primaryTableId, {
        discountCents, totalCents: fresh.totalCents,
      }, mongoSession);
    });
    return this.session(actor, sessionId);
  }

  async setServiceFee(actor: TableActor, sessionId: string, enabled: boolean) {
    await this.assertPermission(actor, 'TABLES_PAYMENT');
    const rid = this.rid(actor);
    const settings = await this.settings.findOne({ restaurantId: rid }).select('serviceFeePercent').lean();
    const nextPercent = enabled ? Math.max(0, Number(settings?.serviceFeePercent ?? 10)) : 0;
    await this.sessions.db.transaction(async (mongoSession) => {
      const fresh = await this.activeSession(rid, sessionId, mongoSession);
      await this.calculateTotals(fresh, mongoSession);
      const previousPercent = Number(fresh.serviceFeePercent || 0);
      fresh.serviceFeePercent = nextPercent;
      this.applyTotals(fresh, fresh.subtotalCents);
      if (fresh.paidCents > fresh.totalCents && nextPercent < previousPercent)
        throw new ConflictException('A taxa de serviço não pode deixar o total menor que o valor já pago.');
      await fresh.save({ session: mongoSession });
      await this.event(actor, fresh._id, 'SERVICE_FEE_CHANGED', fresh.primaryTableId, {
        enabled, previousPercent, serviceFeePercent: nextPercent,
        serviceFeeCents: fresh.serviceFeeCents, totalCents: fresh.totalCents,
      }, mongoSession);
    });
    return this.session(actor, sessionId);
  }

  async changeWaiter(actor: TableActor, sessionId: string, waiterId: string) {
    await this.assertPermission(actor, 'TABLES_TRANSFER');
    const rid = this.rid(actor);
    await this.sessions.db.transaction(async (mongoSession) => {
      const session = await this.lockActiveSession(rid, sessionId, mongoSession);
      const waiter = await this.validWaiter(rid, waiterId, mongoSession);
      const previous = session.waiterId?.toString();
      session.waiterId = waiter;
      await session.save({ session: mongoSession });
      await this.orders.updateMany({ restaurantId: rid, tableSessionId: session._id, status: { $nin: ['COMPLETED', 'REJECTED', 'CANCELLED'] } }, { $set: { waiterId: waiter }, $inc: { __v: 1 } }, { session: mongoSession });
      await this.event(actor, session._id, 'WAITER_CHANGED', session.primaryTableId, { previousWaiterId: previous, waiterId }, mongoSession);
    });
    return this.session(actor, sessionId);
  }

  async transfer(actor: TableActor, sessionId: string, fromTableId: string, toTableId: string) {
    await this.assertPermission(actor, 'TABLES_TRANSFER');
    const rid = this.rid(actor);
    const from = this.oid(fromTableId, 'Mesa de origem inválida.');
    const to = this.oid(toTableId, 'Mesa de destino inválida.');
    if (from.equals(to)) throw new BadRequestException('Escolha uma mesa de destino diferente da origem.');
    try {
      await this.sessions.db.transaction(async (mongoSession) => {
        const session = await this.lockActiveSession(rid, sessionId, mongoSession);
        if (!session.tableIds.some(id => id.equals(from))) throw new BadRequestException('A mesa de origem não pertence a esta comanda.');
        if (session.tableIds.some(id => id.equals(to))) throw new ConflictException('A mesa de destino já pertence a esta comanda.');
        const target = await this.lockTable(rid, to, mongoSession);
        if (await this.sessions.exists({ _id: { $ne: session._id }, restaurantId: rid, tableIds: to, status: { $ne: 'CLOSED' } }).session(mongoSession)) throw new ConflictException('A mesa de destino já está ocupada.');
        session.tableIds = [...new Set(session.tableIds.map(id => id.equals(from) ? to.toString() : id.toString()))].map(id => new Types.ObjectId(id));
        if (session.primaryTableId.equals(from)) session.primaryTableId = to;
        await session.save({ session: mongoSession });
        await this.orders.updateMany({ restaurantId: rid, tableSessionId: session._id, tableId: from }, { $set: { tableId: to, customerName: target.name }, $inc: { __v: 1 } }, { session: mongoSession });
        await this.event(actor, session._id, 'TABLE_TRANSFERRED', to, { fromTableId, toTableId }, mongoSession);
      });
    } catch (error) {
      if ((error as { code?: number }).code === 11000) throw new ConflictException('A mesa de destino acabou de ser ocupada por outra comanda. Atualize a tela.');
      throw error;
    }
    return this.session(actor, sessionId);
  }

  async merge(actor: TableActor, sessionId: string, tableIds: string[]) {
    await this.assertPermission(actor, 'TABLES_TRANSFER');
    const rid = this.rid(actor);
    const ids = [...new Set(tableIds.map(id => this.oid(id, 'Mesa inválida.').toString()))].map(id => new Types.ObjectId(id));
    try {
      await this.sessions.db.transaction(async (mongoSession) => {
        const session = await this.lockActiveSession(rid, sessionId, mongoSession);
        // Stable acquisition order when several tables are merged concurrently.
        for (const id of [...ids].sort((a, b) => a.toString().localeCompare(b.toString()))) await this.lockTable(rid, id, mongoSession);
        if (await this.sessions.exists({ _id: { $ne: session._id }, restaurantId: rid, tableIds: { $in: ids }, status: { $ne: 'CLOSED' } }).session(mongoSession)) throw new ConflictException('Uma das mesas já está ocupada.');
        const current = new Set(session.tableIds.map(id => id.toString()));
        for (const id of ids) current.add(id.toString());
        session.tableIds = [...current].map(id => new Types.ObjectId(id));
        await session.save({ session: mongoSession });
        await this.event(actor, session._id, 'TABLES_MERGED', session.primaryTableId, { tableIds: ids.map(id => id.toString()) }, mongoSession);
      });
    } catch (error) {
      if ((error as { code?: number }).code === 11000) throw new ConflictException('Uma das mesas acabou de ser ocupada por outra comanda. Atualize a tela.');
      throw error;
    }
    return this.session(actor, sessionId);
  }

  async close(actor: TableActor, sessionId: string) {
    await this.assertPermission(actor, 'TABLES_CLOSE');
    const result = await this.sessions.db.transaction(async (mongoSession) => {
      const fresh = await this.lockActiveSession(this.rid(actor), sessionId, mongoSession);
      await this.calculateTotals(fresh, mongoSession);
      if (fresh.balanceCents !== 0) throw new ConflictException('Ainda existe saldo pendente nesta mesa.');
      await this.assertNoActiveOrders(fresh, mongoSession);
      return this.finishClose(actor, fresh, mongoSession);
    });
    await this.afterClose(actor, result);
    return this.session(actor, sessionId);
  }

  private async lockActiveSession(rid: Types.ObjectId, sessionId: string, mongoSession: ClientSession) {
    const fresh = await this.sessions.findOneAndUpdate(
      { restaurantId: rid, _id: this.oid(sessionId, 'Comanda não encontrada.'), status: { $ne: 'CLOSED' } },
      { $inc: { qrOrderVersion: 1 } }, { session: mongoSession, new: true },
    );
    if (!fresh) throw new NotFoundException('Comanda aberta não encontrada.');
    return fresh;
  }

  private async assertNoActiveOrders(fresh: HydratedDocument<TableSession>, mongoSession: ClientSession) {
    if (await this.orders.exists({ restaurantId: fresh.restaurantId, tableSessionId: fresh._id, status: { $in: ['PENDING', 'PENDING_TABLE_APPROVAL', 'ACCEPTED', 'PREPARING', 'READY'] } }).session(mongoSession))
      throw new ConflictException('Existem pedidos que ainda não foram entregues na mesa.');
  }

  private async finishClose(actor: TableActor, fresh: HydratedDocument<TableSession>, mongoSession: ClientSession, quickClose = false) {
    if (fresh.totalCents !== fresh.paidCents) throw new ConflictException('O valor pago não corresponde ao total da comanda. Revise o recebimento.');
    const delivered = await this.orders.find({ restaurantId: fresh.restaurantId, tableSessionId: fresh._id, status: 'DELIVERED_TO_TABLE' }).session(mongoSession).select('_id').lean();
    const completed: HydratedDocument<Order>[] = [];
    for (const order of delivered) completed.push(await this.ordersService.updateStatus(actor.restaurantId, order._id.toString(), 'COMPLETED', actor.sub, undefined, 'DELIVERED_TO_TABLE', mongoSession));
    fresh.status = 'CLOSED'; fresh.active = false; fresh.closedAt = new Date();
    fresh.closedBy = this.oid(actor.sub, 'Responsável inválido.');
    await fresh.save({ session: mongoSession });
    await this.event(actor, fresh._id, 'TABLE_CLOSED', fresh.primaryTableId, { totalCents: fresh.totalCents, paidCents: fresh.paidCents, ...(quickClose ? { quickClose: true } : {}) }, mongoSession);
    return { sessionId: fresh._id.toString(), completed };
  }

  private async afterClose(actor: TableActor, result: { sessionId: string; completed: HydratedDocument<Order>[] }) {
    for (const order of result.completed) await this.ordersService.announceStatusChange(this.rid(actor), order);
    void this.printer.discardAutoBill(result.sessionId).catch(() => undefined);
  }

  private async recalculate(sessionId: Types.ObjectId) {
    for (;;) {
      const session = await this.sessions.findById(sessionId).select('+qrOrderVersion');
      if (!session) throw new NotFoundException('Comanda não encontrada.');
      const discount = session.$isDefault('discountCents') ? { $in: [null, session.discountCents] } : session.discountCents;
      const serviceFee = session.$isDefault('serviceFeePercent') ? { $in: [null, session.serviceFeePercent] } : session.serviceFeePercent;
      await this.calculateTotals(session);
      // A concurrent payment changes the array before a stale recalculation can overwrite its balance.
      session.$where = {
        [`payments.${session.payments?.length ?? 0}`]: { $exists: false },
        qrOrderVersion: session.qrOrderVersion ?? { $exists: false },
        discountCents: discount,
        serviceFeePercent: serviceFee,
      };
      try {
        return await session.save();
      } catch (error) {
        if (!(error instanceof MongooseError.DocumentNotFoundError)) throw error;
      }
    }
  }

  private async calculateTotals(session: HydratedDocument<TableSession>, mongoSession?: ClientSession) {
    const orders = await this.orders.find({ restaurantId: session.restaurantId, tableSessionId: session._id, status: { $nin: nonBillableStatuses } }).session(mongoSession ?? null).select('totalCents status').lean();
    this.applyTotals(session, this.billableSubtotal(orders));
  }

  private billableSubtotal = billableSubtotal;
  private applyTotals = applyTableTotals;

  private async activeSession(rid: Types.ObjectId, sessionId: string, mongoSession?: ClientSession) {
    const session = await this.sessions.findOne({ _id: this.oid(sessionId, 'Comanda não encontrada.'), restaurantId: rid, status: { $ne: 'CLOSED' } }).session(mongoSession ?? null);
    if (!session) throw new NotFoundException('Comanda aberta não encontrada.');
    return session;
  }

  private async assertEnabled(rid: Types.ObjectId) {
    const settings = await this.settings.findOne({ restaurantId: rid }).select('tableServiceEnabled waiterAppEnabled').lean();
    if (!settings?.tableServiceEnabled) throw new ForbiddenException('O controle de mesas não está habilitado para este estabelecimento.');
  }

  private async assertPermission(actor: TableActor, permission: TablePermission) {
    if (actor.role === Role.RESTAURANT_ADMIN || actor.role === Role.SUPER_ADMIN) return;
    if (actor.role !== Role.EMPLOYEE) throw new ForbiddenException('Acesso não autorizado.');
    const rid = this.rid(actor);
    const [employee, settings] = await Promise.all([
      this.users.findOne({ _id: this.oid(actor.sub, 'Funcionário inválido.'), restaurantId: rid, role: Role.EMPLOYEE, active: true, deletedAt: null }).select('permissions employeePosition permissionVersion').lean(),
      this.settings.findOne({ restaurantId: rid }).select('tableServiceEnabled waiterAppEnabled').lean(),
    ]);
    if (!settings?.tableServiceEnabled || !settings?.waiterAppEnabled) throw new ForbiddenException('O app do garçom não está habilitado para este estabelecimento.');
    if (!employee || !employeeAccess(employee).includes(permission)) throw new ForbiddenException('Seu usuário não possui permissão para esta ação no salão.');
    return employee;
  }

  private assertOwner(actor: TableActor) {
    if (actor.role !== Role.RESTAURANT_ADMIN && actor.role !== Role.SUPER_ADMIN) throw new ForbiddenException('Somente o lojista pode gerenciar o cadastro de mesas.');
  }

  private async validWaiter(rid: Types.ObjectId, waiterId: string, mongoSession?: ClientSession) {
    const id = this.oid(waiterId, 'Garçom inválido.');
    const waiter = await this.users.findOne({ _id: id, restaurantId: rid, role: Role.EMPLOYEE, active: true, deletedAt: null, permissions: 'TABLES_VIEW' }).session(mongoSession ?? null).select('_id employeePosition permissions').lean();
    if (!waiter) throw new NotFoundException('Garçom não encontrado neste estabelecimento.');
    return id;
  }

  private productionStatesFromItems(items: any[]) {
    const sectors = [...new Set((items ?? []).map((item) => item.productionSector ?? 'KITCHEN').filter((value) => value === 'KITCHEN' || value === 'BAR'))] as Array<'KITCHEN' | 'BAR'>;
    return sectors.map((sector) => ({ sector, status: 'PREPARING' as const }));
  }

  private money(cents: number) {
    return `R$ ${(Number(cents || 0) / 100).toFixed(2).replace('.', ',')}`;
  }

  private event(actor: TableActor, sessionId: Types.ObjectId, action: string, tableId?: Types.ObjectId, metadata: Record<string, unknown> = {}, mongoSession?: ClientSession) {
    const event = { restaurantId: this.rid(actor), tableSessionId: sessionId, tableId, actorId: this.oid(actor.sub, 'Responsável inválido.'), action, metadata };
    return mongoSession ? this.tableEvents.create([event], { session: mongoSession }) : this.tableEvents.create(event);
  }

  private rid(actor: TableActor) {
    return this.oid(actor.restaurantId, 'Estabelecimento inválido.');
  }

  private oid(value: string, message: string) {
    if (!Types.ObjectId.isValid(value)) throw new BadRequestException(message);
    return new Types.ObjectId(value);
  }
}
