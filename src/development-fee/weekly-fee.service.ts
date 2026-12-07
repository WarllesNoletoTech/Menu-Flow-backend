import { BadRequestException, ConflictException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Order, PlatformBillingSettings, Restaurant } from '../common/schemas';
import { WeeklyFee } from './weekly-fee.schema';
import { feeWeek, weeklyStatus } from './weekly-fee.logic';
import { DevelopmentFeeService } from './development-fee.service';
import { renderBillingReportPdf } from '../billing/billing-pdf';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

@Injectable()
export class WeeklyFeeService implements OnModuleInit {
  constructor(@InjectModel(WeeklyFee.name) private weeks: Model<WeeklyFee>, @InjectModel(Order.name) private orders: Model<Order>, @InjectModel(Restaurant.name) private restaurants: Model<Restaurant>, @InjectModel(PlatformBillingSettings.name) private payment: Model<PlatformBillingSettings>, private fees: DevelopmentFeeService) {}
  async onModuleInit() { await this.weeks.init(); }
  private oid(id: string) { if (!/^[a-f0-9]{24}$/i.test(id || '')) throw new BadRequestException('Identificador inválido.'); return new Types.ObjectId(id); }
  private scope(rid?: string) { return rid ? { restaurantId: this.oid(rid) } : {}; }
  private present(row: any) { return { ...row, status: weeklyStatus(row.end, row.due, row.paidAt) }; }
  async list(rid?: string, page = 1, week?: string) {
    const filter = { ...this.scope(rid), ...(week ? { week } : {}) };
    if (!Number.isInteger(page) || page < 1 || page > 10000 || (week && !/^\d{4}-\d{2}-\d{2}$/.test(week))) throw new BadRequestException('Filtro inválido.');
    const [rows, count, settings, amountCents, pending, current, summary] = await Promise.all([
      this.weeks.find(filter).select('-entries').sort({ week: -1, _id: -1 }).skip((page - 1) * 25).limit(25).populate('restaurantId', 'name tradeName city state whatsapp orderWhatsapp').lean(),
      this.weeks.countDocuments(filter), this.payment.findOne({ key: 'global' }).select('pixReceiverName pixKey').lean(), this.fees.getAmountCents(),
      this.orders.find({ ...this.scope(rid), status: 'COMPLETED', developmentFeeCents: { $gt: 0 }, developmentFeeReceivedAt: null }).select('restaurantId orderNumber completedAt developmentFeeCents totalCents').sort({ completedAt: 1 }).limit(100).populate('restaurantId', 'name tradeName').lean(),
      this.weeks.aggregate([{ $match: { ...this.scope(rid), week: feeWeek().week } }, { $group: { _id: null, amountCents: { $sum: '$amountCents' }, orderCount: { $sum: '$orderCount' } } }]),
      this.weeks.aggregate([{ $match: this.scope(rid) }, { $group: { _id: { $cond: [{ $ifNull: ['$paidAt', false] }, 'paid', { $cond: [{ $lt: ['$due', new Date()] }, 'overdue', { $cond: [{ $lte: ['$end', new Date()] }, 'pending', 'open'] }] }] }, amountCents: { $sum: '$amountCents' } } }]),
    ]);
    return { rows: rows.map(x => this.present(x)), count, page, current: current[0] || { amountCents: 0, orderCount: 0 }, pending, amountCents, payment: settings, summary };
  }
  async detail(id: string, rid?: string) {
    const row = await this.weeks.findOne({ _id: this.oid(id), ...this.scope(rid) }).populate('restaurantId', 'name tradeName city state cnpj whatsapp orderWhatsapp').lean();
    if (!row) throw new NotFoundException('Repasse não encontrado.'); return this.present(row);
  }
  /** Payment method is only a configuration in Menu Flow, not evidence of payment. Explicit attestation is required. */
  async record(orderId: string, actorId: string, rid: string | undefined, refund: boolean, note: string) {
    const id = this.oid(orderId); const actor = this.oid(actorId);
    if (refund && !note.trim()) throw new BadRequestException('Informe o motivo do estorno integral da taxa.');
    const session = await this.orders.db.startSession();
    try {
      await session.withTransaction(async () => {
        const order = await this.orders.findOne({ _id: id, ...this.scope(rid) }).session(session).lean();
        if (!order) throw new NotFoundException('Pedido não encontrado.');
        if (!Number.isSafeInteger(order.developmentFeeCents) || order.developmentFeeCents <= 0) throw new BadRequestException('Pedido sem taxa de desenvolvimento.');
        if (refund ? Boolean(order.developmentFeeRefundedAt) : Boolean(order.developmentFeeReceivedAt)) return;
        if (refund ? !order.developmentFeeReceivedAt : order.status !== 'COMPLETED') throw new BadRequestException(refund ? 'Confirme o recebimento antes de registrar o estorno.' : 'Somente pedidos concluídos podem ser confirmados.');
        const now = new Date(); const w = feeWeek(now); const amount = order.developmentFeeCents * (refund ? -1 : 1);
        const entry = { orderId: id, orderNumber: order.orderNumber || id.toString(), kind: refund ? 'REFUND' : 'RECEIPT', amountCents: amount, orderTotalCents: order.totalCents, fulfillment: order.fulfillment, recordedAt: now, actorId: actor, note: note.trim().slice(0, 500) };
        const field = refund ? 'developmentFeeRefundedAt' : 'developmentFeeReceivedAt';
        const claimed = await this.orders.updateOne({ _id: id, restaurantId: order.restaurantId, [field]: null }, { $set: { [field]: now } }, { session });
        if (!claimed.modifiedCount) throw new ConflictException('O pedido já foi processado. Atualize a página.');
        await this.weeks.updateOne({ restaurantId: order.restaurantId, week: w.week, paidAt: null }, { $setOnInsert: { restaurantId: order.restaurantId, week: w.week, start: w.start, end: w.end, due: w.due }, $inc: { amountCents: amount, orderCount: refund ? 0 : 1 }, $push: { entries: entry } }, { upsert: true, session, setDefaultsOnInsert: false });
      });
      return { ok: true };
    } finally { await session.endSession(); }
  }
  async settle(id: string, actor: string, note: string, expectedAmount: number) {
    if (!Number.isSafeInteger(expectedAmount)) throw new BadRequestException("Valor de repasse inválido.");
    if (expectedAmount < 0 && !note.trim()) throw new BadRequestException("Informe a referência da compensação do crédito.");
    const row = await this.weeks.findOneAndUpdate({ _id: this.oid(id), end: { $lte: new Date() }, paidAt: null, amountCents: expectedAmount }, { $set: { paidAt: new Date(), paidBy: this.oid(actor), paymentNote: note.trim().slice(0, 500) } }, { new: true }).lean();
    if (!row) throw new ConflictException('Repasse ainda aberto, já confirmado ou valor alterado. Atualize a tela.');
    return this.present(row);
  }
  async pdf(id: string, rid?: string) {
    const row = await this.detail(id, rid); const payment = await this.payment.findOne({ key: 'global' }).lean();
    let logo: Buffer | undefined; try { logo = readFileSync(join(__dirname, '../billing/assets/menu-flow-pdf-wordmark.png')); } catch { /* renderer has wordmark fallback */ }
    const report = { reportNumber: `TD-${row.week}-${id.slice(-6)}`, periodStart: row.start, periodEnd: new Date(row.end.getTime()-1), generatedAt: new Date(), orderCount: row.orderCount, serviceFeeTotalCents: row.amountCents, includeMonthlyFee: false, monthlyFeeCents: 0, totalCents: row.amountCents, timezone: 'America/Belem', restaurantSnapshot: row.restaurantId as unknown as Record<string, unknown>, paymentSnapshot: payment || undefined, developmentFee: true, dueDate: row.due, settlementStatus: row.status };
    return renderBillingReportPdf(report, row.entries.map((e: any) => ({ orderNumber: e.orderNumber, completedAt: e.recordedAt, fulfillment: e.fulfillment, orderTotalCents: e.orderTotalCents, feeCents: e.amountCents })), logo);
  }
}
