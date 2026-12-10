const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { Module } = require('@nestjs/common');
const { ConfigModule } = require('@nestjs/config');
const { NestFactory } = require('@nestjs/core');
const { JwtService } = require('@nestjs/jwt');
const { MongooseModule, getConnectionToken, getModelToken } = require('@nestjs/mongoose');
const { Types } = require('mongoose');
const { Order, Product, Restaurant, RestaurantTable, TableSession, User } = require('../dist/common/schemas');
const { RestaurantsModule } = require('../dist/restaurants/restaurants.module');

const mongoUri = process.env.MERCHANT_OVERVIEW_TEST_MONGODB_URI || process.env.DEVELOPMENT_FEE_TEST_MONGODB_URI;

test('Resumo do lojista agrega dados reais do estabelecimento e não expõe identidades de clientes', {
  skip: !mongoUri && 'Configure um MongoDB descartável em MERCHANT_OVERVIEW_TEST_MONGODB_URI',
}, async () => {
  process.env.JWT_SECRET = 'merchant-overview-local-test';
  class TestModule {}
  Module({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
      MongooseModule.forRoot(mongoUri, { dbName: 'merchant_overview_test_' + randomUUID().replaceAll('-', '') }),
      RestaurantsModule,
    ],
  })(TestModule);
  const app = await NestFactory.create(TestModule, { logger: false });
  try {
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    const model = (entity) => app.get(getModelToken(entity.name));
    const own = await model(Restaurant).create({ name: 'Loja', slug: 'loja', timezone: 'America/Sao_Paulo' });
    const other = await model(Restaurant).create({ name: 'Outra loja', slug: 'outra-loja' });
    const jwt = app.get(JwtService);
    const tokenFor = async (role, restaurantId) => {
      const user = await model(User).create({ name: 'Usuário', email: randomUUID() + '@test.invalid', role, restaurantId, active: true, passwordHash: 'unused' });
      return jwt.sign({ sub: user.id, role, ...(restaurantId ? { restaurantId: String(restaurantId) } : {}) });
    };
    const merchant = await tokenFor('RESTAURANT_ADMIN', own._id);
    const employee = await tokenFor('EMPLOYEE', own._id);
    const platform = await tokenFor('SUPER_ADMIN');
    const otherMerchant = await tokenFor('RESTAURANT_ADMIN', other._id);
    const get = (path, token) => fetch(base + '/restaurants/me/overview' + path, { headers: token ? { Authorization: 'Bearer ' + token } : {} });

    const customerId = new Types.ObjectId();
    const nonTableOrder = { restaurantId: own._id, status: 'COMPLETED', fulfillment: 'DELIVERY', customerId, customerName: 'Cliente', phone: 'private-phone', publicToken: 'private-tracking-token' };
    const timestamp = (hour) => new Date('2026-07-02T' + hour + ':00:00.000Z');
    await model(Order).collection.insertMany([
      { ...nonTableOrder, createdAt: timestamp('03'), completedAt: timestamp('03') },
      { ...nonTableOrder, customerId: customerId.toHexString(), createdAt: timestamp('05'), completedAt: timestamp('05'), publicToken: 'private-second-token' },
      { restaurantId: own._id, status: 'COMPLETED', fulfillment: 'PICKUP', createdAt: timestamp('14'), completedAt: timestamp('14') },
      { restaurantId: own._id, status: 'COMPLETED', fulfillment: 'TABLE', customerId: new Types.ObjectId(), createdAt: timestamp('15'), completedAt: timestamp('15') },
      { restaurantId: own._id, status: 'CANCELLED', fulfillment: 'PICKUP', createdAt: timestamp('10') },
      { restaurantId: own._id, status: 'PENDING', fulfillment: 'DELIVERY', createdAt: timestamp('02') },
      { restaurantId: other._id, status: 'PENDING', fulfillment: 'DELIVERY', createdAt: timestamp('16') },
    ]);
    const tableA = new Types.ObjectId();
    const tableB = new Types.ObjectId();
    const tableC = new Types.ObjectId();
    const inactive = new Types.ObjectId();
    const tables = model(RestaurantTable);
    await tables.init();
    await tables.insertMany([
      { _id: tableA, restaurantId: own._id, active: true, number: 1, name: 'Mesa 1', qrToken: randomUUID() },
      { _id: tableB, restaurantId: own._id, active: true, number: 2, name: 'Mesa 2', qrToken: randomUUID() },
      { _id: tableC, restaurantId: own._id, active: true, number: 3, name: 'Mesa 3', qrToken: randomUUID() },
      { _id: inactive, restaurantId: own._id, active: false, number: 4, name: 'Mesa 4', qrToken: randomUUID() },
    ]);
    await model(TableSession).collection.insertOne({ restaurantId: own._id, status: 'OPEN', tableIds: [tableA, tableB, inactive] });
    await model(Product).collection.insertMany([
      { restaurantId: own._id, available: true },
      { restaurantId: own._id, available: true, archivedAt: timestamp('03') },
      { restaurantId: other._id, available: true },
    ]);

    const query = '?start=2026-07-02&end=2026-07-02';
    assert.equal((await get(query)).status, 401);
    assert.equal((await get(query, employee)).status, 403);
    assert.equal((await get('/live', platform)).status, 403);
    assert.equal((await get('?start=2026-06-01&end=2026-07-31', merchant)).status, 400);

    const periodResponse = await get(query, merchant);
    assert.equal(periodResponse.status, 200);
    const period = await periodResponse.json();
    const values = items => Object.fromEntries(items.map(item => [item._id, item.count]));
    assert.deepEqual(values(period.statuses), { COMPLETED: 4, CANCELLED: 1 });
    assert.deepEqual(values(period.fulfillment), { DELIVERY: 2, PICKUP: 2, TABLE: 1 });
    assert.deepEqual(values(period.hourly), { 0: 1, 2: 1, 7: 1, 11: 1, 12: 1 });
    assert.deepEqual(period.customers, { total: 1, recurring: 1 });
    assert.ok(!JSON.stringify(period).includes(customerId.toHexString()));

    const liveResponse = await get('/live', merchant);
    assert.equal(liveResponse.status, 200);
    const live = await liveResponse.json();
    assert.deepEqual(values(live.statuses), { PENDING: 1 });
    assert.deepEqual(live.tables, { total: 3, occupied: 2 });
    assert.equal(live.availableProducts, 1);
    assert.equal(live.employeeCount, 1);
    assert.equal(live.recent.length, 6);
    assert.ok(!JSON.stringify(live.recent).includes('private-'));

    const isolatedResponse = await get(query + '&restaurantId=' + own.id, otherMerchant);
    assert.equal(isolatedResponse.status, 200);
    const isolated = await isolatedResponse.json();
    assert.deepEqual(values(isolated.statuses), { PENDING: 1 });
    assert.deepEqual(isolated.customers, { total: 0, recurring: 0 });
  } finally {
    await app.get(getConnectionToken()).dropDatabase();
    await app.close();
  }
});
