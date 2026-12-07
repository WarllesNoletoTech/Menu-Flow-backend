import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { createHash, randomBytes } from 'crypto';
import { Model, Types } from 'mongoose';
import { Role } from '../common/roles';
import { Order, PrintJob, Restaurant, RestaurantSettings, RestaurantTable, TableSession, User } from '../common/schemas';

export type PrinterActor = { sub: string; role: Role; restaurantId: string };
type PrinterRole = 'KITCHEN' | 'CASHIER' | 'BAR';

@Injectable()
export class PrinterService {
  constructor(
    @InjectModel(PrintJob.name) private readonly jobs: Model<PrintJob>,
    @InjectModel(RestaurantSettings.name) private readonly settings: Model<RestaurantSettings>,
    @InjectModel(Restaurant.name) private readonly restaurants: Model<Restaurant>,
    @InjectModel(Order.name) private readonly orders: Model<Order>,
    @InjectModel(TableSession.name) private readonly sessions: Model<TableSession>,
    @InjectModel(RestaurantTable.name) private readonly tables: Model<RestaurantTable>,
    @InjectModel(User.name) private readonly users: Model<User>,
  ) {}

  async getSettings(actor: PrinterActor) {
    await this.assertView(actor);
    const setting = await this.settings.findOne({ restaurantId: this.rid(actor) }).lean();
    return this.publicSettings(setting);
  }

  async updateSettings(actor: PrinterActor, input: { printerEnabled?: boolean; printerAutoKitchen?: boolean; printerAutoBar?: boolean; printerAutoBill?: boolean; printerAutoCashOpen?: boolean; printerAutoCashSupply?: boolean; printerAutoCashWithdrawal?: boolean; printerAutoCashClose?: boolean; printerPaperWidth?: 58 | 80 }) {
    this.assertOwner(actor);
    const setting = await this.settings.findOneAndUpdate(
      { restaurantId: this.rid(actor) },
      { $set: input, $setOnInsert: { restaurantId: this.rid(actor) } },
      { new: true, upsert: true, runValidators: true },
    ).lean();
    return this.publicSettings(setting);
  }

  async rotateToken(actor: PrinterActor) {
    this.assertOwner(actor);
    const token = `mfpr_${randomBytes(32).toString('base64url')}`;
    const hash = this.hashToken(token);
    const last4 = token.slice(-4);
    await this.settings.findOneAndUpdate(
      { restaurantId: this.rid(actor) },
      { $set: { printerEnabled: true, printerTokenHash: hash, printerTokenLast4: last4 }, $setOnInsert: { restaurantId: this.rid(actor) } },
      { upsert: true },
    );
    return { token, last4 };
  }

  async queueOrderForActor(actor: PrinterActor, orderId: string) {
    await this.assertPrint(actor);
    return this.queueProductionOrder(actor.restaurantId, orderId, false);
  }

  async queueDigitalReceiptForActor(actor: PrinterActor, orderId: string) {
    const restaurantId = this.rid(actor);
    const orderObjectId = this.oid(orderId, 'Pedido não encontrado.');
    const settings = await this.settings.findOne({ restaurantId }).lean();
    if (!settings?.printerEnabled) return { queued: false, reason: 'PRINTER_DISABLED' };

    const [order, restaurant] = await Promise.all([
      this.orders.findOne({ _id: orderObjectId, restaurantId, fulfillment: { $in: ['DELIVERY', 'PICKUP'] } }).lean(),
      this.restaurants.findById(restaurantId).select('name tradeName').lean(),
    ]);
    if (!order) throw new NotFoundException('Pedido digital não encontrado.');

    const job = await this.createJob({
      restaurantId,
      printerRole: 'CASHIER',
      type: 'ORDER_RECEIPT',
      content: this.digitalReceiptContent(order, restaurant?.tradeName || restaurant?.name || 'Menu Flow', settings.printerPaperWidth ?? 80),
      payload: { orderId: order._id.toString(), orderNumber: order.orderNumber },
    });
    return { queued: true, jobId: job._id.toString() };
  }

