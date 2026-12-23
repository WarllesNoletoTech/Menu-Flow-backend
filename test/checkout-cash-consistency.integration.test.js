const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { randomBytes, randomUUID } = require('node:crypto');
const { createConnection, Types } = require('mongoose');
const schemas = require('../dist/common/schemas');
const { CashRegisterService } = require('../dist/cash-register/cash-register.service');
const { TablesService } = require('../dist/tables/tables.service');
const { OrdersService } = require('../dist/orders/orders.service');
const { BillingService } = require('../dist/billing/billing.service');
const { OrderMetricsService, zonedDayRange } = require('../dist/orders/order-metrics.service');
const { PrinterService } = require('../dist/printer/printer.service');
const { RappidexIntegrationService } = require('../dist/integrations/rappidex.service');

const uri = process.env.MERCHANT_OPERATIONS_TEST_MONGODB_URI;

async function waitFor(condition) {
  const deadline = Date.now() + 5000;
  while (!await condition()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for the persisted operation');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe('cash register and coupon transaction consistency', { skip: !uri }, () => {
  let connection;
  let models;

  before(async () => {
    connection = createConnection(uri, {
      dbName: `menuflow_checkout_cash_test_${randomUUID().replaceAll('-', '')}`,
      serverSelectionTimeoutMS: 5000,
      monitorCommands: true,
    });
    await connection.asPromise();
    const names = [
      'CashRegisterShift', 'CashMovement', 'Restaurant', 'User', 'Order',
      'RestaurantTable', 'TableSession', 'TableEvent', 'RestaurantSettings',
      'Product', 'Category', 'Customer', 'Coupon', 'Payment', 'DeliveryZone',
      'BillingPlan', 'BillingInvoice', 'PrintJob', 'AuditLog',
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
    const order = await Order.create({
      restaurantId, tableSessionId: session._id, tableId: table._id, orderNumber: randomUUID(),
      customerName: table.name, phone: 'SALAO', paymentMethod: 'TABLE', total: 30, totalCents: 3000,
      subtotal: 30, subtotalCents: 3000, items: [], status: 'DELIVERED_TO_TABLE', fulfillment: 'TABLE',
    });
    const orders = new OrdersService(Order, models.Product, models.Category, models.Customer, models.DeliveryZone,
      models.Restaurant, RestaurantSettings, models.Coupon, models.Payment,
      { publishNewOrder: () => {}, publishOrderUpdated: () => {} }, {},
      { notifyNewOrder: async () => {}, notifyOrderCancelled: async () => {}, notifyOrderStatus: async () => {} });
    const tables = new TablesService(RestaurantTable, TableSession, TableEvent, Order, User, RestaurantSettings, orders,
      { discardAutoBill: async () => {} }, {}, fixture.cash, models.Restaurant);
    return { ...fixture, tables, orders, orderId: String(order._id), sessionId: String(session._id) };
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
    const pending = tables.recalculate(new Types.ObjectId(sessionId));
    try {
      await Promise.race([entered.promise, pending]);
      await tables.addPayment(actor, sessionId, { method: 'PIX', amountCents: 1000 });
    } finally {
      proceed.resolve();
    }
    await pending;
    const paid = await models.TableSession.findById(sessionId).lean();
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
    await waitFor(() => published.length === 1);
    assert.deepEqual(published, [first.orderNumber]);
  });

  test('different confirmations cannot both use the last application of a coupon', async () => {
    const { coupon, restaurantId, published, checkout } = await couponFixture();
    const results = await Promise.allSettled([checkout(randomUUID()), checkout(randomUUID())]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.match(results.find(result => result.status === 'rejected').reason.message, /cupom/i);
    assert.equal((await models.Coupon.findById(coupon._id)).usageCount, 1);
    assert.equal(await models.Order.countDocuments({ restaurantId }), 1);
    await waitFor(() => published.length === 1);
    assert.equal(published.length, 1);
  });

  async function qrFixture(requiresApproval) {
    const { RestaurantTable, TableSession, TableEvent, Order, User, RestaurantSettings, Restaurant } = models;
    const fixture = await cashierFixture();
    const rid = fixture.store._id;
    const restaurantId = String(rid);
    const customer = await User.create({
      name: 'Cliente QR', email: randomUUID() + '@example.test', role: 'CUSTOMER', passwordHash: 'test-only',
    });
    const customerId = String(customer._id);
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
      { getOrThrow: () => 'https://example.test' }, { notifyNewOrder: async () => {}, notifyOrderCancelled: async () => {}, notifyOrderStatus: async () => {} },
    );
    const printed = [];
    const tables = new TablesService(RestaurantTable, TableSession, TableEvent, Order, User, RestaurantSettings,
      orders, {
        flushTableOrder: async (_restaurantId, orderId) => { printed.push(orderId); return { queued: true }; },
        queueBill: async () => {}, discardAutoBill: async () => {},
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
    return { ...fixture, restaurantId, customerId, token, tables, printed, openSession, qrOrder };
  }

  test('waiter order and close serialize even when the creation is delayed after checking the table', { timeout: 20_000 }, async t => {
    const { actor, tables, printed, openSession, qrOrder } = await qrFixture(false);
    const session = await openSession(), sid = String(session._id);
    const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
    const create = tables.ordersService.createTableOrder.bind(tables.ordersService);
    let first = true;
    t.mock.method(tables.ordersService, 'createTableOrder', async (...args) => {
      if (first) { first = false; entered.resolve(); await proceed.promise; }
      return create(...args);
    });
    const add = tables.addOrder(actor, sid, qrOrder(sid).items, randomUUID());
    await Promise.race([entered.promise, add]);
    const closing = tables.close(actor, sid);
    const outcomes = Promise.allSettled([add, closing]);
    try { await Promise.race([outcomes, new Promise(resolve => setTimeout(resolve, 150))]); }
    finally { proceed.resolve(); }
    const [a, c] = await outcomes;
    assert.equal([a, c].filter(x => x.status === 'fulfilled').length, 1);
    const fresh = await tables.session(actor, sid);
    if (fresh.status === 'CLOSED') {
      assert.equal(fresh.orders.length, 0); assert.equal(fresh.balanceCents, 0); assert.equal(printed.length, 0);
    } else {
      assert.equal(fresh.orders.length, 1); assert.equal(fresh.balanceCents, 3500); assert.equal(printed.length, 1);
    }
  });

  test('closing wins before an order is submitted; closed sessions reject a new key', async () => {
    const { actor, tables, printed, openSession, qrOrder } = await qrFixture(false);
    const session = await openSession(), sid = String(session._id);
    await tables.close(actor, sid);
    await assert.rejects(tables.addOrder(actor, sid, qrOrder(sid).items, randomUUID()), /comanda mudou/i);
    assert.equal(await models.Order.countDocuments({ tableSessionId: session._id }), 0);
    assert.deepEqual(printed, []);
  });

  test('a cancellation racing with a payment never leaves paid value without consumption', { timeout: 20_000 }, async t => {
    const { actor, cash, tables, orders, sessionId, orderId } = await tableFixture();
    const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
    const update = orders.updateStatus.bind(orders);
    let first = true;
    t.mock.method(orders, 'updateStatus', async (...args) => {
      if (first && args[2] === 'CANCELLED') { first = false; entered.resolve(); await proceed.promise; }
      return update(...args);
    });
    const cancel = tables.cancelOrder(actor, sessionId, orderId, 'Teste concorrente');
    await Promise.race([entered.promise, cancel]);
    const pay = tables.addPayment(actor, sessionId, { method: 'PIX', amountCents: 3000 }, randomUUID());
    const results = Promise.allSettled([cancel, pay]);
    try { await Promise.race([results, new Promise(resolve => setTimeout(resolve, 150))]); }
    finally { proceed.resolve(); }
    const [c, p] = await results;
    assert.equal([c, p].filter(x => x.status === 'fulfilled').length, 1);
    const fresh = await tables.session(actor, sessionId);
    assert.ok(fresh.paidCents <= fresh.totalCents);
    assert.equal((await cash.current(actor)).summary.pixSalesCents, fresh.paidCents);
    assert.equal(fresh.paidCents, fresh.orders[0].status === 'CANCELLED' ? 0 : 3000);
  });

  test('the general order endpoint also rejects cancelling paid table consumption', async () => {
    const { actor, tables, orders, sessionId, orderId } = await tableFixture();
    await tables.addPayment(actor, sessionId, { method: 'PIX', amountCents: 3000 }, randomUUID());
    await assert.rejects(orders.updateStatus(actor.restaurantId, orderId, 'CANCELLED', actor.sub, 'Teste'), /depois de registrar pagamentos/);
    assert.equal((await tables.session(actor, sessionId)).totalCents, 3000);
  });

  test('concurrent waiter retries share one order, charge, audit event and production dispatch', async () => {
    const { actor, tables, printed, openSession, qrOrder } = await qrFixture(false);
    const session = await openSession(), sid = String(session._id), key = randomUUID(), items = qrOrder(sid).items;
    await Promise.all([tables.addOrder(actor, sid, items, key), tables.addOrder(actor, sid, items, key)]);
    assert.equal((await tables.session(actor, sid)).balanceCents, 3500);
    assert.equal(await models.Order.countDocuments({ tableSessionId: session._id }), 1);
    assert.equal(await models.TableEvent.countDocuments({ tableSessionId: session._id, action: 'ORDER_ADDED' }), 1);
    assert.equal(printed.length, 1);
    await assert.rejects(tables.addOrder(actor, sid, [{ ...items[0], quantity: 2 }], key), /chave já pertence/);
    await tables.requestBill(actor, sid);
    assert.equal((await tables.addOrder(actor, sid, items, key)).balanceCents, 3500);
    assert.equal(printed.length, 1);
  });

  test('a separate deliberate waiter order may use identical items with a new key', async () => {
    const { actor, tables, printed, openSession, qrOrder } = await qrFixture(false);
    const session = await openSession(), sid = String(session._id), items = qrOrder(sid).items;
    await tables.addOrder(actor, sid, items, randomUUID());
    const updated = await tables.addOrder(actor, sid, items, randomUUID());
    assert.equal(updated.balanceCents, 7000); assert.equal(updated.orders.length, 2); assert.equal(printed.length, 2);
  });

  test('QR requests wait for staff approval before charging the table or printing', async () => {
    const { actor, restaurantId, customerId, token, tables, printed, openSession, qrOrder } = await qrFixture(true);
    assert.deepEqual(await tables.qrContext(restaurantId, token), { tableName: 'Mesa 1', sessionId: null, requiresApproval: true });
    const session = await openSession();
    const sessionId = String(session._id);
    assert.equal((await tables.qrContext(restaurantId, token)).sessionId, sessionId);
    await assert.rejects(tables.qrContext(String(new Types.ObjectId()), token), /Mesa não encontrada/);

    const key = randomUUID();
    const payload = qrOrder(sessionId);
    const submit = () => tables.submitQrOrder(restaurantId, token, key, payload, customerId);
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
    const { actor, restaurantId, customerId, token, tables, printed, openSession, qrOrder } = await qrFixture(false);
    const initial = await openSession();
    const sessionId = String(initial._id);
    const payload = qrOrder(sessionId);
    assert.equal((await tables.qrContext(restaurantId, token)).requiresApproval, false);
    await assert.rejects(tables.submitQrOrder(restaurantId, token, randomUUID(), { ...payload, confirmedSubtotalCents: 1 }, customerId), /preços mudaram/);
    assert.equal(await models.Order.countDocuments({ tableSessionId: initial._id }), 0);

    const key = randomUUID();
    const placed = await tables.submitQrOrder(restaurantId, token, key, payload, customerId);
    assert.equal(placed.status, 'PREPARING');
    assert.equal((await tables.session(actor, sessionId)).balanceCents, 3500);
    assert.equal(printed.length, 1);
    assert.equal((await tables.requestBill(actor, sessionId)).status, 'AWAITING_PAYMENT');
    assert.equal((await tables.qrContext(restaurantId, token)).sessionId, null);
    assert.deepEqual(await tables.submitQrOrder(restaurantId, token, key, payload, customerId), placed);
    await models.TableSession.updateOne({ _id: initial._id }, { $set: { status: 'CLOSED', active: false } });
    const next = await openSession();
    await assert.rejects(tables.submitQrOrder(restaurantId, token, randomUUID(), payload, customerId), /comanda mudou/);
    assert.equal(await models.Order.countDocuments({ tableSessionId: next._id }), 0);
    const disabled = await models.RestaurantSettings.updateOne(
      { restaurantId: new Types.ObjectId(restaurantId) }, { $set: { qrOrderingEnabled: false } },
    );
    assert.equal(disabled.modifiedCount, 1);
    await assert.rejects(tables.qrContext(restaurantId, token), /indisponíveis/);
  });

  test('repeating a partial payment and a withdrawal only records each financial operation once', async () => {
    const { actor, cash, tables, sessionId, shiftId } = await tableFixture();
    const paymentKey = randomUUID();
    const withdrawalKey = randomUUID();
    const pay = () => tables.addPayment(actor, sessionId, { method: 'PIX', amountCents: 1500 }, paymentKey);
    await Promise.all([pay(), pay()]);
    await assert.rejects(tables.addPayment(actor, sessionId, { method: 'PIX', amountCents: 500 }, paymentKey), /outro pagamento/);
    assert.equal((await pay()).paidCents, 1500);
    assert.equal(await models.CashMovement.countDocuments({ shiftId, type: 'SALE' }), 1);

    const withdraw = () => cash.withdrawal(actor, { amountCents: 2500 }, withdrawalKey);
    await Promise.all([withdraw(), withdraw()]);
    await assert.rejects(cash.withdrawal(actor, { amountCents: 500 }, withdrawalKey), /outra operação/);
    assert.equal((await cash.current(actor)).summary.expectedCashCents, 7500);
    await cash.close(actor, {});
    const replayed = await withdraw();
    assert.equal(String(replayed.shift._id), String(shiftId));
    assert.equal(replayed.summary.withdrawalCents, 2500);
    assert.equal(await models.CashMovement.countDocuments({ shiftId, type: 'WITHDRAWAL' }), 1);
  });

  test('a discount revalidates the paid total when payment commits first', { timeout: 15_000 }, async t => {
    const { actor, cash, tables, sessionId } = await tableFixture();
    const entered = Promise.withResolvers();
    const proceed = Promise.withResolvers();
    const save = models.TableSession.prototype.save;
    t.mock.method(models.TableSession.prototype, 'save', async function (...args) {
      if (this.isModified('discountCents') && this.discountCents === 2000) {
        entered.resolve();
        await proceed.promise;
      }
      return save.apply(this, args);
    });
    const discount = assert.rejects(tables.setDiscount(actor, sessionId, 2000), /menor que o valor já pago/);
    try {
      await Promise.race([entered.promise, discount]);
      await tables.addPayment(actor, sessionId, { method: 'PIX', amountCents: 3000 });
    } finally {
      proceed.resolve();
      await discount;
    }
    const current = await models.TableSession.findById(sessionId).lean();
    assert.equal(current.discountCents, 0);
    assert.equal(current.totalCents, 3000);
    assert.equal(current.paidCents, 3000);
    assert.equal((await cash.current(actor)).summary.pixSalesCents, 3000);
  });

  test('billing rejects an open month and still calculates a closed month from legacy orders', async () => {
    const { BillingPlan, BillingInvoice, Restaurant, Order, TableSession } = models;
    const billing = new BillingService(BillingPlan, BillingInvoice, {}, {}, {}, {}, Restaurant, Order, TableSession);
    const { year, month } = billing.saoPauloCalendar();
    const openPeriod = year + '-' + String(month).padStart(2, '0');
    const closedPeriod = billing.previousPeriodFor(year, month);
    const { start, end } = billing.periodRange(closedPeriod);
    const store = await Restaurant.create({ name: 'Loja para faturamento', slug: randomUUID(), billingStartAt: start });
    await assert.rejects(billing.generate(openPeriod), /após o encerramento/);
    assert.equal(await BillingInvoice.countDocuments({ restaurantId: store._id, period: openPeriod }), 0);
    await Order.collection.insertOne({
      restaurantId: store._id, fulfillment: 'PICKUP', status: 'COMPLETED', completedAt: end,
      subtotal: 1550, discount: 50,
    });
    await billing.generate(closedPeriod);
    await billing.generate(closedPeriod);
    const invoices = await BillingInvoice.find({ restaurantId: store._id, period: closedPeriod }).lean();
    assert.equal(invoices.length, 1);
    assert.equal(invoices[0].revenueCents, 150_000);
    assert.equal(invoices[0].amountCents, 6990);
  });

  test('monthly recovery generates both missing closed periods and does not duplicate invoices', async () => {
    const { BillingPlan, BillingInvoice, Restaurant, Order, TableSession } = models;
    const billing = new BillingService(BillingPlan, BillingInvoice, {}, {}, {}, {}, Restaurant, Order, TableSession);
    const { year, month } = billing.saoPauloCalendar();
    const latest = billing.previousPeriodFor(year, month);
    const [ly, lm] = latest.split('-').map(Number);
    const earlier = billing.previousPeriodFor(ly, lm);
    const store = await Restaurant.create({ name: 'Loja com lacunas', slug: randomUUID(), billingStartAt: billing.periodRange(earlier).start });
    await billing.ensureAutomaticMonthlyBilling(true);
    await billing.ensureAutomaticMonthlyBilling(false);
    const rows = await BillingInvoice.find({ restaurantId: store._id }).sort({ period: 1 }).lean();
    assert.deepEqual(rows.map(row => row.period), [earlier, latest]);
  });

  test('invoice changes and audit commit together, with a single audit for concurrent payment retries', async t => {
    const { BillingInvoice, AuditLog, Restaurant } = models;
    const billing = new BillingService({}, BillingInvoice, {}, {}, {}, {}, Restaurant, {}, {}, {}, {}, {}, {}, AuditLog);
    const store = await Restaurant.create({ name: 'Auditoria de fatura', slug: randomUUID() });
    const invoice = await BillingInvoice.create({ restaurantId: store._id, billingPlanId: new Types.ObjectId(),
      period: '2026-01', periodStart: new Date('2026-01-01'), periodEnd: new Date('2026-02-01'),
      completedOrderCount: 0, amountCents: 6990, pricingSnapshot: {}, status: 'OPEN' });
    const actor = new Types.ObjectId().toString();
    const failAudit = t.mock.method(AuditLog, 'create', async () => { throw new Error('Audit write failed'); });
    try {
      await assert.rejects(billing.setStatus(invoice.id, 'PAID', actor), /Audit write failed/);
      await assert.rejects(billing.deleteInvoice(invoice.id, actor), /Audit write failed/);
      assert.equal((await BillingInvoice.findById(invoice.id)).status, 'OPEN');
    } finally {
      failAudit.mock.restore();
    }

    const [first, retry] = await Promise.all([billing.setStatus(invoice.id, 'PAID', actor),
      billing.setStatus(invoice.id, 'PAID', new Types.ObjectId().toString())]);
    assert.ok(first.paidAt);
    assert.equal(+first.paidAt, +retry.paidAt);
    assert.equal(String(first.paidBy), String(retry.paidBy));
    assert.equal(await AuditLog.countDocuments({ targetId: invoice._id, action: 'INVOICE_PAID' }), 1);

    const deleted = await billing.deleteInvoice(invoice.id, actor);
    assert.equal(deleted.deleted, true);
    assert.equal(await BillingInvoice.exists({ _id: invoice._id }), null);
    const audit = await AuditLog.findOne({ targetId: invoice._id, action: 'INVOICE_DELETED' }).lean();
    assert.equal(audit.metadata.previousStatus, 'PAID');
    assert.equal(audit.metadata.amountCents, 6990);
  });

  test('financial metrics attribute cancellation and rejection to their event date, not order creation', async () => {
    const { store } = await cashierFixture();
    const before = new Date('2026-11-02T02:59:00Z'), after = new Date('2026-11-02T03:01:00Z');
    await models.Order.collection.insertMany([
      { restaurantId: store._id, status: 'CANCELLED', createdAt: before, cancelledAt: after, totalCents: 3500 },
      { restaurantId: store._id, status: 'REJECTED', createdAt: before, rejectedAt: after, totalCents: 1500 },
    ]);
    const metrics = new OrderMetricsService(models.Order);
    const previous = zonedDayRange(before, 'America/Belem'), next = zonedDayRange(after, 'America/Belem');
    assert.equal((await metrics.summarize(store._id, previous.start, previous.end)).cancelledOrders, 0);
    assert.equal((await metrics.summarize(store._id, next.start, next.end)).cancelledOrders, 2);
  });

  test('finalized Rappidex deliveries exit the queue and transient failures defer retries', async () => {
    const { Restaurant, Order } = models;
    const store = await Restaurant.create({ name: 'Loja da fila', slug: randomUUID() });
    const firstTime = Date.now() - 120_000;
    const entries = Array.from({ length: 22 }, (_, i) => ({
      restaurantId: store._id, fulfillment: 'DELIVERY', status: 'CANCELLED',
      rappidexSyncStatus: 'CANCEL_PENDING', rappidexCancelRequested: true,
      rappidexDeliveryId: 'mock-remote-' + i, createdAt: new Date(firstTime + i),
    }));
    const created = await Order.collection.insertMany(entries);
    const service = new RappidexIntegrationService(Order, Restaurant, {}, { publishOrderUpdated: () => {} });
    const attempts = [];
    service.requestDeliveryAction = async order => {
      attempts.push(order.rappidexDeliveryId);
      if (order.rappidexDeliveryId === 'mock-remote-20') return { found: false };
      if (order.rappidexDeliveryId === 'mock-remote-21') return { cancelled: true, status: 'CANCELADO' };
      return { found: true, finished: true, status: 'FINALIZADO' };
    };
    await service.retryPending();
    await service.retryPending();
    await service.retryPending();
    assert.equal(attempts.length, 22);
    assert.equal(await Order.countDocuments({ restaurantId: store._id, rappidexStatus: 'FINALIZADO', rappidexCancelRequested: false }), 20);
    const postponed = await Order.findById(created.insertedIds[20]).lean();
    assert.ok(postponed.rappidexCancelNextAttemptAt > new Date());
    assert.equal(postponed.rappidexCancelRequested, true);
    assert.equal((await Order.findById(created.insertedIds[21]).lean()).rappidexSyncStatus, 'CANCELLED');
  });

  test('checkout rolls back order and coupon on CRM failure, then retries push without repeating the purchase', async () => {
    const { restaurantId, coupon, service, published, checkout } = await couponFixture();
    const customerAccount = service.customers;
    const customerUpdates = [];
    const pushes = [];
    service.customers = { findOneAndUpdate: async (...args) => {
      customerUpdates.push(args[0].phone);
      if (customerUpdates.length === 1) throw new Error('simulated transient CRM failure');
      return customerAccount.findOneAndUpdate(...args);
    } };
    service.notifications = { notifyNewOrder: async input => {
      pushes.push(input.deliveryKey);
      if (pushes.length === 1) throw new Error('simulated transient push failure');
    } };
    const key = randomUUID();
    await assert.rejects(checkout(key), /temporary|transient CRM failure/);
    assert.equal(await models.Order.countDocuments({ restaurantId }), 0);
    assert.equal((await models.Coupon.findById(coupon._id)).usageCount, 0);
    const order = await checkout(key);
    await waitFor(() => pushes.length === 1);
    assert.deepEqual(published, [order.orderNumber]);
    const durable = await models.Order.findOne({ restaurantId, idempotencyKey: key }).select('+checkoutNoticePending').lean();
    assert.equal(durable.checkoutNoticePending, true);
    await models.Order.updateOne({ _id: durable._id }, { $set: { checkoutNoticeNextAttemptAt: new Date(Date.now() - 1000) } });
    await service.flushCheckoutNotices();
    assert.deepEqual(pushes, [String(durable._id), String(durable._id)]);
    assert.deepEqual(published, [order.orderNumber]);
    assert.equal((await models.Customer.findOne({ restaurantId })).orderCount, 1);
    assert.equal((await models.Coupon.findById(coupon._id)).usageCount, 1);
    assert.equal((await checkout(key)).orderNumber, order.orderNumber);
    assert.equal(customerUpdates.length, 2);
  });

  test('a failed print after QR approval is recovered as one job for the original order', async () => {
    const { actor, restaurantId, customerId, token, tables, openSession, qrOrder } = await qrFixture(true);
    const rid = new Types.ObjectId(restaurantId);
    const tableSession = await openSession();
    const sessionId = String(tableSession._id);
    const { PrintJob, RestaurantSettings, Restaurant, Order, TableSession, RestaurantTable, User } = models;
    await RestaurantSettings.updateOne({ restaurantId: rid }, { $set: { printerEnabled: true } });
    const printer = new PrinterService(PrintJob, RestaurantSettings, Restaurant, Order, TableSession, RestaurantTable, User);
    tables.printer = printer;
    const original = printer.queueProductionOrder.bind(printer);
    let attempted = 0;
    printer.queueProductionOrder = async (...args) => {
      if (++attempted === 1) throw new Error('simulated print queue failure');
      return original(...args);
    };
    const placed = await tables.submitQrOrder(restaurantId, token, randomUUID(), qrOrder(sessionId), customerId);
    const order = await Order.findOne({ orderNumber: placed.orderNumber });
    await tables.approveQrOrder(actor, sessionId, String(order._id));
    assert.equal(await PrintJob.countDocuments({ restaurantId: rid }), 0);
    assert.equal((await Order.findById(order._id)).printerAutoPending, true);
    await printer.recoverDigitalOrders(rid);
    assert.equal((await Order.findById(order._id)).printerAutoPending, false);
    const jobs = await PrintJob.find({ restaurantId: rid }).lean();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].payload.orderId, String(order._id));
    await printer.flushTableOrder(restaurantId, String(order._id));
    assert.equal(await PrintJob.countDocuments({ restaurantId: rid }), 1);
  });

  test('25 failing old prints do not starve a newer pending order', async () => {
    const { store } = await cashierFixture();
    const { PrintJob, RestaurantSettings, Restaurant, Order, TableSession, RestaurantTable, User } = models;
    const printer = new PrinterService(PrintJob, RestaurantSettings, Restaurant, Order, TableSession, RestaurantTable, User);
    const now = Date.now();
    const docs = Array.from({ length: 26 }, (_, i) => ({ _id: new Types.ObjectId(), restaurantId: store._id,
      status: 'ACCEPTED', fulfillment: 'PICKUP', printerAutoPending: true, acceptedAt: new Date(now - 1000), createdAt: new Date(now - 50000 + i) }));
    await Order.collection.insertMany(docs);
    const last = String(docs[25]._id), attempted = [];
    printer.flushDigitalOrder = async (_rid, id) => {
      attempted.push(id);
      if (id !== last) throw new Error('simulated print error');
      await Order.updateOne({ _id: id }, { $set: { printerAutoPending: false } });
    };
    await printer.recoverDigitalOrders(store._id);
    assert.equal(attempted.length, 25); assert.ok(!attempted.includes(last));
    printer.recoveryAt.clear();
    await printer.recoverDigitalOrders(store._id);
    assert.equal(attempted.length, 26); assert.equal(attempted.at(-1), last);
    assert.equal(await Order.countDocuments({ restaurantId: store._id, printerAutoPending: true }), 25);
    assert.equal(await Order.countDocuments({ restaurantId: store._id, printerAutoRetryAt: { $gt: new Date(now) } }), 25);
  });

  test('automatic cash closure prints the closed shift even after another shift opens', async () => {
    const { actor, cash, shiftId } = await cashierFixture();
    const entered = Promise.withResolvers();
    const proceed = Promise.withResolvers();
    const printed = [];
    let calls = 0;
    cash.printer = {
      automaticSettings: async () => {
        if (++calls !== 1) return { enabled: false };
        entered.resolve();
        await proceed.promise;
        return { enabled: true, cashClose: true };
      },
      paperWidthForActor: async () => 80,
      queueCashierTextForActor: async (_actor, type, _content, metadata) => printed.push({ type, metadata }),
    };
    const closing = cash.close(actor, {});
    try {
      await Promise.race([entered.promise, closing]);
      const opened = await cash.open(actor, { openingAmountCents: 20_000 });
      assert.notEqual(String(opened.shift._id), String(shiftId));
    } finally {
      proceed.resolve();
      await closing;
    }
    assert.equal(printed.length, 1);
    assert.equal(printed[0].type, 'CASH_CLOSE');
    assert.equal(printed[0].metadata.shiftId, String(shiftId));
  });

  test('one dashboard refresh reads all table totals together without writing the sessions', async () => {
    const { actor, store, staff, tables, openSession } = await qrFixture(true);
    const rid = store._id;
    const billable = await openSession();
    await models.Order.collection.insertOne({ restaurantId: rid, tableSessionId: billable._id, status: 'PREPARING', totalCents: 1200 });
    await models.RestaurantSettings.updateOne({ restaurantId: rid }, { $set: { qrOrderingEnabled: false } });
    for (let number = 2; number <= 20; number++) {
      const table = await models.RestaurantTable.create({
        restaurantId: rid, number, name: 'Mesa ' + number, qrToken: randomBytes(18).toString('base64url'),
      });
      await models.TableSession.create({
        restaurantId: rid, openedBy: staff._id, primaryTableId: table._id, tableIds: [table._id], status: 'OPEN',
      });
    }
    const counts = { find: 0, update: 0 };
    const monitor = event => {
      if (event.databaseName === connection.name && event.commandName in counts) counts[event.commandName]++;
    };
    const driver = connection.getClient();
    let context;
    driver.on('commandStarted', monitor);
    try { context = await tables.context(actor); } finally { driver.off('commandStarted', monitor); }
    assert.equal(context.sessions.length, 20);
    assert.equal(context.sessions.find(row => row._id.equals(billable._id)).totalCents, 1200);
    assert.deepEqual(counts, { find: 4, update: 0 });
  });
});
