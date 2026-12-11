const assert = require('node:assert/strict');
const { before, after, describe, test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { createConnection } = require('mongoose');
const bcrypt = require('bcrypt');
const { JwtService } = require('@nestjs/jwt');
const schemas = require('../dist/common/schemas');
const { AuthService } = require('../dist/auth/auth.service');
const { JwtGuard } = require('../dist/auth/jwt.guard');
const { OptionalJwtGuard } = require('../dist/auth/optional-jwt.guard');
const { UsersController } = require('../dist/users/users.controller');
const { RestaurantsService } = require('../dist/restaurants/restaurants.service');
const { OrdersService } = require('../dist/orders/orders.service');
const { TablesService } = require('../dist/tables/tables.service');

// A dedicated, disposable database is required; no application credentials or data are used.
const uri = process.env.MERCHANT_OPERATIONS_TEST_MONGODB_URI;

describe('phase 1 high priority fixes with real MongoDB transactions', { skip: !uri }, () => {
  let connection;
  let models;

  before(async () => {
    connection = createConnection(uri, {
      dbName: `menuflow_phase1_${randomUUID().replaceAll('-', '')}`,
      serverSelectionTimeoutMS: 5000,
    });
    await connection.asPromise();
    const names = ['Restaurant', 'User', 'AuditLog', 'Order', 'RestaurantTable',
      'TableSession', 'TableEvent', 'RestaurantSettings'];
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

  async function fixture() {
    const store = await models.Restaurant.create({ name: 'Loja fase 1', slug: randomUUID() });
    const owner = await models.User.create({ name: 'Lojista', email: `${randomUUID()}@example.test`,
      role: 'RESTAURANT_ADMIN', restaurantId: store._id, passwordHash: 'test-only' });
    const actor = { sub: String(owner._id), role: owner.role, restaurantId: String(store._id) };
    await models.RestaurantSettings.create({ restaurantId: store._id, tableServiceEnabled: true,
      waiterAppEnabled: true, serviceFeePercent: 0 });
    const tables = await models.RestaurantTable.create([1, 2, 3].map(number => ({
      restaurantId: store._id, number, name: `Mesa ${number}`, qrToken: randomUUID(),
    })));
    const session = await models.TableSession.create({ restaurantId: store._id,
      primaryTableId: tables[0]._id, tableIds: [tables[0]._id], openedBy: owner._id,
      status: 'AWAITING_PAYMENT', serviceFeePercent: 0, subtotalCents: 1000,
      totalCents: 1000, balanceCents: 1000 });
    const order = await models.Order.create({ restaurantId: store._id,
      tableSessionId: session._id, tableId: tables[0]._id, orderNumber: randomUUID(),
      customerName: tables[0].name, phone: 'SALAO', paymentMethod: 'TABLE',
      fulfillment: 'TABLE', status: 'DELIVERED_TO_TABLE', items: [],
      total: 10, totalCents: 1000, subtotal: 10, subtotalCents: 1000 });
    const orders = Object.create(OrdersService.prototype);
    Object.assign(orders, { orders: models.Order,
      gateway: { publishOrderUpdated() {} },
      notifications: { notifyOrderStatus: async () => {} } });
    const service = new TablesService(models.RestaurantTable, models.TableSession, models.TableEvent,
      models.Order, models.User, models.RestaurantSettings, orders,
      { discardAutoBill: async () => {} }, {}, { recordSale: async () => {} }, models.Restaurant);
    return { store, owner, actor, tables, session, order, service };
  }

  test('a transfer rolls back session, orders and target table when the event write fails', async () => {
    const f = await fixture();
    f.service.event = async () => { throw new Error('injected event failure'); };
    await assert.rejects(f.service.transfer(f.actor, String(f.session._id),
      String(f.tables[0]._id), String(f.tables[1]._id)), /injected event failure/);
    const session = await models.TableSession.findById(f.session._id).select('+qrOrderVersion').lean();
    const order = await models.Order.findById(f.order._id).lean();
    const target = await models.RestaurantTable.findById(f.tables[1]._id).lean();
    assert.deepEqual(session.tableIds.map(String), [String(f.tables[0]._id)]);
    assert.equal(String(session.primaryTableId), String(f.tables[0]._id));
    assert.equal(session.qrOrderVersion, undefined);
    assert.equal(String(order.tableId), String(f.tables[0]._id));
    assert.equal(order.customerName, 'Mesa 1');
    assert.equal(order.__v, f.order.__v);
    assert.equal(target.__v, f.tables[1].__v);
    assert.equal(await models.TableEvent.countDocuments({ tableSessionId: f.session._id }), 0);
  });

  test('a waiter change rolls back the session and live orders together on failure', async () => {
    const f = await fixture();
    const waiter = await models.User.create({ name: 'Garçom', email: `${randomUUID()}@example.test`,
      role: 'EMPLOYEE', restaurantId: f.store._id, passwordHash: 'test-only', permissions: ['TABLES_VIEW'] });
    f.service.event = async () => { throw new Error('injected event failure'); };
    await assert.rejects(f.service.changeWaiter(f.actor, String(f.session._id), String(waiter._id)), /injected event failure/);
    assert.equal((await models.TableSession.findById(f.session._id).lean()).waiterId, undefined);
    assert.equal((await models.Order.findById(f.order._id).lean()).waiterId, undefined);
  });

  test('concurrent transfers from two sessions can occupy the same target only once', async () => {
    const f = await fixture();
    const second = await models.TableSession.create({ restaurantId: f.store._id,
      primaryTableId: f.tables[2]._id, tableIds: [f.tables[2]._id], openedBy: f.owner._id });
    const outcomes = await Promise.allSettled([
      f.service.transfer(f.actor, String(f.session._id), String(f.tables[0]._id), String(f.tables[1]._id)),
      f.service.transfer(f.actor, String(second._id), String(f.tables[2]._id), String(f.tables[1]._id)),
    ]);
    assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
    const failure = outcomes.find(outcome => outcome.status === 'rejected').reason;
    assert.equal(failure.getStatus(), 409);
    assert.equal(await models.TableSession.countDocuments({ restaurantId: f.store._id,
      tableIds: f.tables[1]._id, active: true }), 1);
    const active = await models.TableSession.find({ restaurantId: f.store._id, active: true }).lean();
    assert.equal(new Set(active.flatMap(row => row.tableIds.map(String))).size, 2);
  });

  test('merged table IDs remain unique and an internal transfer is refused without losing a table', async () => {
    const f = await fixture();
    await f.service.merge(f.actor, String(f.session._id), [String(f.tables[1]._id), String(f.tables[1]._id).toUpperCase()]);
    await assert.rejects(f.service.transfer(f.actor, String(f.session._id),
      String(f.tables[0]._id), String(f.tables[1]._id)), error => error.getStatus() === 409);
    const session = await models.TableSession.findById(f.session._id).lean();
    assert.deepEqual(session.tableIds.map(String), [String(f.tables[0]._id), String(f.tables[1]._id)]);
  });

  test('a payment and transfer commit without losing either balance or table membership', async () => {
    const f = await fixture();
    await Promise.all([
      f.service.transfer(f.actor, String(f.session._id), String(f.tables[0]._id), String(f.tables[1]._id)),
      f.service.addPayment(f.actor, String(f.session._id), { amountCents: 600, method: 'PIX' }, randomUUID()),
    ]);
    const session = await models.TableSession.findById(f.session._id).lean();
    const order = await models.Order.findById(f.order._id).lean();
    assert.equal(session.totalCents, 1000);
    assert.equal(session.paidCents, 600);
    assert.equal(session.balanceCents, 400);
    assert.equal(session.payments.length, 1);
    assert.deepEqual(session.tableIds.map(String), [String(f.tables[1]._id)]);
    assert.equal(String(order.tableId), String(f.tables[1]._id));
    assert.equal(order.customerName, f.tables[1].name);
  });

  test('closing and transferring concurrently never leave an open session or mismatched orders', async () => {
    const f = await fixture();
    await f.service.addPayment(f.actor, String(f.session._id), { amountCents: 1000, method: 'PIX' }, randomUUID());
    const [transferred, closed] = await Promise.allSettled([
      f.service.transfer(f.actor, String(f.session._id), String(f.tables[0]._id), String(f.tables[1]._id)),
      f.service.close(f.actor, String(f.session._id)),
    ]);
    assert.equal(closed.status, 'fulfilled', closed.reason?.stack);
    const session = await models.TableSession.findById(f.session._id).lean();
    const order = await models.Order.findById(f.order._id).lean();
    const expected = transferred.status === 'fulfilled' ? f.tables[1] : f.tables[0];
    if (transferred.status === 'rejected') assert.equal(transferred.reason.getStatus(), 404);
    assert.equal(session.status, 'CLOSED');
    assert.equal(session.active, false);
    assert.equal(session.balanceCents, 0);
    assert.deepEqual(session.tableIds.map(String), [String(expected._id)]);
    assert.equal(String(order.tableId), String(expected._id));
    assert.equal(order.status, 'COMPLETED');
  });

  test('opening and disabling the same table cannot both succeed', async () => {
    const f = await fixture();
    const [opened, disabled] = await Promise.allSettled([
      f.service.open(f.actor, String(f.tables[1]._id), {}),
      f.service.updateTable(f.actor, String(f.tables[1]._id), { active: false }),
    ]);
    assert.equal([opened, disabled].filter(outcome => outcome.status === 'fulfilled').length, 1);
    const table = await models.RestaurantTable.findById(f.tables[1]._id).lean();
    const count = await models.TableSession.countDocuments({ restaurantId: f.store._id,
      tableIds: f.tables[1]._id, active: true });
    assert.equal(count, table.active ? 1 : 0);
  });

  test('password reset revokes a real legacy JWT in required, optional and socket-profile checks', async () => {
    const user = await models.User.create({ name: 'Cliente', email: `${randomUUID()}@example.test`,
      role: 'CUSTOMER', passwordHash: await bcrypt.hash('original-test-password', 4) });
    await models.User.updateOne({ _id: user._id }, { $unset: { authVersion: 1 } });
    const jwt = new JwtService({ secret: 'phase1-local-test-signing-secret', signOptions: { expiresIn: '1h' } });
    const auth = new AuthService(models.User, models.Restaurant, jwt, { get: () => undefined });
    const old = await jwt.signAsync({ sub: String(user._id), role: 'CUSTOMER' });
    const required = new JwtGuard(jwt, models.User, models.Restaurant);
    const optional = new OptionalJwtGuard(jwt, models.User);
    const context = token => ({ switchToHttp: () => ({ getRequest: () => ({ headers: { authorization: `Bearer ${token}` } }) }) });
    assert.equal(await required.canActivate(context(old)), true);
    assert.equal(await optional.canActivate(context(old)), true);
    const users = new UsersController(auth, models.User, models.Restaurant, models.AuditLog);
    await users.password(String(user._id), { password: 'replacement-test-password' }, { user: { sub: String(user._id) } });
    const stored = await models.User.findById(user._id).select('+authVersion').lean();
    assert.equal(stored.authVersion, 1);
    for (const guard of [required, optional]) await assert.rejects(guard.canActivate(context(old)), error => error.getStatus() === 401);
    await assert.rejects(auth.profile(String(user._id), await jwt.verifyAsync(old)), error => error.getStatus() === 401);
    await assert.rejects(auth.login(user.email, 'original-test-password'), error => error.getStatus() === 401);
    const fresh = await auth.login(user.email, 'replacement-test-password');
    for (const guard of [required, optional]) assert.equal(await guard.canActivate(context(fresh.accessToken)), true);
    const profile = await auth.profile(String(user._id), await jwt.verifyAsync(fresh.accessToken));
    assert.equal(profile.id, String(user._id));
    assert.equal(Object.hasOwn(profile, 'authVersion'), false);
  });

  test('merchant password updates persist the hash and session version together', async () => {
    const f = await fixture();
    const service = Object.create(RestaurantsService.prototype);
    service.users = models.User;
    await service.applyStoreUserUpdate(f.owner, String(f.store._id), { password: 'merchant-new-test-password' });
    const updated = await models.User.findById(f.owner._id).select('+passwordHash +authVersion').lean();
    assert.equal(updated.authVersion, 1);
    assert.equal(await bcrypt.compare('merchant-new-test-password', updated.passwordHash), true);
  });
});
