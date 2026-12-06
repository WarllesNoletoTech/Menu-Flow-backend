const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { Module, ValidationPipe } = require('@nestjs/common');
const { ConfigModule } = require('@nestjs/config');
const { NestFactory } = require('@nestjs/core');
const { JwtService } = require('@nestjs/jwt');
const { MongooseModule, getConnectionToken, getModelToken } = require('@nestjs/mongoose');
const { Types } = require('mongoose');
const { AdminAnalyticsModule } = require('../dist/admin-analytics/admin-analytics.module');
const { adminAnalyticsPeriod } = require('../dist/admin-analytics/admin-analytics.service');
const { Role } = require('../dist/common/roles');
const { BillingInvoice, EstablishmentTypeDefinition, Order, Restaurant, RestaurantSettings, TableSession, User } = require('../dist/common/schemas');
const { RestaurantDevelopmentSettings } = require('../dist/restaurants/restaurant-development-settings.schema');
const { WhatsappConnection, WhatsappMessage } = require('../dist/whatsapp/whatsapp.schemas');

test('analytics validates date intervals and compares equivalent calendar days in São Paulo', () => {
  const period = adminAnalyticsPeriod('2026-11-01', '2026-11-03');
  assert.equal(period.current.start.toISOString(), '2026-11-01T03:00:00.000Z');
  assert.equal(period.current.end.toISOString(), '2026-11-04T02:59:59.999Z');
  assert.equal(period.previousStart, '2026-10-29');
  assert.equal(period.previousEnd, '2026-10-31');
  assert.deepEqual(period.keys, ['2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03']);
  assert.throws(() => adminAnalyticsPeriod('2026-02-30', '2026-03-01'), { status: 400 });
  assert.throws(() => adminAnalyticsPeriod('2025-01-01', '2026-12-31'), { status: 400 });
  assert.throws(() => adminAnalyticsPeriod('2026-12-31', '2026-01-01'), { status: 400 });
});

