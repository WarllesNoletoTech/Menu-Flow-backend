// Set DEVELOPMENT_FEE_TEST_MONGODB_URI to a disposable MongoDB server.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { Module, ValidationPipe } = require('@nestjs/common');
const { ConfigModule } = require('@nestjs/config');
const { NestFactory } = require('@nestjs/core');
const { JwtService } = require('@nestjs/jwt');
const { getConnectionToken, getModelToken, MongooseModule } = require('@nestjs/mongoose');
const { Types } = require('mongoose');
const { Role } = require('../dist/common/roles');
const { Category, Order, Payment, Product, Restaurant, RestaurantSettings, User } = require('../dist/common/schemas');
const { OrdersModule } = require('../dist/orders/orders.module');
const { RestaurantsModule } = require('../dist/restaurants/restaurants.module');

const mongoUri = process.env.DEVELOPMENT_FEE_TEST_MONGODB_URI;
const globalPath = '/billing/settings/development-fee';
const storeSettings = (developmentFeeEnabled = false, developmentFeeMode = 'ALL_DIGITAL', aiEnabled = false) => ({
  developmentFeeEnabled,
  developmentFeeMode,
  aiEnabled,
});
const storeView = (flags, developmentFeeCents) => ({ ...flags, developmentFeeCents });
const detailPath = (id) => `/restaurants/${id}/admin-detail`;
const storePath = (id) => `/restaurants/${id}/development-settings`;

