const { test } = require('node:test');
const assert = require('node:assert/strict');
const { missingMonthlyPeriods } = require('../dist/billing/monthly-reconciliation');
const { applyTableTotals, billableSubtotal } = require('../dist/common/table-totals');

test('recovery enumerates multiple missing competencies, across years, without duplicates', () => {
  assert.deepEqual(missingMonthlyPeriods('2025-11', '2026-02', new Set(['2025-12', '2026-02'])), ['2025-11', '2026-01']);
  assert.deepEqual(missingMonthlyPeriods('2026-03', '2026-02', new Set()), []);
});
test('recovery excludes the open month and handles an already complete history', () => {
  assert.deepEqual(missingMonthlyPeriods('2026-10', '2026-11', new Set(['2026-10', '2026-11'])), []);
  assert.deepEqual(missingMonthlyPeriods('2026-99', '2026-11', new Set()), []);
});
test('table totals omit cancelled, rejected and unapproved QR orders and preserve paid values', () => {
  const session = { serviceFeePercent: 10, discountCents: 350, payments: [{ amountCents: 1000 }] };
  applyTableTotals(session, billableSubtotal([{ status: 'DELIVERED_TO_TABLE', totalCents: 3500 }, { status: 'CANCELLED', totalCents: 3500 }, { status: 'REJECTED', totalCents: 500 }, { status: 'PENDING_TABLE_APPROVAL', totalCents: 1000 }]));
  assert.equal(session.totalCents, 3500); assert.equal(session.paidCents, 1000); assert.equal(session.balanceCents, 2500);
});
