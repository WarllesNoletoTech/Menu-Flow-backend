const test = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const { BillingService } = require('../dist/billing/billing.service');

const query = (value) => ({ populate() { return this; }, select() { return this; }, lean: async () => value });
const defaultPlan = {
  _id: new Types.ObjectId(),
  name: 'Plano padrão',
  dueDay: 5,
  tiers: [{ minRevenueCents: 0, maxRevenueCents: null, amountCents: 4990 }],
};

function harness(plan, mode, orderRows = [
  { subtotalCents: 1200, discountCents: 200, deliveryFeeCents: 500, developmentFeeCents: 100, totalCents: 1600 },
]) {
  const restaurantId = new Types.ObjectId();
  const filters = [];
  const assignedPlans = [];
  const restaurant = { _id: restaurantId, name: 'Teste', timezone: 'America/Sao_Paulo', billingPlanId: plan, billingPlanMode: mode };
  const plans = {
    async findOne(filter) {
      assert.deepEqual(filter, { isDefault: true, active: true, 'tiers.minRevenueCents': { $exists: true } });
      return defaultPlan;
    },
  };
  const restaurants = {
    findById(id) {
      assert.ok(id instanceof Types.ObjectId && id.equals(restaurantId));
      return query(restaurant);
    },
    async updateOne(filter, update) {
      assert.ok(filter._id instanceof Types.ObjectId && filter._id.equals(restaurantId));
      assignedPlans.push(update.$set.billingPlanId);
    },
  };
  const orders = {
    find(filter) {
      filters.push(filter);
      return query(orderRows);
    },
  };
  const tableSessions = { find: () => query([]) };
  const service = new BillingService(plans, {}, {}, {}, {}, {}, restaurants, orders, tableSessions);
  return { service, restaurantId, filters, assignedPlans };
}

test('conta a venda concluída e aplica o plano padrão quando o estabelecimento não tem plano', async () => {
  const { service, restaurantId, filters, assignedPlans } = harness();
  const value = await service.estimateRestaurant(restaurantId.toHexString(), '2026-09');
  assert.equal(value.completedOrderCount, 1);
  assert.equal(value.revenueCents, 1000);
  assert.deepEqual(value.plan, { id: defaultPlan._id, name: defaultPlan.name });
  assert.equal(value.amountCents, 4990);
  assert.deepEqual(assignedPlans, []);
  const [filter] = filters;
  assert.ok(filter.restaurantId instanceof Types.ObjectId && filter.restaurantId.equals(restaurantId));
  assert.equal(filter.status, 'COMPLETED');
  assert.deepEqual(filter.fulfillment, { $ne: 'TABLE' });
  assert.deepEqual(filter.completedAt, { $gte: new Date('2026-09-01T03:00:00.000Z'), $lte: new Date('2026-10-01T02:59:59.999Z') });
});

test('seleciona a faixa do plano atribuído pelo valor dos produtos menos descontos', async () => {
  const plan = {
    _id: new Types.ObjectId(),
    name: 'Essencial',
    tiers: [
      { minRevenueCents: 0, maxRevenueCents: 1000, amountCents: 4900 },
      { minRevenueCents: 1001, maxRevenueCents: null, amountCents: 9900 },
    ],
  };
  const { service, restaurantId, assignedPlans } = harness(plan, "CUSTOM");
  const value = await service.estimateRestaurant(restaurantId.toHexString(), '2026-09');
  assert.equal(value.completedOrderCount, 1);
  assert.equal(value.revenueCents, 1000);
  assert.deepEqual(value.plan, { id: plan._id, name: plan.name });
  assert.deepEqual(value.tier, plan.tiers[0]);
  assert.equal(value.amountCents, 4900);
  assert.deepEqual(assignedPlans, []);
});

test('vínculo legado não congela a mensalidade em um modelo anterior', async () => {
  const old = {...defaultPlan, _id:new Types.ObjectId(),name:'Antigo',tiers:[{minRevenueCents:0,maxRevenueCents:null,amountCents:9900}]};
  const {service,restaurantId,assignedPlans} = harness(old);
  const estimate = await service.estimateRestaurant(restaurantId.toHexString(),'2026-09');
  assert.equal(estimate.amountCents,4990);
  assert.deepEqual(estimate.availableTiers,defaultPlan.tiers);
  assert.deepEqual(assignedPlans,[]);
});

test('faturamento da mensalidade converte campos legados e respeita valores em centavos', async () => {
  const { service, restaurantId } = harness(undefined, undefined, [
    { subtotal: 80.01, discount: 5.05, deliveryFee: 9, total: 83.96 },
    { subtotal: 100, subtotalCents: 1500, discount: 7.99, discountCents: 0 },
    { subtotal: 20, discountCents: 200 },
    { subtotal: 100, subtotalCents: 0 },
  ]);
  const value = await service.estimateRestaurant(restaurantId.toHexString(), '2026-09');
  assert.equal(value.completedOrderCount, 4);
  assert.equal(value.revenueCents, 7496 + 1500 + 1800);
});
