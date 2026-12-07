/** Belém has a fixed UTC-03 offset in the contemporary billing period. */
export function feeWeek(now = new Date()) {
  const local = new Date(now.getTime() - 3 * 3600000);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const startLocal = midnight - ((local.getUTCDay() + 5) % 7) * 86400000;
  const start = new Date(startLocal + 3 * 3600000);
  const end = new Date(start.getTime() + 7 * 86400000);
  return { week: new Date(startLocal).toISOString().slice(0, 10), start, end, due: new Date(end.getTime() + 86400000 - 1) };
}
export function weeklyStatus(end: Date, due: Date, paidAt?: Date, now = new Date()) {
  return paidAt ? 'PAID' : now < end ? 'OPEN' : now > due ? 'OVERDUE' : 'PENDING';
}

/** Automatic invoicing never implies that the customer or merchant has paid. */
export function previousFeeWeek(now = new Date()) {
  return feeWeek(new Date(feeWeek(now).start.getTime() - 1));
}
export function accrualWeek(completedAt: Date, now: Date, originalSettled: boolean) {
  return originalSettled ? feeWeek(now) : feeWeek(completedAt);
}
