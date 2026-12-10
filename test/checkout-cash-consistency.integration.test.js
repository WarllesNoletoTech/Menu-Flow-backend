const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { randomBytes, randomUUID } = require('node:crypto');
const { createConnection, Types } = require('mongoose');
const schemas = require('../dist/common/schemas');
const { CashRegisterService } = require('../dist/cash-register/cash-register.service');
const { TablesService } = require('../dist/tables/tables.service');
const { OrdersService } = require('../dist/orders/orders.service');

const uri = process.env.MERCHANT_OPERATIONS_TEST_MONGODB_URI;

describe('cash register and coupon transaction consistency', { skip: !uri }, () => {
  let connection;
  let models;

  before(async () => {
    connection = createConnection(uri, {
      dbName: `menuflow_checkout_cash_test_${randomUUID().replaceAll('-', '')}`,
      serverSelectionTimeoutMS: 5000,
    });
    await connection.asPromise();
    const names = [
      'CashRegisterShift', 'CashMovement', 'Restaurant', 'User', 'Order',
      'RestaurantTable', 'TableSession', 'TableEvent', 'RestaurantSettings',
      'Product', 'Category', 'Customer', 'Coupon', 'Payment', 'DeliveryZone',
    ];
    models = Object.fromEntries(names.map(name => [name, connection.model(name, schemas[name + 'Schema'])]));
    await Promise.all(Object.values(models).map(model => model.init()));
  });

  after(async () => {
    if (!connection) return;
    try {
      if (connection.readyState === 1) await connection.dropDatabase();
    } finally {
      await connection.close();
    }
  });

  async function cashierFixture() {
    const { CashRegisterShift, CashMovement, Restaurant, User } = models;
    const store = await Restaurant.create({ name: 'Loja de teste', slug: randomUUID() });
    const staff = await User.create({
      name: 'Caixa de teste', email: randomUUID() + '@example.test',
      role: 'RESTAURANT_ADMIN', restaurantId: store._id, passwordHash: 'test-only',
    });
    const actor = { sub: String(staff._id), restaurantId: String(store._id), role: 'RESTAURANT_ADMIN' };
    const cash = new CashRegisterService(CashRegisterShift, CashMovement, Restaurant, User, {
      automaticSettings: async () => ({ enabled: false }),
    });
    const opened = await cash.open(actor, { openingAmountCents: 10_000 });
    return { store, staff, actor, cash, shiftId: opened.shift._id };
  }

  async function tableFixture() {
    const { RestaurantTable, TableSession, TableEvent, Order, User, RestaurantSettings } = models;
    const fixture = await cashierFixture();
    const restaurantId = fixture.store._id;
    const table = await RestaurantTable.create({ restaurantId, number: 1, name: 'Mesa 1', qrToken: randomUUID() });
    const session = await TableSession.create({
      restaurantId, primaryTableId: table._id, tableIds: [table._id], openedBy: fixture.staff._id,
      status: 'AWAITING_PAYMENT', serviceFeePercent: 0, subtotalCents: 3000, totalCents: 3000, balanceCents: 3000,
    });
    await Order.collection.insertOne({
      restaurantId, tableSessionId: session._id, orderNumber: randomUUID(), totalCents: 3000,
      status: 'DELIVERED_TO_TABLE', fulfillment: 'TABLE',
    });
    const tables = new TablesService(RestaurantTable, TableSession, TableEvent, Order, User, RestaurantSettings, {
      updateStatus: async (_restaurantId, orderId, status) => Order.updateOne({ _id: orderId }, { $set: { status } }),
    }, { discardAutoBill: async () => {} }, {}, fixture.cash);
    return { ...fixture, tables, sessionId: String(session._id) };
  }

  test('competing withdrawals cannot spend the same cash', async () => {
    const { actor, cash, shiftId } = await cashierFixture();
    const withdraw = () => cash.withdrawal(actor, { amountCents: 8000 });
    const results = await Promise.allSettled([withdraw(), withdraw()]);

    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.match(results.find(result => result.status === 'rejected').reason.message, /dinheiro esperado/);
    const { summary } = await cash.current(actor);
    assert.equal(summary.withdrawalCents, 8000);
    assert.equal(summary.expectedCashCents, 2000);
    assert.equal(await models.CashMovement.countDocuments({ shiftId, type: 'WITHDRAWAL' }), 1);
  });

  test('closing the register and withdrawing concurrently produce a matching closing balance', async () => {
    const { actor, cash, shiftId } = await cashierFixture();
    const [withdrawal, closing] = await Promise.allSettled([
      cash.withdrawal(actor, { amountCents: 8000 }),
      cash.close(actor, {}),
    ]);
    assert.equal(closing.status, 'fulfilled');
    const totalWithdrawn = withdrawal.status === 'fulfilled' ? 8000 : 0;
    if (!totalWithdrawn) assert.match(withdrawal.reason.message, /Abra o caixa/);
    assert.equal(closing.value.shift.expectedCashCents, 10_000 - totalWithdrawn);
    assert.equal(closing.value.summary.withdrawalCents, totalWithdrawn);
    assert.equal(await models.CashMovement.countDocuments({ shiftId, type: 'WITHDRAWAL' }), totalWithdrawn ? 1 : 0);
  });

  for (const quickClose of [false, true]) {
    test(`cash movement failure rolls back ${quickClose ? 'quick-close' : 'regular'} payments and allows a retry`, async (t) => {
      const { actor, cash, tables, sessionId, shiftId } = await tableFixture();
      const eventFilter = { tableSessionId: new Types.ObjectId(sessionId), action: 'PAYMENT_ADDED' };
      const originalCreate = models.CashMovement.create;
      const create = t.mock.method(models.CashMovement, 'create', function (documents, options) {
        if (documents[0]?.type === 'SALE') throw new Error('simulated cash movement failure');
        return originalCreate.call(this, documents, options);
      });
      const pay = quickClose
        ? () => tables.settleAndClose(actor, sessionId, { method: 'CASH', receivedCents: 5000 })
        : () => tables.addPayment(actor, sessionId, { method: 'PIX', amountCents: 3000 });
      await assert.rejects(pay(), /simulated cash movement failure/);

      const unpaid = await models.TableSession.findById(sessionId).lean();
      assert.equal(unpaid.status, 'AWAITING_PAYMENT');
      assert.equal(unpaid.paidCents, 0);
      assert.equal(unpaid.balanceCents, 3000);
      assert.equal(unpaid.payments.length, 0);
      assert.equal((await cash.current(actor)).summary.salesCents, 0);
      assert.equal(await models.TableEvent.countDocuments(eventFilter), 0);

      create.mock.restore();
      const paid = await pay();
      assert.equal(paid.status, quickClose ? 'CLOSED' : 'AWAITING_PAYMENT');
      assert.equal(paid.paidCents, 3000);
      assert.equal(paid.balanceCents, 0);
      assert.equal(paid.payments.length, 1);
      if (quickClose) {
        assert.equal(paid.payments[0].receivedCents, 5000);
        assert.equal(paid.payments[0].changeCents, 2000);
      }
      assert.equal((await cash.current(actor)).summary.salesCents, 3000);
      assert.equal(await models.CashMovement.countDocuments({ shiftId, type: 'SALE' }), 1);
      assert.equal(await models.TableEvent.countDocuments(eventFilter), 1);
    });
  }

  test('concurrent partial payments use the latest balance and count each sale once', async () => {
    const { actor, cash, tables, sessionId, shiftId } = await tableFixture();
    const pay = () => tables.addPayment(actor, sessionId, { method: 'PIX', amountCents: 1500 });
    await Promise.all([pay(), pay()]);
    const paid = await tables.session(actor, sessionId);
    assert.equal(paid.paidCents, 3000);
    assert.equal(paid.balanceCents, 0);
    assert.equal(paid.payments.length, 2);
    assert.equal((await cash.current(actor)).summary.pixSalesCents, 3000);
    assert.equal(await models.CashMovement.countDocuments({ shiftId, type: 'SALE' }), 2);
    await assert.rejects(pay(), /não tem saldo/);
  });

  test('refreshing the table cannot overwrite a payment made during recalculation', { timeout: 15_000 }, async (t) => {
    const { actor, cash, tables, sessionId } = await tableFixture();
    await models.Order.updateOne({ tableSessionId: new Types.ObjectId(sessionId) }, { $set: { totalCents: 4000 } });
    const entered = Promise.withResolvers();
    const proceed = Promise.withResolvers();
    const calculate = tables.calculateTotals.bind(tables);
    let firstRead = true;
    t.mock.method(tables, 'calculateTotals', async (session, mongoSession) => {
      await calculate(session, mongoSession);
      if (!mongoSession && firstRead) {
        firstRead = false;
        entered.resolve();
        await proceed.promise;
      }
    });
    const pending = tables.session(actor, sessionId);
    try {
      await Promise.race([entered.promise, pending]);
      await tables.addPayment(actor, sessionId, { method: 'PIX', amountCents: 1000 });
    } finally {
      proceed.resolve();
    }
    const paid = await pending;
    assert.equal(paid.paidCents, 1000);
    assert.equal(paid.balanceCents, 3000);
    assert.equal((await cash.current(actor)).summary.pixSalesCents, 1000);
  });

  async function couponFixture() {
    const { Restaurant, Category, Product, RestaurantSettings, Payment, Coupon, Order, Customer, DeliveryZone } = models;
    const store = await Restaurant.create({ name: 'Loja de teste', slug: randomUUID() });
    const restaurantId = store._id;
    const category = await Category.create({ restaurantId, name: 'Lanches', active: true });
    const product = await Product.create({ restaurantId, categoryId: category._id, name: 'Sanduíche', price: 30 });
    const openingHours = Array.from({ length: 7 }, (_, dayOfWeek) => ({
      dayOfWeek, isOpen: true, periods: [{ openTime: '00:00', closeTime: '12:00' }, { openTime: '12:00', closeTime: '00:00' }],
    }));
    await RestaurantSettings.create({ restaurantId, pickupEnabled: true, openingHours });
    await Payment.create({ restaurantId, name: 'Pix', method: 'PIX' });
    const coupon = await Coupon.create({
      restaurantId, code: 'TESTE', active: true, type: 'PERCENTAGE', value: 10, minimumOrder: 0, usageLimit: 1,
    });
    const published = [];
    const service = new OrdersService(
      Order, Product, Category, Customer, DeliveryZone, Restaurant, RestaurantSettings, Coupon, Payment,
      { publishNewOrder: (_restaurantId, order) => published.push(order.orderNumber) },
      { getOrThrow: () => 'https://example.test' }, { notifyNewOrder: async () => {} },
      undefined, { getOrderFeeCents: async () => 0 },
    );
    const input = {
      customerName: 'Pessoa teste', phone: '5594000000000', fulfillment: 'PICKUP', paymentMethod: 'PIX',
      items: [{ productId: String(product._id), quantity: 1, addons: [] }], couponCode: coupon.code,
    };
    return { coupon, restaurantId, published, service, checkout: key => service.create(String(restaurantId), input, undefined, key) };
  }

  test('an uncommitted coupon order stays hidden and rolls back if the coupon runs out', { timeout: 15_000 }, async (t) => {
    const { coupon, restaurantId, published, service, checkout } = await couponFixture();
    const entered = Promise.withResolvers();
    const proceed = Promise.withResolvers();
    const consume = service.consumeCoupon.bind(service);
    t.mock.method(service, 'consumeCoupon', async (...args) => {
      entered.resolve();
      await proceed.promise;
      return consume(...args);
    });
    const key = randomUUID();
    const pending = assert.rejects(checkout(key), /limite de usos/);
    try {
      await Promise.race([entered.promise, pending]);
      assert.equal(await models.Order.exists({ restaurantId, idempotencyKey: key }), null);
      assert.deepEqual(published, []);
      await models.Coupon.updateOne({ _id: coupon._id }, { $set: { usageCount: 1 } });
      await assert.rejects(checkout(key), /Cupom inválido/);
    } finally {
      proceed.resolve();
      await pending;
    }
    assert.equal(await models.Order.countDocuments({ restaurantId }), 0);
    assert.deepEqual(published, []);
  });

  test('the same confirmation key returns one committed order and consumes one coupon use', async () => {
    const { coupon, restaurantId, published, checkout } = await couponFixture();
    const key = randomUUID();
    const [first, second] = await Promise.all([checkout(key), checkout(key)]);
    assert.equal(first.orderNumber, second.orderNumber);
    assert.equal((await checkout(key)).orderNumber, first.orderNumber);
    assert.equal((await models.Coupon.findById(coupon._id)).usageCount, 1);
    assert.equal(await models.Order.countDocuments({ restaurantId }), 1);
    assert.deepEqual(published, [first.orderNumber]);
  });

  test('different confirmations cannot both use the last application of a coupon', async () => {
    const { coupon, restaurantId, published, checkout } = await couponFixture();
    const results = await Promise.allSettled([checkout(randomUUID()), checkout(randomUUID())]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.match(results.find(result => result.status === 'rejected').reason.message, /cupom/i);
    assert.equal((await models.Coupon.findById(coupon._id)).usageCount, 1);
    assert.equal(await models.Order.countDocuments({ restaurantId }), 1);
    assert.equal(published.length, 1);
  });

  async function qrFixture(requiresApproval) {
    const { RestaurantTable, TableSession, TableEvent, Order, User, RestaurantSettings, Restaurant } = models;
    const fixture = await cashierFixture();
    const rid = fixture.store._id;
    const restaurantId = String(rid);
    const token = randomBytes(18).toString('base64url');
    await RestaurantSettings.create({
      restaurantId: rid, tableServiceEnabled: true, qrOrderingEnabled: true, qrRequireWaiterApproval: requiresApproval,
    });
    const table = await RestaurantTable.create({ restaurantId: rid, name: 'Mesa 1', number: 1, qrToken: token });
    const category = await models.Category.create({ restaurantId: rid, name: 'Lanches', active: true });
    const product = await models.Product.create({
      restaurantId: rid, categoryId: category._id, name: 'Sanduíche', price: 30,
      addonGroups: [
        { name: 'Molho', min: 0, max: 1, addons: [{ name: 'Extra', price: 2 }] },
        { name: 'Recheio', min: 0, max: 1, addons: [{ name: 'Extra', price: 5 }] },
      ],
    });
    const orders = new OrdersService(
      Order, models.Product, models.Category, models.Customer, models.DeliveryZone, Restaurant, RestaurantSettings,
      models.Coupon, models.Payment, { publishNewOrder: () => {}, publishOrderUpdated: () => {} },
      { getOrThrow: () => 'https://example.test' }, { notifyNewOrder: async () => {}, notifyOrderCancelled: async () => {} },
    );
    const printed = [];
    const tables = new TablesService(RestaurantTable, TableSession, TableEvent, Order, User, RestaurantSettings,
      orders, {
        queueProductionOrder: async (_restaurantId, orderId) => { printed.push(orderId); return { queued: true }; },
        queueBill: async () => {},
      }, { notifyTableBillRequested: async () => {} }, fixture.cash, Restaurant);
    const openSession = () => TableSession.create({
      restaurantId: rid, openedBy: fixture.staff._id, primaryTableId: table._id, tableIds: [table._id],
      status: 'OPEN', serviceFeePercent: 0,
    });
    const qrOrder = sessionId => {
      const group = product.addonGroups[1];
      return {
        sessionId: String(sessionId), confirmedSubtotalCents: 3500,
        items: [{ productId: String(product._id), quantity: 1, addons: [{ groupId: String(group._id), addonId: String(group.addons[0]._id) }] }],
      };
    };
    return { ...fixture, restaurantId, token, tables, printed, openSession, qrOrder };
  }

  test('QR requests wait for staff approval before charging the table or printing', async () => {
    const { actor, restaurantId, token, tables, printed, openSession, qrOrder } = await qrFixture(true);
    assert.deepEqual(await tables.qrContext(restaurantId, token), { tableName: 'Mesa 1', sessionId: null, requiresApproval: true });
    const session = await openSession();
    const sessionId = String(session._id);
    assert.equal((await tables.qrContext(restaurantId, token)).sessionId, sessionId);
    await assert.rejects(tables.qrContext(String(new Types.ObjectId()), token), /Mesa não encontrada/);

    const key = randomUUID();
    const payload = qrOrder(sessionId);
    const submit = () => tables.submitQrOrder(restaurantId, token, key, payload);
    const [first, retry] = await Promise.all([submit(), submit()]);
    assert.deepEqual(first, retry);
    assert.equal(first.status, 'PENDING_TABLE_APPROVAL');
    assert.deepEqual(Object.keys(first).sort(), ['orderNumber', 'status']);
    const awaitingApproval = await tables.session(actor, sessionId);
    assert.equal(awaitingApproval.orders.length, 1);
    assert.equal(awaitingApproval.balanceCents, 0);
    assert.equal(awaitingApproval.orders[0].items[0].addons[0].groupName, 'Recheio');
    assert.equal(awaitingApproval.orders[0].totalCents, 3500);
    assert.deepEqual(printed, []);
    await assert.rejects(tables.requestBill(actor, sessionId), /Aprove ou cancele/);

    const orderId = String(awaitingApproval.orders[0]._id);
    await assert.rejects(tables.approveQrOrder({ ...actor, restaurantId: String(new Types.ObjectId()) }, sessionId, orderId), /comanda mudou/);
    const approved = await tables.approveQrOrder(actor, sessionId, orderId);
    assert.equal(approved.orders[0].status, 'PREPARING');
    assert.equal(approved.balanceCents, 3500);
    assert.deepEqual(printed, [orderId]);
    assert.equal((await submit()).status, 'PREPARING');
    await assert.rejects(tables.approveQrOrder(actor, sessionId, orderId), /já foi analisado/);
    assert.deepEqual(printed, [orderId]);
  });

  test('QR orders go straight to the right open session when approval is disabled', async () => {
    const { actor, restaurantId, token, tables, printed, openSession, qrOrder } = await qrFixture(false);
    const initial = await openSession();
    const sessionId = String(initial._id);
    const payload = qrOrder(sessionId);
    assert.equal((await tables.qrContext(restaurantId, token)).requiresApproval, false);
    await assert.rejects(tables.submitQrOrder(restaurantId, token, randomUUID(), { ...payload, confirmedSubtotalCents: 1 }), /preços mudaram/);
    assert.equal(await models.Order.countDocuments({ tableSessionId: initial._id }), 0);

    const key = randomUUID();
    const placed = await tables.submitQrOrder(restaurantId, token, key, payload);
    assert.equal(placed.status, 'PREPARING');
    assert.equal((await tables.session(actor, sessionId)).balanceCents, 3500);
    assert.equal(printed.length, 1);
    assert.equal((await tables.requestBill(actor, sessionId)).status, 'AWAITING_PAYMENT');
    assert.equal((await tables.qrContext(restaurantId, token)).sessionId, null);
    assert.deepEqual(await tables.submitQrOrder(restaurantId, token, key, payload), placed);
    await models.TableSession.updateOne({ _id: initial._id }, { $set: { status: 'CLOSED', active: false } });
    const next = await openSession();
    await assert.rejects(tables.submitQrOrder(restaurantId, token, randomUUID(), payload), /comanda mudou/);
    assert.equal(await models.Order.countDocuments({ tableSessionId: next._id }), 0);
    const disabled = await models.RestaurantSettings.updateOne(
      { restaurantId: new Types.ObjectId(restaurantId) }, { $set: { qrOrderingEnabled: false } },
    );
    assert.equal(disabled.modifiedCount, 1);
    await assert.rejects(tables.qrContext(restaurantId, token), /indisponíveis/);
  });
});