  async queueOrderSectorForActor(actor: PrinterActor, orderId: string, sectorValue: string) {
    await this.assertPrint(actor);
    const sector = sectorValue.toUpperCase();
    if (sector !== 'KITCHEN' && sector !== 'BAR') throw new BadRequestException('Setor de impressão inválido.');
    const rid = this.rid(actor);
    const setting = await this.settings.findOne({ restaurantId: rid }).lean();
    if (!setting?.printerEnabled) return { queued: false, reason: 'PRINTER_DISABLED' };
    const order = await this.orders.findOne({ _id: this.oid(orderId, 'Pedido não encontrado.'), restaurantId: rid, fulfillment: 'TABLE' }).lean();
    if (!order) throw new NotFoundException('Pedido de mesa não encontrado.');
    const items = (order.items || []).filter((item: any) => (item.productionSector ?? 'KITCHEN') === sector);
    if (!items.length) return { queued: false, reason: 'NO_PRINTABLE_ITEMS' };
    const content = await this.productionContent(rid, order, sector, items, setting.printerPaperWidth ?? 80);
    const job = await this.createJob({ restaurantId: rid, printerRole: sector, type: sector === 'BAR' ? 'BAR_ORDER' : 'KITCHEN_ORDER', content, payload: { orderId: order._id.toString(), orderNumber: order.orderNumber, tableSessionId: order.tableSessionId?.toString(), sector } });
    return { queued: true, jobId: job._id.toString(), sector };
  }

  async queueBillForActor(actor: PrinterActor, sessionId: string) {
    await this.assertPrint(actor);
    return this.queueBill(actor.restaurantId, sessionId, false);
  }

  async queueKitchenOrder(restaurantId: string, orderId: string, automatic = true) {
    return this.queueProductionOrder(restaurantId, orderId, automatic);
  }

  async queueProductionOrder(restaurantId: string, orderId: string, automatic = true) {
    const rid = this.oid(restaurantId, 'Estabelecimento inválido.');
    const setting = await this.settings.findOne({ restaurantId: rid }).lean();
    if (!setting?.printerEnabled) return { queued: false, reason: 'PRINTER_DISABLED', jobs: [] };
    const order = await this.orders.findOne({ _id: this.oid(orderId, 'Pedido não encontrado.'), restaurantId: rid, fulfillment: 'TABLE' }).lean();
    if (!order) throw new NotFoundException('Pedido de mesa não encontrado.');

    const sectors: Array<'KITCHEN' | 'BAR'> = ['KITCHEN', 'BAR'];
    const jobs: Array<{ sector: 'KITCHEN' | 'BAR'; jobId: string }> = [];
    let printableSectors = 0;
    let disabledSectors = 0;
    for (const sector of sectors) {
      const items = (order.items || []).filter((item: any) => (item.productionSector ?? 'KITCHEN') === sector);
      if (!items.length) continue;
      printableSectors += 1;
      const autoEnabled = sector === 'BAR' ? setting.printerAutoBar !== false : setting.printerAutoKitchen !== false;
      if (automatic && !autoEnabled) { disabledSectors += 1; continue; }
      const content = await this.productionContent(rid, order, sector, items, setting.printerPaperWidth ?? 80);
      const sourceKey = automatic ? `AUTO:PRODUCTION:${order._id.toString()}:${sector}` : undefined;
      const job = await this.createJob({
        restaurantId: rid,
        printerRole: sector,
        type: sector === 'BAR' ? 'BAR_ORDER' : 'KITCHEN_ORDER',
        content,
        sourceKey,
        payload: { orderId: order._id.toString(), orderNumber: order.orderNumber, tableSessionId: order.tableSessionId?.toString(), sector },
      });
      jobs.push({ sector, jobId: job._id.toString() });
    }
    return jobs.length ? { queued: true, jobs } : { queued: false, reason: printableSectors > 0 && disabledSectors === printableSectors ? 'AUTO_DISABLED' : 'NO_PRINTABLE_ITEMS', jobs: [] };
  }

