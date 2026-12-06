const assert = require('node:assert/strict');
const test = require('node:test');
const { BillingService } = require('../dist/billing/billing.service');

function billingWithPlan(plan) {
  const billing = Object.create(BillingService.prototype);
  billing.plans = {
    findOne(filter) {
      assert.deepEqual(filter, { isDefault: true, active: true, 'tiers.minRevenueCents': { $exists: true } });
      return {
        select(fields) {
          assert.equal(fields, 'tiers -_id');
          return { lean: async () => plan };
        },
      };
    },
  };
  return billing;
}

test('public pricing reads the current default tiers without exposing internal fields or seeding', async () => {
  const first = { minRevenueCents: 0, maxRevenueCents: 100000, amountCents: 4900 };
  const second = { minRevenueCents: 100001, maxRevenueCents: null, amountCents: 7500 };
  const service = billingWithPlan({ name: 'Internal name', tiers: [{ ...second, minOrders: 0 }, first] });
  assert.deepEqual(await service.publicDefaultPlan(), { tiers: [first, second] });
});

test('public pricing is empty if the current default plan is missing or invalid', async () => {
  assert.deepEqual(await billingWithPlan(null).publicDefaultPlan(), { tiers: [] });
  const invalid = { tiers: [{ minRevenueCents: 100, maxRevenueCents: null, amountCents: 6000 }] };
  assert.deepEqual(await billingWithPlan(invalid).publicDefaultPlan(), { tiers: [] });
});
