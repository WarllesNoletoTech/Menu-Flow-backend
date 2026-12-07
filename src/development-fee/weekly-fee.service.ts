import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Order, PlatformBillingSettings, Restaurant } from '../common/schemas';
import { WeeklyFee } from './weekly-fee.schema';
import { feeWeek, weeklyStatus, accrualWeek } from './weekly-fee.logic';
import { DevelopmentFeeService } from './development-fee.service';
import { renderBillingReportPdf } from '../billing/billing-pdf';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

@Injectable()
export class WeeklyFeeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WeeklyFeeService.name);
  private timer?: ReturnType<typeof setInterval>;
  private startup?: ReturnType<typeof setTimeout>;
  private running = false;
  constructor(@InjectModel(WeeklyFee.name) private weeks: Model<WeeklyFee>, @InjectModel(Order.name) private orders: Model<Order>, @InjectModel(Restaurant.name) private restaurants: Model<Restaurant>, @InjectModel(PlatformBillingSettings.name) private payment: Model<PlatformBillingSettings>, private fees: DevelopmentFeeService) {}
  async onModuleInit() {
    await this.weeks.init();
    if (process.env.BILLING_AUTOMATION_ENABLED === 'false') return;
    const run = () => { void this.closeWeeks().catch(() => this.logger.error('Falha ao apurar taxas semanais. Nova tentativa no próximo ciclo.')); };
    this.startup = setTimeout(run, 15000);
    this.startup.unref?.();
    this.timer = setInterval(run, 5 * 60 * 1000);
    this.timer.unref?.();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); if (this.startup) clearTimeout(this.startup); }
  private unaccounted(cutoff: Date) {
    return { status: 'COMPLETED', developmentFeeCents: { $gt: 0 }, developmentFeeReceivedAt: null, developmentFeeAccountedAt: null, completedAt: { $gte: new Date(0), $lt: cutoff } };
  }
  async closeWeeks(maxBatches = 5, batchSize = 100) {
    if (this.running) return { busy: true, processed: 0 };
    this.running = true;
    let processed = 0;
    try {
      const cutoff = feeWeek().start;
      // Bounded batches keep the HTTP worker responsive; the next run resumes the backlog.
      for (let batch = 0; batch < maxBatches; batch++) {
        const rows = await this.orders.find(this.unaccounted(cutoff)).select('_id').sort({ completedAt: 1, _id: 1 }).limit(batchSize).lean();
        if (!rows.length) break;
        for (const order of rows) {
          try {
            await this.record(String(order._id), undefined, undefined, false, '', true);
            processed++;
          } catch (error) {
            // A concurrent dyno may have processed this order. Do not stop an entire batch.
            if (!(error instanceof ConflictException) && (error as {code?: number}).code !== 11000) throw error;
          }
        }
        if (rows.length < batchSize) break;
      }
      return { busy: false, processed };
    } finally { this.running = false; }
  }
  private oid(id: string) { if (!/^[a-f0-9]{24}$/i.test(id || '')) throw new BadRequestException('Identificador inválido.'); return new Types.ObjectId(id); }
  private scope(rid?: string) { return rid ? { restaurantId: this.oid(rid) } : {}; }
  private present<T extends { end: Date; due: Date; paidAt?: Date }>(row: T, now = new Date()) { return { ...row, status: weeklyStatus(row.end, row.due, row.paidAt, now) }; }
  async list(rid?: string, page = 1, week?: string, status?: string) {
    const now = new Date();
    const currentWeek = feeWeek(now);
    const period = { ...this.scope(rid), ...(week ? { week } : {}) };
    const statusFilters: Record<string, object> = { OPEN: { paidAt: null, end: { $gt: now } }, PENDING: { paidAt: null, end: { $lte: now }, due: { $gte: now } }, OVERDUE: { paidAt: null, due: { $lt: now } }, PAID: { paidAt: { $ne: null } } };
    if (status && !Object.prototype.hasOwnProperty.call(statusFilters, status)) throw new BadRequestException('Situação inválida.');
    const filter = { ...period, ...(status ? statusFilters[status] : {}) };
    if (!Number.isInteger(page) || page < 1 || page > 10000 || (week && !/^\d{4}-\d{2}-\d{2}$/.test(week))) throw new BadRequestException('Filtro inválido.');
    const [rows, count, settings, amountCents, pending, current, summary, preview] = await Promise.all([
      this.weeks.find(filter).select('-entries').sort({ week: -1, _id: -1 }).skip((page - 1) * 25).limit(25).populate('restaurantId', 'name tradeName city state whatsapp orderWhatsapp').lean(),
      this.weeks.countDocuments(filter), this.payment.findOne({ key: 'global' }).select('pixReceiverName pixKey').lean(), this.fees.getAmountCents(),
      this.orders.countDocuments({ ...this.scope(rid), ...this.unaccounted(currentWeek.start) }),
      this.weeks.aggregate([{ $match: { ...this.scope(rid), week: currentWeek.week } }, { $group: { _id: null, amountCents: { $sum: '$amountCents' }, orderCount: { $sum: '$orderCount' } } }]),
      this.weeks.aggregate([{ $match: period }, { $group: { _id: { $cond: [{ $ifNull: ['$paidAt', false] }, 'paid', { $cond: [{ $lt: ['$due', now] }, 'overdue', { $cond: [{ $lte: ['$end', now] }, 'pending', 'open'] }] }] }, amountCents: { $sum: '$amountCents' } } }]),
      this.orders.aggregate([{ $match: { ...this.scope(rid), ...this.unaccounted(currentWeek.end), completedAt: { $gte: currentWeek.start, $lt: currentWeek.end } } }, { $group: { _id: null, amountCents: { $sum: '$developmentFeeCents' }, orderCount: { $sum: 1 } } }]),
    ]);
    return { rows: rows.map(x => this.present(x, now)), count, page, current: { amountCents: (current[0]?.amountCents || 0) + (preview[0]?.amountCents || 0), orderCount: (current[0]?.orderCount || 0) + (preview[0]?.orderCount || 0) }, pendingCount: pending, amountCents, payment: settings, summary };
  }
  async detail(id: string, rid?: string) {
    const row = await this.weeks.findOne({ _id: this.oid(id), ...this.scope(rid) }).populate('restaurantId', 'name tradeName city state cnpj whatsapp orderWhatsapp').lean();
    if (!row) throw new NotFoundException('Repasse não encontrado.'); return this.present(row);
  }
  /** Accrual records the fee liability; receipt and settlement are distinct events. */
  async record(orderId: string, actorId: string | undefined, rid: string | undefined, refund: boolean, note: string, automatic = false) {
    const id = this.oid(orderId); const actor = actorId ? this.oid(actorId) : undefined;
    if (refund && !note.trim()) throw new BadRequestException('Informe o motivo do estorno integral da taxa.');
    const session = await this.orders.db.startSession();
    try {
      await session.withTransaction(async () => {
        const order = await this.orders.findOne({ _id: id, ...this.scope(rid) }).session(session).lean();
        if (!order) throw new NotFoundException('Pedido não encontrado.');
        if (!Number.isSafeInteger(order.developmentFeeCents) || order.developmentFeeCents <= 0) throw new BadRequestException('Pedido sem taxa de desenvolvimento.');
        if (refund ? Boolean(order.developmentFeeRefundedAt) : Boolean(order.developmentFeeReceivedAt)) return;
        if (automatic && (order.developmentFeeAccountedAt || order.status !== 'COMPLETED' || !order.completedAt || order.completedAt >= feeWeek().start)) return;
        if (refund ? !order.developmentFeeReceivedAt && !order.developmentFeeAccountedAt : order.status !== 'COMPLETED') throw new BadRequestException(refund ? 'Taxa ainda não apurada.' : 'Somente pedidos concluídos podem ser confirmados.');
        const now = new Date();
        // A legacy receipt confirmation after accrual must not add the same fee twice.
        if (!automatic && !refund && order.developmentFeeAccountedAt) {
          await this.orders.updateOne({ _id: id, restaurantId: order.restaurantId, developmentFeeReceivedAt: null }, { $set: { developmentFeeReceivedAt: now } }, { session });
          return;
        }
        const completion = order.completedAt || now;
        const original = feeWeek(completion);
        const settled = !refund && Boolean(await this.weeks.exists({ restaurantId: order.restaurantId, week: original.week, paidAt: { $ne: null } }).session(session));
        const w = refund ? feeWeek(now) : accrualWeek(completion, now, settled);
        const amount = order.developmentFeeCents * (refund ? -1 : 1);
        const entry = { orderId: id, orderNumber: order.orderNumber || id.toString(), kind: refund ? 'REFUND' : automatic ? 'ACCRUAL' : 'RECEIPT', amountCents: amount, orderTotalCents: order.totalCents, fulfillment: order.fulfillment, recordedAt: now, completedAt: completion, ...(actor ? { actorId: actor } : {}), note: note.trim().slice(0, 500) || (automatic ? (settled ? 'Ajuste de semana já liquidada' : 'Apuração automática por conclusão') : '') };
        const field = refund ? 'developmentFeeRefundedAt' : automatic ? 'developmentFeeAccountedAt' : 'developmentFeeReceivedAt';
        const claim = { _id: id, restaurantId: order.restaurantId, [field]: null, ...(!refund ? { developmentFeeAccountedAt: null, developmentFeeReceivedAt: null, status: 'COMPLETED' } : {}) };
        const claimed = await this.orders.updateOne(claim, { $set: { [field]: now } }, { session });
        if (!claimed.modifiedCount) throw new ConflictException('O pedido já foi processado. Atualize a página.');
        await this.weeks.updateOne({ restaurantId: order.restaurantId, week: w.week, paidAt: null }, { $setOnInsert: { restaurantId: order.restaurantId, week: w.week, start: w.start, end: w.end, due: w.due }, $inc: { amountCents: amount, orderCount: refund ? 0 : 1 }, $push: { entries: entry } }, { upsert: true, session, setDefaultsOnInsert: false });
      });
      return { ok: true };
    } finally { await session.endSession(); }
  }
  async settle(id: string, actor: string, note: string, expectedAmount: number) {
    if (!Number.isSafeInteger(expectedAmount)) throw new BadRequestException("Valor de repasse inválido.");
    if (expectedAmount < 0 && !note.trim()) throw new BadRequestException("Informe a referência da compensação do crédito.");
    const target = await this.weeks.findById(this.oid(id)).select('restaurantId start end').lean();
    if (target && await this.orders.exists({ restaurantId: target.restaurantId, ...this.unaccounted(target.end), completedAt: { $gte: target.start, $lt: target.end } })) throw new ConflictException('Ainda existem pedidos aguardando apuração nesta semana. Atualize após o fechamento.');
    const row = await this.weeks.findOneAndUpdate({ _id: this.oid(id), end: { $lte: new Date() }, paidAt: null, amountCents: expectedAmount }, { $set: { paidAt: new Date(), paidBy: this.oid(actor), paymentNote: note.trim().slice(0, 500) } }, { new: true }).lean();
    if (!row) throw new ConflictException('Repasse ainda aberto, já confirmado ou valor alterado. Atualize a tela.');
    return this.present(row);
  }
  async pdf(id: string, rid?: string) {
    const row = await this.detail(id, rid); const payment = await this.payment.findOne({ key: 'global' }).lean();
    let logo: Buffer | undefined; try { logo = readFileSync(join(__dirname, '../billing/assets/menu-flow-pdf-wordmark.png')); } catch { /* renderer has wordmark fallback */ }
    const report = { reportNumber: `TD-${row.week}-${id.slice(-6)}`, periodStart: row.start, periodEnd: new Date(row.end.getTime()-1), generatedAt: new Date(), orderCount: row.orderCount, serviceFeeTotalCents: row.amountCents, includeMonthlyFee: false, monthlyFeeCents: 0, totalCents: row.amountCents, timezone: 'America/Belem', restaurantSnapshot: row.restaurantId as unknown as Record<string, unknown>, paymentSnapshot: payment || undefined, developmentFee: true, dueDate: row.due, settlementStatus: row.status };
    return renderBillingReportPdf(report, row.entries.map((e: import('./weekly-fee.schema').WeeklyFeeEntry) => ({ orderNumber: e.orderNumber, completedAt: e.completedAt || e.recordedAt, fulfillment: e.fulfillment, orderTotalCents: e.orderTotalCents, feeCents: e.amountCents })), logo);
  }
}