  async queueBill(restaurantId: string, sessionId: string, automatic = true) {
    const rid = this.oid(restaurantId, 'Estabelecimento inválido.');
    const setting = await this.settings.findOne({ restaurantId: rid }).lean();
    if (!setting?.printerEnabled) return { queued: false, reason: 'PRINTER_DISABLED' };
    if (automatic && setting.printerAutoBill !== true) return { queued: false, reason: 'AUTO_DISABLED' };
    const session = await this.sessions.findOne({ _id: this.oid(sessionId, 'Comanda não encontrada.'), restaurantId: rid }).lean();
    if (!session) throw new NotFoundException('Comanda não encontrada.');
    const content = await this.billContent(rid, session, setting.printerPaperWidth ?? 80);
    const sourceKey = automatic ? `AUTO:BILL:${session._id.toString()}` : undefined;
    const job = await this.createJob({ restaurantId: rid, printerRole: 'CASHIER', type: 'PRE_BILL', content, sourceKey, payload: { tableSessionId: session._id.toString(), totalCents: session.totalCents, balanceCents: session.balanceCents } });
    return { queued: true, jobId: job._id.toString() };
  }

  async queueCashierTextForActor(actor: PrinterActor, type: string, content: string, payload: Record<string, unknown> = {}) {
    await this.assertPrint(actor);
    const rid = this.rid(actor);
    const setting = await this.settings.findOne({ restaurantId: rid }).lean();
    if (!setting?.printerEnabled) return { queued: false, reason: 'PRINTER_DISABLED' };
    const job = await this.createJob({
      restaurantId: rid,
      printerRole: 'CASHIER',
      type,
      content,
      payload,
    });
    return { queued: true, jobId: job._id.toString() };
  }

  async automaticSettings(restaurantId: string) {
    const rid = this.oid(restaurantId, 'Estabelecimento inválido.');
    const setting = await this.settings.findOne({ restaurantId: rid }).lean();
    return {
      enabled: setting?.printerEnabled === true,
      kitchen: setting?.printerAutoKitchen !== false,
      bar: setting?.printerAutoBar !== false,
      bill: setting?.printerAutoBill === true,
      cashOpen: setting?.printerAutoCashOpen === true,
      cashSupply: setting?.printerAutoCashSupply === true,
      cashWithdrawal: setting?.printerAutoCashWithdrawal === true,
      cashClose: setting?.printerAutoCashClose === true,
    };
  }

  async paperWidthForActor(actor: PrinterActor): Promise<58 | 80> {
    await this.assertView(actor);
    const setting = await this.settings.findOne({ restaurantId: this.rid(actor) }).select('printerPaperWidth').lean();
    return setting?.printerPaperWidth === 58 ? 58 : 80;
  }

  async recent(actor: PrinterActor) {
    await this.assertView(actor);
    return this.jobs.find({ restaurantId: this.rid(actor) }).sort({ createdAt: -1 }).limit(30).select('printerRole type status attempts error createdAt printedAt').lean();
  }

  async discardAutoKitchen(orderId: string) {
    return this.discardAutoProduction(orderId);
  }

  async discardAutoProduction(orderId: string, sector?: 'KITCHEN' | 'BAR') {
    const keys = sector
      ? [`AUTO:PRODUCTION:${orderId}:${sector}`]
      : [`AUTO:PRODUCTION:${orderId}:KITCHEN`, `AUTO:PRODUCTION:${orderId}:BAR`, `AUTO:KITCHEN:${orderId}`];
    await this.jobs.updateMany(
      { sourceKey: { $in: keys }, status: 'PENDING' },
      { $set: { status: 'FAILED', failedAt: new Date(), error: 'Setor avançou antes da impressão automática; trabalho descartado para evitar impressão atrasada.' } },
    );
  }

