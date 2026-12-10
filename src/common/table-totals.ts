import type { Order, TableSession } from './schemas';

export const nonBillableStatuses = ['REJECTED', 'CANCELLED', 'PENDING_TABLE_APPROVAL'];
export function billableSubtotal(orders: Array<Pick<Order, 'status' | 'totalCents'>>) {
  return orders.reduce((sum, order) => sum + (nonBillableStatuses.includes(order.status) ? 0 : Number(order.totalCents || 0)), 0);
}
export function applyTableTotals(session: TableSession, subtotalCents: number) {
  const serviceFeeCents = Math.round(subtotalCents * (session.serviceFeePercent || 0) / 100);
  const beforeDiscount = subtotalCents + serviceFeeCents;
  const discountCents = Math.min(Math.max(0, session.discountCents || 0), beforeDiscount);
  const totalCents = beforeDiscount - discountCents;
  const paidCents = (session.payments ?? []).reduce((sum, payment) => sum + Number(payment.amountCents || 0), 0);
  Object.assign(session, { subtotalCents, serviceFeeCents, discountCents, totalCents, paidCents, balanceCents: Math.max(0, totalCents - paidCents) });
}
