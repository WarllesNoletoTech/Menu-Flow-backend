const { describe, before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Test } = require('@nestjs/testing');
const { ValidationPipe } = require('@nestjs/common');
const { ConfigModule } = require('@nestjs/config');
const { JwtService } = require('@nestjs/jwt');
const { getConnectionToken, MongooseModule } = require('@nestjs/mongoose');
const { RestaurantsModule } = require('../dist/restaurants/restaurants.module');

const uri = process.env.MERCHANT_OPERATIONS_TEST_MONGODB_URI;
const root = '/integrations/ifood-widget';
const configPath = root + '/config';
const mine = '/me/ifood-widget';
const binding = (merchantId, revision = 0) => ({ merchantId, storeName: 'Loja iFood', enabled: true, revision });

describe('iFood via HTTP, JWT and MongoDB', { skip: !uri }, () => {
  let app, db, url, admin, ownerA, ownerB, employee, a, b;
  const legacy = randomUUID();

  async function call(path, token, status, body) {
    const response = await fetch(url + '/restaurants' + path, {
      method: body ? 'PATCH' : 'GET',
      headers: { ...(token && { Authorization: 'Bearer ' + token }), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    if (status === 200 && !body) assert.match(response.headers.get('cache-control'), /no-store/);
    return data;
  }

  before(async () => {
    process.env.JWT_SECRET = randomUUID();
    const module = await Test.createTestingModule({ imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
      MongooseModule.forRoot(uri, { dbName: 'ifood_test_' + randomUUID().replaceAll('-', '') }),
      RestaurantsModule,
    ] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
    db = app.get(getConnectionToken());
    await Promise.all(Object.values(db.models).map(model => model.init()));
    [a, b] = await db.model('Restaurant').create([
      { name: 'A', slug: 'a', ifoodWidgetEnabled: true, ifoodWidgetMerchantId: legacy },
      { name: 'B', slug: 'b' },
    ]);
    async function sign(role, restaurantId) {
      const user = await db.model('User').create({ name: role, email: randomUUID() + '@example.test', passwordHash: 'test', role, restaurantId });
      return app.get(JwtService).sign({ sub: user.id, role, restaurantId });
    }
    admin = await sign('SUPER_ADMIN');
    ownerA = await sign('RESTAURANT_ADMIN', a.id);
    ownerB = await sign('RESTAURANT_ADMIN', b.id);
    employee = await sign('EMPLOYEE', b.id);
  });
  after(async () => {
    try { if (db) await db.dropDatabase(); } finally { await app?.close(); }
  });

  test('existing binding is private, scoped by verified membership and initially uses legacy defaults', async () => {
    assert.deepEqual(await call(configPath, admin, 200), { config: null });
    assert.deepEqual(await call(mine, ownerA, 200), { restaurantId: a.id, merchantId: legacy, enabled: true, config: null });
    const other = await call(mine + '?restaurantId=' + a.id, ownerB, 200);
    assert.equal(other.restaurantId, b.id);
    assert.equal(other.merchantId, '');
    assert.equal(other.enabled, false);
    assert.equal(JSON.stringify(await call('/me', ownerB, 200)).includes(legacy), false);
    assert.equal(JSON.stringify(await call('/a', null, 200)).includes(legacy), false);
    await call(mine, employee, 403);
    await call(mine, null, 401);
    await call(root, ownerA, 403);
    await call(configPath, ownerA, 403);
    await call(configPath, ownerA, 403, {});
    await call('/' + a.id + root, ownerB, 403, binding(randomUUID()));
    await call('/me', ownerB, 400, { ifoodWidgetMerchantId: legacy });
  });

  test('global ID changes are validated, audited, versioned and visible dynamically', async () => {
    const config = { name: 'Atendimento', widgetId: randomUUID(), enabled: true, revision: 0 };
    for (const invalid of [{ widgetId: '' }, { name: '  ' }, { enabled: 'false' }, { clientSecret: 'reject' }]) {
      await call(configPath, admin, 400, { ...config, ...invalid });
    }
    const created = await call(configPath, admin, 200, config);
    assert.deepEqual(created, { ...config, revision: 1 });
    await call(configPath, admin, 409, config);
    const changed = await call(configPath, admin, 200, { ...created, widgetId: randomUUID(), enabled: false });
    assert.equal(changed.revision, 2);
    assert.deepEqual((await call(mine, ownerA, 200)).config, changed);
    assert.deepEqual((await call(configPath, admin, 200)).config, changed);
    await call(configPath, admin, 409, created);
    assert.equal(await db.model('AuditLog').countDocuments({ action: 'IFOOD_WIDGET_UPDATED' }), 2);
  });

  test('binding, concurrent update, disabling, duplicates, explicit unlink and reuse', async () => {
    const id = randomUUID(), path = '/' + b.id + root;
    for (const invalid of [{ merchantId: '' }, { storeName: ' ' }, { merchantId: null }, { revision: -1 }, { unlink: true }]) {
      await call(path, admin, 400, { ...binding(id), ...invalid });
    }
    await call(path, admin, 409, binding(legacy.toUpperCase()));
    const created = await call(path, admin, 200, binding(id.toUpperCase()));
    assert.equal(created.merchantId, id);
    assert.ok(created.updatedAt);
    assert.equal((await call(mine, ownerB, 200)).merchantId, id);
    const results = await Promise.all(['Primeiro', 'Segundo'].map(storeName =>
      fetch(url + '/restaurants' + path, {
        method: 'PATCH', headers: { Authorization: 'Bearer ' + admin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...binding(id, 1), storeName, enabled: false }),
      }).then(response => response.status)));
    assert.deepEqual(results.sort(), [200, 409]);
    const item = (await call(root, admin, 200)).find(row => row.restaurantId === b.id);
    assert.equal(item.enabled, false);
    assert.equal(item.revision, 2);
    assert.ok(['Primeiro', 'Segundo'].includes(item.storeName));
    await call('/' + a.id + root, admin, 409, binding(id));
    await call(path, admin, 400, { enabled: false, revision: 2 });
    const unlink = { enabled: false, revision: 2, unlink: true };
    await call(path, admin, 200, unlink);
    await call(path, admin, 409, unlink);
    assert.equal((await call(mine, ownerB, 200)).merchantId, '');
    await call('/' + a.id + root, admin, 200, binding(id));
    assert.equal((await call(mine, ownerA, 200)).merchantId, id);
    assert.equal(await db.model('AuditLog').countDocuments({ targetId: b._id }), 3);
    assert.equal(await db.model('Order').countDocuments(), 0);
    assert.equal(await db.model('RestaurantSettings').countDocuments(), 0);
  });
});