  async discardAutoBill(sessionId: string) {
    await this.jobs.updateMany(
      { sourceKey: `AUTO:BILL:${sessionId}`, status: 'PENDING' },
      { $set: { status: 'FAILED', failedAt: new Date(), error: 'Conta encerrada antes da impressão automática; trabalho descartado.' } },
    );
  }

  async claim(token: string | undefined, input: { deviceId: string; deviceName?: string; roles?: PrinterRole[] }) {
    const setting = await this.authenticateAgent(token);
    const roles = (input.roles?.length ? input.roles : ['KITCHEN', 'BAR', 'CASHIER']) as PrinterRole[];
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + 45_000);
    const job = await this.jobs.findOneAndUpdate(
      {
        restaurantId: setting.restaurantId,
        printerRole: { $in: roles },
        attempts: { $lt: 6 },
        createdAt: { $gte: new Date(now.getTime() - 12 * 60 * 60 * 1000) },
        $or: [
          { status: 'PENDING' },
          { status: 'CLAIMED', leaseUntil: { $lt: now } },
        ],
      },
      {
        $set: { status: 'CLAIMED', claimedBy: input.deviceId, claimedAt: now, leaseUntil, error: undefined },
        $inc: { attempts: 1 },
      },
      { new: true, sort: { createdAt: 1 } },
    ).lean();
    await this.settings.updateOne(
      { _id: (setting as any)._id },
      { $set: { printerLastSeenAt: now, printerDeviceName: input.deviceName?.trim() || input.deviceId } },
    );
    return job ? { job: { id: job._id.toString(), printerRole: job.printerRole, type: job.type, content: job.content, copies: job.copies, attempts: job.attempts, paperWidth: setting.printerPaperWidth === 58 ? 58 : 80 } } : { job: null };
  }

  async acknowledge(token: string | undefined, jobId: string, input: { deviceId: string; success: boolean; error?: string }) {
    const setting = await this.authenticateAgent(token);
    const jid = this.oid(jobId, 'Trabalho de impressão inválido.');
    const job = await this.jobs.findOne({ _id: jid, restaurantId: setting.restaurantId });
    if (!job) throw new NotFoundException('Trabalho de impressão não encontrado.');
    if (job.claimedBy !== input.deviceId) throw new ForbiddenException('Este trabalho não foi reservado por este Menu Flow Printer.');
    // A delayed/repeated acknowledgement cannot reopen a finished print job.
    if (job.status === 'PRINTED' || job.status === 'FAILED') return { ok: true, status: job.status };
    if (job.status !== 'CLAIMED') throw new ConflictException('O trabalho não está reservado para impressão.');
    const now = new Date();
    const status = input.success ? 'PRINTED' : job.attempts >= 5 ? 'FAILED' : 'PENDING';
    const updated = await this.jobs.findOneAndUpdate(
      { _id: jid, restaurantId: setting.restaurantId, status: 'CLAIMED', claimedBy: input.deviceId, attempts: job.attempts },
      { $set: { status, ...(input.success ? { printedAt: now } : { error: input.error?.slice(0,1000) || (status === 'FAILED' ? 'Falha de impressão sem detalhes.' : 'Falha temporária de impressão.') }), ...(status === 'FAILED' ? { failedAt: now } : {}) }, $unset: { leaseUntil: 1, ...(input.success ? { error: 1 } : {}) } },
      { new: true },
    ).lean();
    if (!updated) throw new ConflictException('O trabalho de impressão já foi atualizado.');
    return { ok: true, status: updated.status };
  }

  private async createJob(input: { restaurantId: Types.ObjectId; printerRole: PrinterRole; type: string; content: string; payload: Record<string, unknown>; sourceKey?: string }) {
    if (input.sourceKey) {
      const existing = await this.jobs.findOne({ sourceKey: input.sourceKey }).lean();
      if (existing) return existing as any;
    }
    try {
      return await this.jobs.create({ ...input, status: 'PENDING', copies: 1, attempts: 0 });
    } catch (error) {
      if ((error as { code?: number }).code === 11000 && input.sourceKey) {
        const existing = await this.jobs.findOne({ sourceKey: input.sourceKey }).lean();
        if (existing) return existing as any;
      }
      throw error;
    }
  }

  private async productionContent(rid: Types.ObjectId, order: any, sector: 'KITCHEN' | 'BAR', items: any[], paper: 58 | 80) {
    const [restaurant, waiter, table] = await Promise.all([
      this.restaurants.findById(rid).select('name tradeName').lean(),
      order.waiterId ? this.users.findById(order.waiterId).select('name').lean() : null,
      order.tableId ? this.tables.findById(order.tableId).select('name').lean() : null,
    ]);
    const w = paper === 58 ? 30 : 46;
    const lines: string[] = [];
    lines.push(this.center(restaurant?.tradeName || restaurant?.name || 'MENU FLOW', w));
    lines.push(this.center(sector === 'BAR' ? 'PEDIDO - BAR' : 'PEDIDO - COZINHA', w), this.hr(w));
    lines.push(`${table?.name || order.customerName || 'MESA'}   ${order.orderNumber || ''}`.trim());
    if (waiter?.name) lines.push(`Garcom: ${waiter.name}`);
    lines.push(`Hora: ${new Date(order.createdAt || Date.now()).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`);
    lines.push(this.hr(w));
    for (const item of items) {
      lines.push(...this.wrap(`${item.quantity}x ${item.productName}`, w));
      for (const addon of item.addons || []) lines.push(...this.wrap(`  + ${addon.name}`, w));
      if (item.observation) lines.push(...this.wrap(`  OBS: ${String(item.observation).toUpperCase()}`, w));
    }
    lines.push(this.hr(w), this.center(sector === 'BAR' ? 'BAR' : 'COZINHA', w), '', '');
    return lines.join('\n');
  }

  private digitalReceiptContent(order: Order, restaurantName: string, paper: 58 | 80) {
    const width = paper === 58 ? 30 : 46;
    const amount = (cents: number | undefined, legacy: number | undefined) => cents ?? Math.round((legacy ?? 0) * 100);
    const paymentLabels: Record<string, string> = { PIX: 'Pix', CASH: 'Dinheiro', CREDIT_CARD: 'Cartão de crédito', DEBIT_CARD: 'Cartão de débito' };
    const lines = [
      this.center(restaurantName, width),
      this.center('COMPROVANTE DO PEDIDO', width),
      this.hr(width),
      ...this.wrap(`Pedido: ${order.orderNumber ?? ''}`, width),
      ...this.wrap(`Cliente: ${order.customerName}`, width),
      `Modalidade: ${order.fulfillment === 'DELIVERY' ? 'Entrega' : 'Retirada'}`,
      ...this.wrap(`Pagamento: ${paymentLabels[order.paymentMethod] ?? order.paymentMethod}`, width),
    ];
    if (order.status === 'CANCELLED') lines.push('Pedido cancelado');
    if (order.status === 'REJECTED') lines.push('Pedido recusado');
    lines.push(this.hr(width));
    for (const item of order.items ?? []) {
      lines.push(...this.wrap(`${item.quantity}x ${item.productName}`, width));
      for (const addon of item.addons ?? []) lines.push(...this.wrap(`+ ${addon.name}`, width));
    }

    const discountCents = amount(order.discountCents, order.discount);
    lines.push(
      this.hr(width),
      ...this.itemLine('Subtotal', this.money(amount(order.subtotalCents, order.subtotal)), width),
      ...this.itemLine('Taxa de entrega', this.money(amount(order.deliveryFeeCents, order.deliveryFee)), width),
    );
    if (discountCents > 0) lines.push(...this.itemLine('Desconto', `-${this.money(discountCents)}`, width));
    if (order.customerServiceFeeCents > 0) lines.push(...this.itemLine('Taxa de serviço Menu Flow', this.money(order.customerServiceFeeCents), width));
    if (order.developmentFeeCents && order.developmentFeeCents > 0) lines.push(...this.itemLine('Taxa de desenvolvimento', this.money(order.developmentFeeCents), width));
    lines.push(this.hr(width), ...this.itemLine('Total do pedido', this.money(amount(order.totalCents, order.total)), width));
    if (order.needsChange && order.changeForCents !== undefined) lines.push(...this.itemLine('Troco para', this.money(order.changeForCents), width));
    if (order.needsChange && order.expectedChangeCents !== undefined) lines.push(...this.itemLine('Troco', this.money(order.expectedChangeCents), width));
    lines.push(this.hr(width), this.center('Sem valor fiscal', width), '', '');
    return lines.map((line) => line.replace(/\p{Cc}/gu, ' ')).join('\n');
  }

  private async billContent(rid: Types.ObjectId, session: any, paper: 58 | 80) {
    const [restaurant, tables, orders, waiter] = await Promise.all([
      this.restaurants.findById(rid).select('name tradeName').lean(),
      this.tables.find({ _id: { $in: session.tableIds || [] } }).select('name').lean(),
      this.orders.find({ restaurantId: rid, tableSessionId: session._id, status: { $nin: ['REJECTED', 'CANCELLED'] } }).sort({ createdAt: 1 }).lean(),
      session.waiterId ? this.users.findById(session.waiterId).select('name').lean() : null,
    ]);
    const w = paper === 58 ? 30 : 46;
    const lines: string[] = [];
    lines.push(this.center(restaurant?.tradeName || restaurant?.name || 'MENU FLOW', w));
    lines.push(this.center('PRE-CONTA', w), this.hr(w));
    lines.push(`Mesa: ${tables.map((t) => t.name).join(' + ') || 'Mesa'}`);
    if (waiter?.name) lines.push(`Garcom: ${waiter.name}`);
    if (session.peopleCount) lines.push(`Pessoas: ${session.peopleCount}`);
    lines.push(this.hr(w));
    for (const order of orders) {
      for (const item of order.items || []) {
        const total = Number(item.quantity || 0) * (Number(item.unitPriceCents || 0) + (item.addons || []).reduce((sum: number, addon: any) => sum + Number(addon.priceCents || 0), 0));
        lines.push(...this.itemLine(`${item.quantity}x ${item.productName}`, this.money(total), w));
        for (const addon of item.addons || []) lines.push(...this.wrap(`  + ${addon.name}`, w));
      }
    }
    lines.push(this.hr(w));
    lines.push(...this.itemLine('Subtotal', this.money(session.subtotalCents), w));
    if (session.serviceFeeCents) lines.push(...this.itemLine(`Servico ${session.serviceFeePercent}%`, this.money(session.serviceFeeCents), w));
    if (session.discountCents) lines.push(...this.itemLine('Desconto', `-${this.money(session.discountCents)}`, w));
    lines.push(this.hr(w));
    lines.push(...this.itemLine('TOTAL', this.money(session.totalCents), w));
    if (session.paidCents) lines.push(...this.itemLine('Pago', this.money(session.paidCents), w));
    lines.push(...this.itemLine('Saldo', this.money(session.balanceCents), w));
    lines.push(this.hr(w), this.center('Esta nao e uma nota fiscal.', w), this.center('MENU FLOW', w), '', '');
    return lines.join('\n');
  }

  private publicSettings(setting: any) {
    return {
      printerEnabled: setting?.printerEnabled ?? false,
      printerAutoKitchen: setting?.printerAutoKitchen ?? true,
      printerAutoBar: setting?.printerAutoBar ?? true,
      printerAutoBill: setting?.printerAutoBill ?? false,
      printerAutoCashOpen: setting?.printerAutoCashOpen ?? false,
      printerAutoCashSupply: setting?.printerAutoCashSupply ?? false,
      printerAutoCashWithdrawal: setting?.printerAutoCashWithdrawal ?? false,
      printerAutoCashClose: setting?.printerAutoCashClose ?? false,
      printerPaperWidth: setting?.printerPaperWidth ?? 80,
      printerTokenLast4: setting?.printerTokenLast4 ?? null,
      printerLastSeenAt: setting?.printerLastSeenAt ?? null,
      printerDeviceName: setting?.printerDeviceName ?? null,
      connected: Boolean(setting?.printerLastSeenAt && Date.now() - new Date(setting.printerLastSeenAt).getTime() < 60_000),
    };
  }

  private async authenticateAgent(token?: string) {
    if (!token?.startsWith('mfpr_')) throw new UnauthorizedException('Token do Menu Flow Printer ausente ou inválido.');
    const hash = this.hashToken(token);
    const setting = await this.settings.findOne({ printerTokenHash: hash, printerEnabled: true }).lean();
    if (!setting) throw new UnauthorizedException('Menu Flow Printer não autorizado. Gere uma nova chave no painel.');
    if (!await this.restaurants.exists({ _id: setting.restaurantId, blocked: false })) throw new UnauthorizedException('Estabelecimento indisponível.');
    return setting;
  }

  private hashToken(token: string) { return createHash('sha256').update(token).digest('hex'); }
  private rid(actor: PrinterActor) { return this.oid(actor.restaurantId, 'Estabelecimento inválido.'); }
  private oid(value: string, message: string) { if (!Types.ObjectId.isValid(value)) throw new BadRequestException(message); return new Types.ObjectId(value); }
  private assertOwner(actor: PrinterActor) { if (actor.role !== Role.RESTAURANT_ADMIN) throw new ForbiddenException('Somente o lojista pode alterar as configurações do Menu Flow Printer.'); }
  private async assertView(actor: PrinterActor) { if (actor.role === Role.RESTAURANT_ADMIN) return; const employee = await this.users.findOne({ _id: this.oid(actor.sub, 'Usuário inválido.'), restaurantId: this.rid(actor), role: Role.EMPLOYEE, active: true, deletedAt: null }).select('permissions employeePosition').lean(); const implied = ['KITCHEN','BAR','CASHIER','MANAGER'].includes(employee?.employeePosition ?? ''); if (!employee || (!(employee.permissions ?? []).includes('TABLES_VIEW') && !implied)) throw new ForbiddenException('Sem acesso à operação do salão.'); }
  private async assertPrint(actor: PrinterActor) { if (actor.role === Role.RESTAURANT_ADMIN) return; const employee = await this.users.findOne({ _id: this.oid(actor.sub, 'Usuário inválido.'), restaurantId: this.rid(actor), role: Role.EMPLOYEE, active: true, deletedAt: null }).select('permissions employeePosition').lean(); const implied = ['KITCHEN','BAR','CASHIER','MANAGER'].includes(employee?.employeePosition ?? ''); if (!employee || (!(employee.permissions ?? []).includes('TABLES_PRINT') && !implied)) throw new ForbiddenException('Seu usuário não possui permissão para imprimir.'); }
  private money(cents: number) { return `R$ ${(Number(cents || 0) / 100).toFixed(2).replace('.', ',')}`; }
  private hr(w: number) { return '-'.repeat(w); }
  private center(value: string, w: number) { const clean = value.slice(0, w); const left = Math.max(0, Math.floor((w - clean.length) / 2)); return `${' '.repeat(left)}${clean}`; }
  private wrap(value: string, w: number) { const words = String(value).trim().split(/\s+/); const lines: string[] = []; let line = ''; for (const word of words) { if (!line) line = word; else if (`${line} ${word}`.length <= w) line += ` ${word}`; else { lines.push(line); line = word; } } if (line) lines.push(line); return lines.length ? lines : ['']; }
  private itemLine(label: string, value: string, w: number) { const maxLabel = Math.max(8, w - value.length - 1); const labels = this.wrap(label, maxLabel); const result = labels.slice(0, -1); const last = labels.at(-1) || ''; result.push(`${last}${' '.repeat(Math.max(1, w - last.length - value.length))}${value}`); return result; }
}