test('development fee HTTP and MongoDB integration', {
  skip: mongoUri ? false : 'Set DEVELOPMENT_FEE_TEST_MONGODB_URI to a disposable MongoDB server',
}, async (t) => {
  class TestModule {}
  Module({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        ignoreEnvFile: true,
        skipProcessEnv: true,
        load: [() => ({ JWT_SECRET: 'development-fee-integration-only', FRONTEND_URL: 'https://menu.test', ADMIN_SEED_ENABLED: 'false' })],
      }),
      MongooseModule.forRoot(mongoUri, {
        dbName: `development_fee_test_${randomUUID().replaceAll('-', '')}`,
        retryAttempts: 0,
        serverSelectionTimeoutMS: 5000,
      }),
      RestaurantsModule,
      OrdersModule,
    ],
  })(TestModule);
  const app = await NestFactory.create(TestModule, { logger: false, abortOnError: false });
  const db = app.get(getConnectionToken());
  t.after(async () => {
    try {
      await db.dropDatabase();
    } finally {
      await app.close();
    }
  });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();

  const model = (schema) => app.get(getModelToken(schema.name));
  const restaurants = model(Restaurant);
  const settings = model(RestaurantSettings);
  const users = model(User);
  const revisions = db.collection('development_fee_revisions');
  const developmentSettings = db.collection('restaurant_development_settings');
  await settings.init();
  const [firstStore, secondStore, legacyStore, missingStore] = await restaurants.create([
    { name: 'Primeira loja', slug: 'primeira-loja' },
    { name: 'Segunda loja', slug: 'segunda-loja' },
    { name: 'Loja com vínculo legado', slug: 'loja-legada' },
    { name: 'Loja sem configurações', slug: 'loja-sem-configuracoes' },
  ]);
  await settings.collection.insertMany([
    { restaurantId: firstStore._id, pickupEnabled: true, minimumOrder: 3 },
    { restaurantId: secondStore._id, pickupEnabled: true },
    { restaurantId: legacyStore.id, deliveryEnabled: true, minimumOrder: 7 },
  ]);

  async function actor(name, role, restaurantId) {
    const user = await users.create({ name, role, email: `${randomUUID()}@test.invalid`, passwordHash: 'not-used', restaurantId });
    const token = app.get(JwtService).sign({ sub: user.id, role, ...(restaurantId && { restaurantId: String(restaurantId) }) });
    return { user, token };
  }

  const [admin, secondAdmin, merchant, otherMerchant, employee, customer] = await Promise.all([
    actor('Admin Geral', Role.SUPER_ADMIN),
    actor('Segundo Administrador', Role.SUPER_ADMIN),
    actor('Lojista A', Role.RESTAURANT_ADMIN, firstStore._id),
    actor('Lojista B', Role.RESTAURANT_ADMIN, secondStore._id),
    actor('Funcionário', Role.EMPLOYEE, firstStore._id),
    actor('Cliente', Role.CUSTOMER),
  ]);

  async function request(path, auth, method = 'GET', body) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(auth && { Authorization: `Bearer ${auth.token}` }),
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, headers: res.headers, body: await res.json() };
  }

  async function expectResponse(status, ...args) {
    const response = await request(...args);
    assert.equal(response.status, status, JSON.stringify(response.body));
    return response;
  }

  await t.test('defaults configuram R$ 1,00 e permanecem desligados sem gravar nas lojas existentes', async () => {
    const response = await expectResponse(200, globalPath, admin);
    assert.deepEqual(response.body, { amountCents: 100, history: [], nextBefore: null });
    assert.match(response.headers.get('cache-control'), /no-store/);
    for (const store of [firstStore, secondStore, legacyStore, missingStore]) {
      const detail = await expectResponse(200, detailPath(store.id), admin);
      assert.deepEqual(detail.body.developmentSettings, storeView(storeSettings(), 100));
    }
    const owned = await expectResponse(200, '/restaurants/me', merchant);
    assert.deepEqual(owned.body.developmentSettings, storeView(storeSettings(), 100));
    assert.equal((await expectResponse(200, detailPath(firstStore.id), admin)).body.settings.minimumOrder, 3);
    assert.equal(await revisions.countDocuments(), 0);
    assert.equal(await developmentSettings.countDocuments(), 0);
    assert.equal(await settings.collection.countDocuments(), 3);

    const created = await expectResponse(201, '/restaurants', admin, 'POST', { name: 'Loja nova', slug: 'loja-nova' });
    const detail = await expectResponse(200, detailPath(created.body._id), admin);
    assert.deepEqual(detail.body.developmentSettings, storeView(storeSettings(), 100));
  });

  await t.test('valida papéis, escopo do lojista e valores aceitos pelo backend', async () => {
    await expectResponse(401, globalPath);
    await expectResponse(401, storePath(firstStore.id), undefined, 'PATCH', storeSettings());
    for (const auth of [merchant, employee, customer]) {
      await expectResponse(403, globalPath, auth);
      await expectResponse(403, globalPath, auth, 'PATCH', { amountCents: 200 });
      await expectResponse(403, storePath(firstStore.id), auth, 'PATCH', storeSettings());
    }
    await expectResponse(403, detailPath(firstStore.id), otherMerchant);
    await expectResponse(403, '/restaurants/me', employee);
    await expectResponse(400, '/restaurants/me/settings', merchant, 'PATCH', storeSettings(true, 'AI_ONLY', true));
    await expectResponse(400, '/restaurants/me', merchant, 'PATCH', { aiEnabled: true });
    for (const invalid of [{}, { amountCents: -1 }, { amountCents: 1.5 }, { amountCents: '100' }, { amountCents: Number.MAX_SAFE_INTEGER + 1 }, { amountCents: 100, administratorId: admin.user.id }]) {
      await expectResponse(400, globalPath, admin, 'PATCH', invalid);
    }
    await expectResponse(400, `${globalPath}?before=abc`, admin);
    await expectResponse(400, storePath(firstStore.id), admin, 'PATCH', { ...storeSettings(), developmentFeeCents: 999 });
    await expectResponse(400, storePath(firstStore.id), admin, 'PATCH', { ...storeSettings(), developmentFeeMode: 'OTHER' });
    await expectResponse(400, storePath(firstStore.id), admin, 'PATCH', { developmentFeeEnabled: true });
    assert.equal(await revisions.countDocuments(), 0);
  });

  await t.test('taxa, escopo e IA são independentes e o valor vigente é compartilhado', async () => {
    const forFirst = storeSettings(true, 'AI_ONLY', false);
    const forSecond = storeSettings(false, 'ALL_DIGITAL', true);
    assert.deepEqual((await expectResponse(200, storePath(firstStore.id), admin, 'PATCH', forFirst)).body, storeView(forFirst, 100));
    assert.deepEqual((await expectResponse(200, storePath(secondStore.id), admin, 'PATCH', forSecond)).body, storeView(forSecond, 100));
    assert.deepEqual((await expectResponse(200, '/restaurants/me', otherMerchant)).body.developmentSettings, storeView(forSecond, 100));
    const forBoth = storeSettings(true, 'ALL_DIGITAL', true);
    await expectResponse(200, storePath(secondStore.id), admin, 'PATCH', forBoth);

    const changed = (await expectResponse(200, globalPath, admin, 'PATCH', { amountCents: 125 })).body;
    assert.equal(changed.amountCents, 125);
    assert.equal(changed.history.length, 1);
    const [entry] = changed.history;
    assert.equal(entry.previousAmountCents, 100);
    assert.equal(entry.amountCents, 125);
    assert.equal(entry.administratorId, admin.user.id);
    assert.equal(entry.administratorName, admin.user.name);
    assert.equal(new Date(entry.changedAt).toISOString(), entry.changedAt);

    assert.deepEqual((await expectResponse(200, '/restaurants/me', merchant)).body.developmentSettings, storeView(forFirst, 125));
    assert.deepEqual((await expectResponse(200, '/restaurants/me', otherMerchant)).body.developmentSettings, storeView(forBoth, 125));
    assert.deepEqual((await expectResponse(200, detailPath(firstStore.id), admin)).body.developmentSettings, storeView(forFirst, 125));
    assert.equal(await developmentSettings.countDocuments({ developmentFeeCents: { $exists: true } }), 0);

    await expectResponse(200, '/restaurants/me/settings', merchant, 'PATCH', { pickupEnabled: true, preparationMinutes: 25 });
    const detail = (await expectResponse(200, detailPath(firstStore.id), admin)).body;
    assert.equal(detail.settings.preparationMinutes, 25);
    assert.equal(detail.settings.minimumOrder, 3);
    assert.deepEqual(detail.developmentSettings, storeView(forFirst, 125));
  });

  await t.test('persiste loja com BSON legado e concorrência em loja sem configurações', async () => {
    const flags = storeSettings(true, 'ALL_DIGITAL', false);
    const legacyBefore = await settings.collection.findOne({ restaurantId: legacyStore.id });
    assert.deepEqual((await expectResponse(200, storePath(legacyStore.id), admin, 'PATCH', flags)).body, storeView(flags, 125));
    assert.deepEqual((await expectResponse(200, detailPath(legacyStore.id), admin)).body.developmentSettings, storeView(flags, 125));
    assert.deepEqual(await settings.collection.findOne({ restaurantId: legacyStore.id }), legacyBefore);
    assert.equal(await settings.collection.countDocuments({ restaurantId: legacyStore._id }), 0);
    // An operational upsert can later introduce an ObjectId-linked settings document.
    await settings.collection.insertOne({ restaurantId: legacyStore._id, printerEnabled: true });
    assert.deepEqual((await expectResponse(200, detailPath(legacyStore.id), admin)).body.developmentSettings, storeView(flags, 125));

    await Promise.all(Array.from({ length: 4 }, () => expectResponse(200, storePath(missingStore.id), admin, 'PATCH', flags)));
    assert.equal(await developmentSettings.countDocuments({ _id: missingStore._id }), 1);
    assert.equal(await settings.collection.countDocuments({ restaurantId: missingStore._id }), 0);
    assert.deepEqual((await expectResponse(200, detailPath(missingStore.id), admin)).body.developmentSettings, storeView(flags, 125));
  });

  await t.test('registra mudanças concorrentes em ordem, sem duplicar gravações do mesmo valor', async () => {
    const amounts = [0, 201, 202, 203, 204];
    await Promise.all(amounts.map((amountCents) => expectResponse(200, globalPath, secondAdmin, 'PATCH', { amountCents })));
    const current = (await expectResponse(200, globalPath, admin)).body;
    const history = [...current.history].reverse();
    assert.equal(history.length, amounts.length + 1);
    assert.deepEqual(new Set(history.slice(1).map((item) => item.amountCents)), new Set(amounts));
    for (let index = 1; index < history.length; index += 1) {
      assert.equal(history[index].revision, history[index - 1].revision + 1);
      assert.equal(history[index].previousAmountCents, history[index - 1].amountCents);
      assert.equal(history[index].administratorId, secondAdmin.user.id);
      assert.equal(history[index].administratorName, secondAdmin.user.name);
    }
    assert.equal(current.amountCents, history.at(-1).amountCents);
    await Promise.all(Array.from({ length: 3 }, () => expectResponse(200, globalPath, admin, 'PATCH', { amountCents: current.amountCents })));
    assert.equal(await revisions.countDocuments(), history.length);
  });

  await t.test('histórico paginado conserva todas as revisões e informa o valor vigente', async () => {
    for (let amountCents = 501; amountCents <= 527; amountCents += 1) {
      await expectResponse(200, globalPath, admin, 'PATCH', { amountCents });
    }
    const firstPage = (await expectResponse(200, globalPath, admin)).body;
    assert.equal(firstPage.amountCents, 527);
    assert.notEqual(firstPage.nextBefore, null);
    const olderPage = (await expectResponse(200, `${globalPath}?before=${firstPage.nextBefore}`, admin)).body;
    assert.equal(olderPage.amountCents, firstPage.amountCents);
    assert.equal(olderPage.nextBefore, null);
    const all = [...firstPage.history, ...olderPage.history];
    const persisted = await revisions.find({}).sort({ _id: -1 }).toArray();
    assert.deepEqual(all.map((record) => record.revision), persisted.map((record) => record._id));
    assert.equal(all.at(-1).previousAmountCents, 100);
  });

  await t.test('cardápio e checkout continuam sem cobrar a taxa de desenvolvimento', async () => {
    const flags = storeSettings(true, 'ALL_DIGITAL', true);
    await expectResponse(200, storePath(firstStore.id), admin, 'PATCH', flags);
    const rid = firstStore._id;
    const openingHours = Array.from({ length: 7 }, (_, dayOfWeek) => ({
      dayOfWeek,
      isOpen: true,
      periods: [{ openTime: '00:00', closeTime: '12:00' }, { openTime: '12:00', closeTime: '00:00' }],
    }));
    await settings.updateOne({ restaurantId: rid }, { $set: { openingHours } });
    const category = await model(Category).create({ restaurantId: rid, name: 'Cardápio' });
    const product = await model(Product).create({ restaurantId: rid, categoryId: category._id, name: 'Lanche', price: 25, priceCents: 2500 });
    await model(Payment).create({ restaurantId: rid, name: 'Dinheiro', method: 'CASH' });

    const menu = (await expectResponse(200, `/restaurants/${firstStore.slug}`)).body;
    assert.equal(menu.customerServiceFeeCents, 0);
    assert.equal(Object.hasOwn(menu, 'developmentSettings'), false);
    const order = (await expectResponse(201, `/restaurants/${firstStore.id}/orders`, undefined, 'POST', {
      customerName: 'Cliente Teste',
      phone: '5511999999999',
      fulfillment: 'PICKUP',
      paymentMethod: 'CASH',
      items: [{ productId: product.id, quantity: 1 }],
    })).body;
    assert.equal(order.totalCents, 2500);
    assert.equal(order.customerServiceFeeCents, 0);
    const stored = await model(Order).findById(order._id).lean();
    assert.equal(stored.totalCents, 2500);
    assert.equal(Object.hasOwn(stored, 'developmentFeeCents'), false);
  });
});