const mongoUri = process.env.ADMIN_ANALYTICS_TEST_MONGODB_URI || process.env.DEVELOPMENT_FEE_TEST_MONGODB_URI;
test('admin analytics enforces roles and aggregates real Mongo sales, connections, operations and legacy records', {
  skip: mongoUri ? false : 'Configure ADMIN_ANALYTICS_TEST_MONGODB_URI for isolated Mongo integration',
}, async t => {
  class TestApp {}
  Module({ imports: [
    ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ JWT_SECRET: 'admin-analytics-test-only' })] }),
    MongooseModule.forRoot(mongoUri, { dbName: 'admin_analytics_' + randomUUID().replaceAll('-', ''), retryAttempts: 0 }),
    AdminAnalyticsModule,
  ] })(TestApp);
  const app = await NestFactory.create(TestApp, { logger: false, abortOnError: false });
  const connection = app.get(getConnectionToken());
  t.after(async () => {
    try {
      await connection.dropDatabase();
    } finally {
      await app.close();
    }
  });
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  const model = definition => app.get(getModelToken(definition.name));

  const [admin, merchant] = await model(User).create([
    { name: 'Admin', role: Role.SUPER_ADMIN, email: 'admin@test.invalid', passwordHash: 'not-used' },
    { name: 'Lojista', role: Role.CUSTOMER, email: 'user@test.invalid', passwordHash: 'not-used' },
  ]);
  const jwt = app.get(JwtService);
  const adminToken = jwt.sign({ sub: admin.id, role: Role.SUPER_ADMIN });
  const merchantToken = jwt.sign({ sub: merchant.id, role: Role.CUSTOMER });

  const segment = await model(EstablishmentTypeDefinition).create({
    name: 'Pizzaria', slug: 'pizzaria', normalizedName: 'pizzaria', createdBy: admin._id,
  });
  const storeA = new Types.ObjectId();
  const storeB = new Types.ObjectId();
  const created = new Date('2026-11-03T12:00:00Z');
  const completed = new Date('2026-11-03T15:20:00Z');
  const synced = new Date('2026-11-03T15:00:00Z');
  await model(Restaurant).collection.insertMany([
    { _id: storeA, name: 'Loja A', slug: 'loja-a', city: 'São Paulo', state: 'SP', open: true, blocked: false, createdAt: created, establishmentTypeId: segment.id },
    { _id: storeB, name: 'Loja B', slug: 'loja-b', city: 'Curitiba', state: 'PR', open: false, blocked: false, createdAt: new Date('2026-10-31T16:00:00Z'), establishmentType: 'RESTAURANT' },
  ]);
  await model(User).collection.insertOne({ name: 'Equipe', email: 'staff@test.invalid', role: Role.EMPLOYEE, restaurantId: storeA.toHexString() });
  await model(Order).collection.insertMany([
    { restaurantId: storeA, orderNumber: 'MF-TOTAL', fulfillment: 'DELIVERY', status: 'COMPLETED', createdAt: created, completedAt: completed, totalCents: 5125, developmentFeeCents: 125, rappidexDeliveryId: 'rappidex-a', rappidexStatus: 'FINALIZADO', rappidexSyncedAt: synced },
    { restaurantId: storeA, orderNumber: 'MF-TABLE', fulfillment: 'TABLE', status: 'COMPLETED', createdAt: created, completedAt: completed, totalCents: 4500, developmentFeeCents: 99 },
    { restaurantId: storeA, orderNumber: 'MF-CANCEL', fulfillment: 'PICKUP', status: 'CANCELLED', createdAt: created, completedAt: completed, totalCents: 3200, developmentFeeCents: 125 },
    { restaurantId: storeB.toHexString(), orderNumber: 'MF-LEGACY', fulfillment: 'PICKUP', status: 'COMPLETED', createdAt: created, completedAt: completed, total: 15.5, customerServiceFeeCents: 50 },
    { restaurantId: storeA, orderNumber: 'MF-PREVIOUS', fulfillment: 'PICKUP', status: 'COMPLETED', createdAt: new Date('2026-11-01T16:00:00Z'), completedAt: new Date('2026-11-01T16:00:00Z'), totalCents: 1200 },
  ]);
  await model(TableSession).collection.insertOne({ restaurantId: storeA, status: 'CLOSED', closedAt: completed, totalCents: 4900 });
  await model(BillingInvoice).collection.insertMany([
    { restaurantId: storeA, status: 'PAID', paidAt: created, dueDate: created, period: '2026-10', amountCents: 4990 },
    { restaurantId: storeB, status: 'OVERDUE', dueDate: created, period: '2026-10', amountCents: 7990 },
  ]);
  await model(RestaurantSettings).collection.insertOne({ restaurantId: storeA, rappidexEnabled: true });
  await model(RestaurantDevelopmentSettings).create({ _id: storeA, aiEnabled: true });
  await model(WhatsappConnection).collection.insertOne({ restaurantId: storeA, phoneNumberId: '12345', encryptedToken: 'fixture-token-excluded', verifiedAt: created });
  const now = new Date();
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', dateStyle: 'short' }).format(now);
  const conversation = new Types.ObjectId();
  await model(WhatsappMessage).collection.insertMany([
    { restaurantId: storeA, conversationId: conversation, key: 'in:message', direction: 'IN', status: 'processed', text: 'incoming content', createdAt: now },
    { restaurantId: storeA, conversationId: conversation, key: 'bot:message', direction: 'OUT', status: 'sent', text: 'sensitive item', createdAt: now },
    { restaurantId: storeA, conversationId: conversation, key: 'manual:message', direction: 'OUT', status: 'read', text: 'sensitive item', createdAt: now },
    { restaurantId: storeA, conversationId: conversation, key: 'manual:pending', direction: 'OUT', status: 'pending', text: 'not sent', createdAt: now },
  ]);

  async function request(path, token = adminToken) {
    const response = await fetch(base + path, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }

  const range = '?start=2026-11-02&end=2026-11-03';
  const root = '/admin/analytics';
  assert.equal((await request(root + range, '')).status, 401);
  assert.equal((await request(root + range, merchantToken)).status, 403);
  assert.equal((await request(root + '/rappidex' + range, merchantToken)).status, 403);
  assert.equal((await request(root + '?start=2026-02-30&end=2026-04-01')).status, 400);
  const { status, headers, body } = await request(root + range);
  assert.equal(status, 200, JSON.stringify(body));
  assert.match(headers.get('cache-control'), /no-store/);
  assert.deepEqual(body.stores.byType.map(item => item.label).sort(), ['Pizzaria', 'Restaurante']);
  assert.equal(body.current.placedOrders, 4);
  assert.equal(body.current.completedOrders, 3);
  assert.equal(body.current.cancelledOrders, 1);
  assert.equal(body.current.merchantVolumeCents, 11400);
  assert.equal(body.current.monthlyPaidCents, 4990);
  assert.equal(body.current.newStores, 1);
  assert.equal(body.previous.placedOrders, 1);
  assert.equal(body.previous.merchantVolumeCents, 1200);
  assert.equal(body.previous.newStores, 1);
  assert.equal(body.developmentFees.amountCents, 125);
  assert.deepEqual(body.developmentFees.byStore, [{ restaurantId: String(storeA), name: 'Loja A', orderCount: 1, amountCents: 125 }]);
  assert.deepEqual(body.developmentFees.daily.map(point => point.amountCents), [0, 125]);
  assert.equal(body.whatsappConnected, 1);
  assert.equal(body.aiConfigured, 1);
  assert.ok(!JSON.stringify(body).includes('fixture-token-excluded'));
  assert.deepEqual(body.invoiceDueStatuses.map(item => item.status).sort(), ['OVERDUE', 'PAID']);

  const scoped = await request(root + range + '&state=SP&city=' + encodeURIComponent('São Paulo') + '&restaurantId=' + storeA);
  assert.equal(scoped.status, 200);
  assert.equal(scoped.body.users, 1);
  assert.equal(scoped.body.stores.total, 1);
  assert.equal(scoped.body.current.placedOrders, 3);
  assert.equal(scoped.body.current.merchantVolumeCents, 9900);

  const delivery = await request(root + '/rappidex' + range + '&restaurantId=' + storeA);
  assert.equal(delivery.status, 200, JSON.stringify(delivery.body));
  assert.equal(delivery.body.sent, 1);
  assert.equal(delivery.body.delivered, 1);
  assert.equal(delivery.body.averageFromSyncMinutes, 20);
  assert.equal(delivery.body.latest[0].orderNumber, 'MF-TOTAL');

  const whatsapp = await request(root + '/whatsapp?start=' + today + '&end=' + today + '&restaurantId=' + storeA);
  assert.equal(whatsapp.status, 200, JSON.stringify(whatsapp.body));
  assert.equal(whatsapp.body.incoming, 1);
  assert.equal(whatsapp.body.outgoing, 2);
  assert.equal(whatsapp.body.manual, 1);
  assert.equal(whatsapp.body.automatic, 1);
  assert.equal(whatsapp.body.conversations, 1);
  assert.ok(!JSON.stringify(whatsapp.body).includes('sensitive item'));
});
