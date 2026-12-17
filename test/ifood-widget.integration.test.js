const { describe, before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, randomUUID } = require('node:crypto');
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
    app = module.createNestApplication({ rawBody: true });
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

  test('agenda local salva pelo lojista vale no painel, no cardápio e em Pedidos, isolada por loja', async t => {
    const settings = db.model('RestaurantSettings');
    t.after(async () => { await settings.deleteOne({ restaurantId: a._id }); });
    const days = Array.from({ length: 7 }, (_, dayOfWeek) => ({
      dayOfWeek, isOpen: true,
      periods: [{ openTime: '00:00', closeTime: '12:00' }, { openTime: '12:00', closeTime: '00:00' }],
    }));
    const reception = async token => {
      const response = await fetch(url + '/order-reception', { headers: { Authorization: 'Bearer ' + token } });
      assert.equal(response.status, 200);
      return response.json();
    };
    await call('/me/business-hours', ownerA, 200, { days });
    assert.deepEqual((await call('/me/business-hours', ownerA, 200)).days, days);
    assert.equal((await call('/me', ownerA, 200)).establishment.openingStatus.status, 'OPEN');
    assert.equal((await call('/a', null, 200)).canAcceptOrdersNow, true);
    const status = await reception(ownerA);
    assert.equal(status.hours, 'OPEN');
    assert.equal(status.receiving, true);
    assert.equal((await reception(ownerB)).hours, 'UNCONFIGURED');
    const closed = days.map(({ dayOfWeek }) => ({ dayOfWeek, isOpen: false, periods: [] }));
    await call('/me/business-hours', ownerA, 200, { days: closed });
    assert.equal((await reception(ownerA)).hours, 'CLOSED');
    assert.equal((await call('/me', ownerA, 200)).establishment.canAcceptOrdersNow, false);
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

  test('PDV opt-in, isolated reads, authorized polling, replay, out-of-order events and no delivery', async t => {
    const { IfoodOrders } = require('../dist/restaurants/ifood-orders');
    const service = app.get(IfoodOrders);
    const merchantId = randomUUID(), orderId = randomUUID(), path = '/me/ifood-orders';
    const source = '/' + b.id + root;
    const before = (await call(root, admin, 200)).find(s => s.restaurantId === b.id);
    const linked = await call(source, admin, 200, { ...binding(merchantId, before.revision), enabled: false, pdvEnabled: true });
    assert.equal(linked.pdvEnabled, true);
    assert.equal(linked.enabled, false);
    assert.equal((await call(path, ownerB, 200)).enabled, false);
    await call(path, employee, 403);
    await call(path, admin, 403);
    const original = global.fetch;
    const now = Date.now() + 1000;
    const placed = { id: randomUUID(), orderId, merchantId, fullCode: 'PLACED', createdAt: new Date(now).toISOString() };
    const confirmed = { ...placed, id: randomUUID(), fullCode: 'CONFIRMED', createdAt: new Date(now + 1000).toISOString() };
    const other = { ...placed, id: randomUUID(), merchantId: randomUUID() };
    const invalid = { ...placed, id: randomUUID(), orderId: randomUUID() };
    const ack = [];
    let oauth = 0, reads = 0;
    t.mock.method(global, 'fetch', async (url, options) => {
      if (url.startsWith('http://127.0.0.1:')) return original(url, options);
      assert.ok(url.startsWith('https://merchant-api.ifood.com.br/'));
      if (url.endsWith('/oauth/token')) {
        oauth++;
        assert.equal(options.body.get('clientSecret'), 'test-secret');
        return Response.json({ accessToken: 'test-access', expiresIn: 3600 });
      }
      assert.equal(options.headers.Authorization, 'Bearer test-access');
      if (url.endsWith('events:polling')) {
        assert.equal(options.headers['x-polling-merchants'], merchantId);
        return Response.json([other, invalid, confirmed, placed]);
      }
      if (url.endsWith('/acknowledgment')) {
        ack.push(...JSON.parse(options.body));
        return new Response(null, { status: 202 });
      }
      assert.ok(url.includes('/order/v1.0/orders/'));
      reads++;
      return Response.json({ id: url.split('/').pop(), displayId: '001', merchant: { id: url.endsWith(orderId) ? merchantId : other.merchantId },
        customer: { name: 'private-customer' }, total: { orderAmount: 13.50 }, createdAt: placed.createdAt, items: [{ name: 'Item', quantity: 2 }] });
    });
    await service.poll();
    assert.equal(oauth, 0);
    Object.assign(process.env, { IFOOD_PDV_ENABLED: 'true', IFOOD_CLIENT_ID: 'test-client', IFOOD_CLIENT_SECRET: 'test-secret' });
    t.after(() => { for (const k of ['IFOOD_CLIENT_ID','IFOOD_CLIENT_SECRET','IFOOD_PDV_ENABLED']) delete process.env[k]; });
    await service.poll();
    await service.poll();
    assert.deepEqual(ack, [{ id: confirmed.id }, { id: placed.id }]);
    assert.equal(oauth, 1);
    assert.equal(reads, 2);
    await db.model('Restaurant').updateOne({ _id: b._id }, { $unset: { ifoodPollAfter: 1 } });
    await service.poll();
    assert.equal(ack.length, 4);
    const result = await call(path, ownerB, 200);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].totalCents, 1350);
    assert.equal(result.items[0].status, 'Confirmado');
    assert.doesNotMatch(JSON.stringify(result), /private-customer|test-secret|test-access/);
    assert.deepEqual((await call(path + '?restaurantId=' + b.id, ownerA, 200)).items, []);
    assert.equal(await db.model('Order').countDocuments(), 0);
    await call(source, admin, 200, { unlink: true, enabled: false, revision: linked.revision });
    assert.deepEqual(await call(path, ownerB, 200), { enabled: false, items: [] });
  });
  test('global KEEPALIVE works without merchants and requires the configured signing key', async t => {
    const endpoint = url + '/integrations/ifood/webhook';
    const oauth = randomUUID(), signing = randomUUID();
    const env = { IFOOD_PDV_ENABLED: 'true', IFOOD_CLIENT_ID: 'demo', IFOOD_CLIENT_SECRET: oauth,
      IFOOD_EVENT_MODE: 'webhook', IFOOD_WEBHOOK_SECRET: signing };
    Object.assign(process.env, env);
    t.after(() => { for (const k of Object.keys(env)) delete process.env[k]; });
    const send = (data, key = signing) => {
      const body = JSON.stringify(data);
      const headers = { 'Content-Type': 'application/json' };
      if (key) headers['X-IFood-Signature'] = createHmac('sha256', key).update(body).digest('hex');
      return fetch(endpoint, { method: 'POST', body, headers });
    };
    const ping = { code: 'KEEPALIVE', fullCode: 'KEEPALIVE' };
    assert.equal((await send(ping, null)).status, 401);
    assert.equal((await send(ping, oauth)).status, 401);
    for (const data of [ping, { fullCode: 'KEEPALIVE' }, { code: 'KEEPALIVE', metadata: {} }]) {
      const response = await send(data);
      assert.equal(response.status, 202);
      assert.equal(await response.text(), '');
    }
    assert.equal((await send({ ...ping, merchantIds: 'invalid' })).status, 400);
    assert.equal((await send({ fullCode: 'PLACED' })).status, 400);
    assert.equal(await db.model('IfoodWebhookEvent').countDocuments(), 0);
    const info = await fetch(endpoint);
    assert.equal(info.status, 200);
    const message = await info.text();
    assert.match(message, /POST/);
    assert.ok(!message.includes(oauth) && !message.includes(signing));
    delete process.env.IFOOD_WEBHOOK_SECRET;
    assert.equal((await send(ping, oauth)).status, 202);
  });

  test('signed iFood webhook, retries, grouped PDV, replay and revoked bindings', async t => {
    const { IfoodWebhook } = require('../dist/restaurants/ifood-webhook');
    const { IfoodOrders } = require('../dist/restaurants/ifood-orders');
    const { OrdersGateway } = require('../dist/orders/orders.gateway');
    const worker = app.get(IfoodWebhook);
    const queue = db.model('IfoodWebhookEvent');
    const merchantId = randomUUID(), orderId = randomUUID(), secret = randomUUID();
    const signature = raw => createHmac('sha256', secret).update(raw).digest('hex');
    const post = (event, custom) => {
      const body = JSON.stringify(event, null, 2);
      return fetch(url + '/integrations/ifood/webhook', { method: 'POST', body, headers: {
        'content-type': 'application/json', 'x-ifood-signature': custom ?? signature(body),
      } });
    };
    const since = new Date(Date.now() - 60000);
    await db.model('Restaurant').updateOne({ _id: b._id }, { $set: { ifoodPdvSince: since, ifoodWidgetMerchantId: merchantId } });
    const placed = { id: randomUUID(), merchantId, orderId, code: 'PLC', fullCode: 'PLACED',
      createdAt: new Date().toISOString(), metadata: { customer: 'sensitive' } };
    const env = { IFOOD_CLIENT_SECRET: secret, IFOOD_CLIENT_ID: 'demo', IFOOD_PDV_ENABLED: 'true', IFOOD_EVENT_MODE: 'polling' };
    Object.assign(process.env, env);
    t.after(() => { for (const k of Object.keys(env)) delete process.env[k]; });
    assert.equal((await post(placed)).status, 503);
    process.env.IFOOD_EVENT_MODE = 'webhook';
    assert.equal((await post(placed, '')).status, 401);
    assert.equal((await post(placed, signature(JSON.stringify(placed)))).status, 401);
    assert.equal((await post({ ...placed, orderId: 'wrong' })).status, 400);
    const ping = await post({ code: 'KEEPALIVE', merchantIds: [merchantId, randomUUID()] });
    assert.equal(ping.status, 202);
    assert.deepEqual(await ping.json(), { merchantIds: [merchantId] });
    const nested = await post({ fullCode: 'KEEPALIVE', metadata: { merchantIds: [merchantId, randomUUID()] } });
    assert.deepEqual(await nested.json(), { merchantIds: [merchantId] });
    assert.equal((await post({ ...placed, merchantId: randomUUID() })).status, 202);
    await post({ ...placed, createdAt: new Date(since.getTime() - 1000).toISOString() });
    await post({ ...placed, fullCode: 'UNSUPPORTED' });
    assert.equal(await queue.countDocuments(), 0);
    const original = global.fetch, outgoing = [], signals = [];
    t.mock.method(app.get(OrdersGateway), 'notifyIfoodChange', id => signals.push(id));
    let fail = true;
    t.mock.method(global, 'fetch', async (path, options) => {
      if (path.startsWith(url)) return original(path, options);
      outgoing.push(path);
      if (path.endsWith('/oauth/token')) return Response.json({ accessToken: 'demo', expiresIn: 3600 });
      if (fail) { fail = false; return new Response(null, { status: 503 }); }
      return Response.json({ id: orderId, displayId: '4746', test: true, merchant: { id: merchantId },
        customer: { name: 'sensitive' }, createdAt: placed.createdAt, total: { orderAmount: 27 }, items: [{ name: 'Pizza', quantity: 1 }] });
    });
    await app.get(IfoodOrders).poll();
    const received = await Promise.all([post(placed), post(placed)]);
    assert.deepEqual(received.map(r => r.status), [202, 202]);
    assert.equal(await queue.countDocuments(), 1);
    assert.doesNotMatch(JSON.stringify(await queue.find().lean()), /sensitive/);
    assert.deepEqual(outgoing, []);
    await worker.drain();
    assert.equal((await queue.findOne().lean()).attempts, 1);
    assert.deepEqual(signals, []);
    await queue.updateOne({}, { $set: { nextAttemptAt: new Date() } });
    await worker.drain();
    const path = '/me/ifood-orders?group=';
    const pending = await call(path + 'pending&limit=1', ownerB, 200);
    assert.deepEqual(pending.counts, { pending: 1, inProgress: 0, completed: 0, cancelled: 0 });
    assert.equal(pending.items[0].displayId, '4746');
    assert.equal(pending.items[0].test, true);
    assert.deepEqual(pending.items[0].actions, ['confirm', 'requestCancellation']);
    assert.equal(pending.items[0].totalCents, 2700);
    assert.doesNotMatch(JSON.stringify(pending), /sensitive/);
    assert.deepEqual((await call(path + 'pending&restaurantId=' + b.id, ownerA, 200)).items, []);
    await call(path + 'pending&limit=5000', ownerB, 400);
    await call(path + 'invalid', ownerB, 400);
    await call(path + 'pending', employee, 403);
    await post(placed);
    await worker.drain();
    assert.deepEqual(signals, [b.id]);
    let seq = 0;
    for (const [code, group] of [['CONFIRMED', 'in_progress'], ['CANCELLED', 'cancelled']]) {
      await post({ ...placed, id: randomUUID(), fullCode: code, createdAt: new Date(Date.now() + (++seq * 1000)).toISOString() });
      await worker.drain();
      const page = await call(path + group, ownerB, 200);
      assert.equal(page.items.length, 1);
      assert.equal(page.counts.pending, 0);
    }
    await post({ ...placed, id: randomUUID() });
    await worker.drain();
    assert.equal((await call(path + 'cancelled&start=2000-01-01&end=2000-01-02', ownerB, 200)).items.length, 0);
    assert.equal((await call(path + 'cancelled', ownerB, 200)).items.length, 1);
    assert.equal(await db.model('IfoodOrder').countDocuments({ merchantId }), 1);
    assert.equal(await db.model('Order').countDocuments(), 0);
    await post({ ...placed, id: randomUUID(), orderId: randomUUID() });
    await db.model('Restaurant').updateOne({ _id: b._id }, { $unset: { ifoodPdvSince: 1 } });
    await worker.drain();
    assert.equal(await queue.countDocuments({ nextAttemptAt: { $exists: true } }), 0);
    assert.deepEqual(signals, [b.id, b.id, b.id]);
    // OAuth may already be cached from the polling test.
    assert.equal(outgoing.filter(path => path.endsWith('/orders/' + orderId)).length, 4);
    assert.ok(outgoing.filter(path => path.endsWith('/oauth/token')).length <= 1);
    assert.ok(outgoing.every(path => path.endsWith('/oauth/token') || path.endsWith('/orders/' + orderId)));
  });
  test('default PDV commands require a current test order, owner, event and official cancellation reason', async t => {
    const merchantId = randomUUID(), orderId = randomUUID(), eventId = randomUUID();
    const source = '/me/ifood-orders/' + orderId;
    const env = { IFOOD_PDV_ENABLED: 'true', IFOOD_CLIENT_ID: 'demo', IFOOD_CLIENT_SECRET: randomUUID() };
    Object.assign(process.env, env);
    t.after(() => { for (const k of Object.keys(env)) delete process.env[k]; });
    await db.model('Restaurant').updateOne({ _id: b._id }, {
      $set: { ifoodPdvSince: new Date(Date.now() - 60000), ifoodWidgetMerchantId: merchantId },
    });
    const row = await db.model('IfoodOrder').create({
      orderId, eventId, merchantId, restaurantId: b._id, eventAt: new Date(), placedAt: new Date(),
      displayId: '4746', status: 'Recebido', test: false, items: [{ name: 'Pizza', quantity: 2 }], totalCents: 2700,
    });
    const original = global.fetch, posts = [];
    let reject = false;
    t.mock.method(global, 'fetch', async (path, options) => {
      if (path.startsWith(url)) return original(path, options);
      if (path.endsWith('/oauth/token')) return Response.json({ accessToken: 'demo', expiresIn: 3600 });
      assert.ok(path.startsWith('https://merchant-api.ifood.com.br/order/v1.0/orders/' + orderId + '/'));
      if (path.endsWith('/cancellationReasons')) return Response.json([{ cancelCodeId: '501', description: 'Loja fechada' }]);
      assert.equal(options.method, 'POST');
      posts.push([path.split('/').pop(), options.body && JSON.parse(options.body)]);
      return new Response(null, { status: reject ? 400 : 202 });
    });
    const send = async (action, args = {}, token = ownerB) => (await fetch(url + '/restaurants' + source + '/actions', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId, action, ...args }),
    })).status;
    assert.equal(await send('confirm'), 404);
    await row.updateOne({ $set: { test: true } });
    assert.equal(await send('confirm', {}, ownerA), 404);
    assert.equal(await send('confirm', {}, employee), 403);
    assert.equal(await send('confirm', {}, admin), 403);
    assert.equal(await send('confirm', { test: true }), 400);
    assert.equal(await send('confirm', { eventId: randomUUID() }), 409);
    assert.equal(await send('dispatch'), 409);
    assert.equal(await send('anything'), 400);
    assert.deepEqual(posts, []);
    assert.deepEqual((await Promise.all([send('confirm'), send('confirm')])).sort(), [202, 409]);
    assert.deepEqual(posts, [['confirm', undefined]]);
    const pending = await call('/me/ifood-orders?group=pending', ownerB, 200);
    assert.equal(pending.items[0].status, 'Recebido');
    assert.equal(pending.items[0].waiting, true);
    assert.deepEqual(pending.items[0].actions, []);
    const transition = (status, extra = {}) => row.updateOne({ $set: { status, ...extra }, $unset: { actionUntil: 1 } });
    await transition('Confirmado');
    assert.equal(await send('startPreparation'), 202);
    await transition('Em preparo', { orderType: 'DELIVERY', deliveredBy: 'IFOOD' });
    assert.equal(await send('dispatch'), 409);
    assert.equal(await send('readyToPickup'), 202);
    await transition('Pronto para retirada');
    assert.equal(await send('dispatch'), 409);
    await transition('Em preparo', { orderType: 'DELIVERY', deliveredBy: 'MERCHANT' });
    assert.equal(await send('dispatch'), 409);
    assert.deepEqual((await Promise.all([send('readyToPickup'), send('readyToPickup')])).sort(), [202, 409]);
    assert.deepEqual(posts.slice(-2), [['readyToPickup', undefined], ['readyToPickup', undefined]]);
    await transition('Pronto para retirada');
    assert.equal(await send('readyToPickup'), 409);
    assert.equal(await send('dispatch'),409,'unknown owner must not dispatch');
    await row.updateOne({$set:{owner:'MANUAL',rappidexStatus:'DESVINCULADO',rappidexTestIsolated:true}});
    assert.equal(await send('dispatch'), 202);
    await transition('Em preparo', { orderType: 'TAKEOUT' });
    assert.equal(await send('readyToPickup'), 202);
    await transition('Pronto para retirada');
    assert.equal(await send('dispatch'), 409);
    await transition('Em preparo', { orderType: 'DELIVERY', deliveredBy: 'UNKNOWN' });
    assert.equal(await send('readyToPickup'), 409);
    assert.equal(await db.model('Order').countDocuments(), 0);
    await transition('Recebido');
    assert.deepEqual(await call(source + '/cancellation-reasons', ownerB, 200), [{ code: '501', description: 'Loja fechada' }]);
    assert.equal(await send('requestCancellation', { cancellationCode: '404' }), 400);
    assert.equal(await send('requestCancellation', { cancellationCode: '501' }), 202);
    assert.deepEqual(posts.at(-1), ['requestCancellation', { cancellationCode: '501', reason: 'Loja fechada' }]);
    assert.equal(await db.model('AuditLog').countDocuments({ targetId: row._id, action: 'IFOOD_TEST_ACTION_REQUESTED' }), 7);
    await transition('Recebido');
    reject = true;
    assert.equal(await send('confirm'), 502);
    assert.equal((await db.model('IfoodOrder').findById(row.id)).actionUntil, undefined);
    await transition('Cancelado');
    assert.equal(await send('confirm'), 409);
    await db.model('Restaurant').updateOne({ _id: b._id }, { $unset: { ifoodPdvSince: 1 } });
    assert.equal(await send('confirm'), 404);
    assert.equal(await db.model('Order').countDocuments(), 0);
  });

  test('merchant grant allows manual control without a test flag and is revoked on a binding change', async t => {
    const { IfoodOrders } = require('../dist/restaurants/ifood-orders');
    const service = app.get(IfoodOrders);
    const env = { IFOOD_PDV_ENABLED: 'true', IFOOD_CLIENT_ID: 'demo', IFOOD_CLIENT_SECRET: randomUUID() };
    Object.assign(process.env, env);
    t.after(() => { for (const k of Object.keys(env)) delete process.env[k]; });
    const path = '/' + b.id + root;
    const merchantId = randomUUID(), orderId = randomUUID();
    const current = (await call(root, admin, 200)).find(row => row.restaurantId === b.id);
    const enable = { ...binding(merchantId, current.revision), pdvEnabled: true };
    await call(path, ownerB, 403, { ...enable, pdvManageAll: true });
    await call(path, admin, 400, { ...enable, pdvEnabled: false, pdvManageAll: true });
    await call(path, admin, 400, { ...enable, pdvManageAll: 'true' });
    const linked = await call(path, admin, 200, enable);
    assert.equal(linked.pdvManageAll, false);
    const store = await db.model('Restaurant').findById(b.id).select('ifoodWidgetMerchantId ifoodPdvSince').lean();
    const query = async (group = 'pending') => (await call('/me/ifood-orders?group=' + group, ownerB, 200)).items[0];
    const actionPath = '/me/ifood-orders/' + orderId;
    const createdAt = new Date(Date.now() + 1000).toISOString();
    const original = global.fetch, sent = [];
    let revoke, flagged;
    t.mock.method(global, 'fetch', async (urlOrPath, options) => {
      if (urlOrPath.startsWith(url)) return original(urlOrPath, options);
      if (urlOrPath.endsWith('/oauth/token')) return Response.json({ accessToken: 'demo', expiresIn: 3600 });
      const api = 'https://merchant-api.ifood.com.br/order/v1.0/orders/' + orderId;
      if (urlOrPath === api) return Response.json({
        id: orderId, displayId: '4200', merchant: { id: merchantId }, createdAt, test: flagged,
        delivery: { deliveredBy: 'MERCHANT' }, orderType: 'DELIVERY', total: { orderAmount: 27 },
        items: [{ name: 'Produto', quantity: 1 }],
      });
      if (urlOrPath === api + '/cancellationReasons') {
        if (revoke) await revoke();
        return Response.json([{ cancelCodeId: '501', description: 'Loja fechada' }]);
      }
      assert.equal(options.method, 'POST');
      assert.ok(urlOrPath.startsWith(api + '/'));
      sent.push(urlOrPath.slice(api.length + 1));
      return new Response(null, { status: 202 });
    });
    let seq = 0;
    const receive = fullCode => service.receive(store, { fullCode, id: randomUUID(), orderId, merchantId,
      createdAt: new Date(Date.parse(createdAt) + (++seq * 1000)).toISOString() });
    const command = async (item, action, token = ownerB, extra = {}) => (await fetch(url + '/restaurants' + actionPath + '/actions', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId: item.eventId, action, ...extra }),
    })).status;

    assert.equal(await receive('PLACED'), true);
    const readOnly = await query();
    assert.equal(readOnly.manageable, false);
    assert.deepEqual(readOnly.actions, []);
    assert.equal(await command(readOnly, 'confirm'), 404);
    assert.equal(await command(readOnly, 'confirm', ownerB, { pdvManageAll: true }), 400);
    const granted = await call(path, admin, 200, { ...enable, revision: linked.revision, pdvManageAll: true });
    assert.equal(granted.pdvManageAll, true);
    assert.equal((await call(root, admin, 200)).find(row => row.restaurantId === b.id).pdvManageAll, true);
    assert.equal(await db.model('AuditLog').countDocuments({ targetId: b._id, 'metadata.pdvManageAll': true }), 1);
    const item = await query();
    assert.equal(item.test, false);
    assert.equal(item.manageable, true);
    assert.equal(item.eventId, readOnly.eventId);
    assert.deepEqual(item.actions, ['confirm', 'requestCancellation']);
    assert.equal(await command(item, 'confirm', ownerA), 404);
    assert.equal(await command(item, 'confirm', employee), 403);
    assert.equal(await command(item, 'confirm'), 202);
    assert.equal(await command(item, 'confirm'), 409);
    assert.equal((await query()).status, 'Recebido');
    flagged = false;
    assert.equal(await receive('CONFIRMED'), true);
    const confirmed = await query('in_progress');
    assert.equal(confirmed.status, 'Confirmado');
    assert.equal(confirmed.waiting, false);
    assert.equal(await command(confirmed, 'startPreparation'), 202);
    assert.equal(await receive('PREPARATION_STARTED'), true);
    const preparing = await query('in_progress');
    assert.deepEqual(preparing.actions, ['readyToPickup', 'requestCancellation']);
    assert.equal(await command(preparing, 'readyToPickup'), 202);
    assert.equal(await receive('READY_TO_PICKUP'), true);
    const unresolved=await query('in_progress');
    assert.equal(unresolved.logisticsOwner,'UNRESOLVED');
    assert.deepEqual(unresolved.actions,['requestCancellation']);
    assert.equal(await command(unresolved,'dispatch'),409);
    // A verified local receipt is required in addition to the commercial grant.
    await db.model('IfoodOrder').updateOne({restaurantId:b._id,merchantId,orderId},
      {$set:{owner:'MANUAL',rappidexLocalReserved:true,rappidexNoLink:true},$unset:{rappidexSyncAfter:1}});
    const ready = await query('in_progress');
    assert.deepEqual(ready.actions, ['dispatch', 'requestCancellation']);
    let revoked;
    revoke = async () => {
      revoked = await call(path, admin, 200, { ...enable, revision: granted.revision, pdvManageAll: false });
    };
    assert.equal(await command(ready, 'requestCancellation', ownerB, { cancellationCode: '501' }), 409);
    assert.equal(revoked.pdvManageAll, false);
    assert.equal((await query('in_progress')).manageable, false);
    assert.equal(await command(ready, 'dispatch'), 404);
    await call(actionPath + '/cancellation-reasons', ownerB, 404);
    const again = await call(path, admin, 200, { ...enable, revision: revoked.revision, pdvManageAll: true });
    const changed = await call(path, admin, 200, { ...binding(randomUUID(), again.revision), pdvEnabled: true });
    assert.equal(changed.pdvManageAll, false);
    assert.equal(await command(ready, 'dispatch'), 404);
    assert.equal(await query('in_progress'), undefined);
    assert.deepEqual(sent, ['confirm', 'startPreparation', 'readyToPickup']);
    assert.equal(await db.model('Order').countDocuments(), 0);
  });

  test('admin iFood inbox respects active bindings, city, timezone and read-only access', async t => {
    const env = { IFOOD_PDV_ENABLED: 'true', IFOOD_CLIENT_ID: 'demo', IFOOD_CLIENT_SECRET: randomUUID() };
    Object.assign(process.env, env);
    t.after(() => { for (const k of Object.keys(env)) delete process.env[k]; });
    const path = '/integrations/ifood-orders?group=';
    await call(path + 'pending', ownerB, 403);
    await call(path + 'pending', employee, 403);
    await call(path + 'invalid', admin, 400);
    await call(path + 'pending&limit=0', admin, 400);
    const since = new Date('2026-03-01T00:00:00Z');
    const makeStore = (name, city, blocked) => db.model('Restaurant').create({
      name, city, state: 'PA', slug: randomUUID(), blocked, timezone: 'America/Belem',
      ifoodPdvSince: since, ifoodWidgetMerchantId: randomUUID(),
    });
    const x = await makeStore('Loja X', 'Belém', false), y = await makeStore('Loja Y', 'Marabá', false);
    const blocked = await makeStore('Bloqueada', 'Belém', true);
    const create = (store, extra = {}) => db.model('IfoodOrder').create({
      restaurantId: store._id, merchantId: store.ifoodWidgetMerchantId, orderId: randomUUID(), eventId: randomUUID(),
      eventAt: new Date('2026-03-05T01:00:00Z'), placedAt: since, status: 'Recebido', test: true,
      displayId: '1234', items: [{ name: 'Pizza', quantity: 1 }], totalCents: 1500, ...extra,
    });
    await create(x);
    await create(y);
    await create(blocked);
    await create(x, { merchantId: y.ifoodWidgetMerchantId });
    await create(x, { placedAt: new Date(since.getTime() - 1) });
    await create(x, { status: 'Concluído' });
    const range = '&start=2026-03-04&end=2026-03-04&city=Bel%C3%A9m&state=pa';
    const adminList = await call(path + 'pending' + range, admin, 200);
    assert.deepEqual(adminList.counts, { pending: 1, inProgress: 0, completed: 1, cancelled: 0 });
    assert.equal(adminList.items.length, 1);
    const item = adminList.items[0];
    assert.equal(item.restaurantName, 'Loja X');
    assert.equal(item.manageable, false);
    assert.deepEqual(item.actions, []);
    for (const field of ['merchantId', 'eventId', 'restaurantId', 'actionUntil']) assert.equal(field in item, false);
    assert.equal((await call(path + 'pending&limit=1', admin, 200)).hasMore, true);
    assert.equal((await call(path + 'completed' + range, admin, 200)).items.length, 1);
    assert.equal((await call(path + 'completed' + range.replaceAll('03-04','03-05'), admin, 200)).items.length, 0);
    await x.updateOne({ $unset: { ifoodPdvSince: 1 } });
    assert.equal((await call(path + 'pending' + range, admin, 200)).items.length, 0);
  });

  test('Logistics tracks all merchants, releases only a PDV acceptance and ready event, and isolates owners', async t => {
    const { IfoodRappidexSync } = require('../dist/restaurants/ifood-rappidex');
    const { IfoodOrders } = require('../dist/restaurants/ifood-orders');
    const sync = app.get(IfoodRappidexSync), pdv = app.get(IfoodOrders);
    const env = { IFOOD_PDV_ENABLED: 'true', IFOOD_CLIENT_ID: 'demo', IFOOD_CLIENT_SECRET: randomUUID(),
      RAPPIDEX_API_URL: 'https://logistics.invalid/api/', RAPPIDEX_INTEGRATION_SECRET: randomUUID() };
    Object.assign(process.env, env);
    t.after(() => { for (const k of Object.keys(env)) delete process.env[k]; });
    const merchantId = randomUUID(), orderId = randomUUID(), deliveryId = randomUUID();
    const since = new Date(Date.now() - 60000);
    await db.model('Restaurant').updateOne({ _id: b._id }, { $set: { ifoodWidgetMerchantId: merchantId, ifoodManagedMerchantId:merchantId, ifoodPdvSince: since } });
    const store = { _id: b._id, ifoodWidgetMerchantId: merchantId, ifoodPdvSince: since };
    const orders = db.model('IfoodOrder');
    const key = { merchantId, orderId, restaurantId: b.id };
    const now = Date.now(), original = global.fetch, calls = [];
    let sequence = 0, stage, otherId, noLink = false, carrier = 'MERCHANT', officialTest = false;
    const receive = (fullCode, id = orderId) => pdv.receive(store, { fullCode, id: randomUUID(), orderId: id, merchantId,
      createdAt: new Date(now + ++sequence * 100).toISOString() });
    t.mock.method(global, 'fetch', async (path, opts) => {
      if (path.startsWith(url)) return original(path, opts);
      if (path.endsWith('/oauth/token')) return Response.json({ accessToken: 'demo', expiresIn: 3600 });
      if (path.startsWith('https://merchant-api.ifood.com.br/')) {
        if (opts.method === 'POST') return new Response(null, { status: 202 });
        return Response.json({ id: path.split('/').at(-1), displayId: '9999', merchant: { id: merchantId },
          createdAt: new Date(now).toISOString(), test: officialTest, orderType: 'DELIVERY', delivery: { deliveredBy: carrier },
          total: { orderAmount: 27 }, items: [{ name: 'Produto', quantity: 1 }] });
      }
      const info = JSON.parse(opts.body);
      if (info.merchantId !== merchantId) return Response.json({ found: false, linked: false });
      calls.push({ ...info, path, authorization: opts.headers.Authorization });
      if (noLink) return Response.json({found:false,linked:false});
      if (info.action === 'ISOLATE_TEST') return Response.json({found:false,linked:false,isolated:true,orderId:info.orderId,merchantId});
      if (!stage) return Response.json({ found: false, linked: true });
      return Response.json({ found: true, merchantId, orderId: info.orderId, deliveryId: otherId || deliveryId, status: stage });
    });
    const command = async action => {
      const { eventId } = await orders.findOne({ orderId }).lean();
      await pdv.submit({ sub: String(b._id), restaurantId: b.id }, orderId, { eventId, action });
    };
    const origin = async (data, token = env.RAPPIDEX_INTEGRATION_SECRET) => original(url + '/integrations/rappidex/ifood/origin', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(data),
    });
    const tick = async () => {
      await orders.updateOne({ orderId }, { $set: { rappidexSyncAfter: new Date(0) } });
      await sync.tick();
    };
    assert.equal(await receive('PLACED'), true);
    assert.equal((await origin(key, 'bad')).status, 401);
    assert.equal((await origin({ ...key, accepted: true })).status, 400);
    assert.deepEqual(await (await origin(key)).json(), { accepted: false });
    await command('confirm');
    assert.deepEqual(await (await origin(key)).json(), { accepted: true });
    assert.deepEqual(await (await origin({ ...key, restaurantId: a.id })).json(), { accepted: false });
    await receive('CONFIRMED');
    await Promise.all([sync.tick(), new IfoodRappidexSync(sync.stores, orders, sync.gateway).tick()]);
    assert.deepEqual(calls, [{ ...key, action: 'STATUS', reserveLocal: true, path: 'https://logistics.invalid/api/integrations/menuflow/ifood/sync',
      authorization: 'Bearer ' + env.RAPPIDEX_INTEGRATION_SECRET }]);
    stage = 'AGUARDANDO_LIBERACAO';
    await command('startPreparation');
    await receive('PREPARATION_STARTED');
    await sync.tick();
    assert.equal((await orders.findOne({ orderId })).rappidexStatus, stage);
    await command('readyToPickup');
    await sync.tick();
    assert.ok(calls.every(x => x.action === 'STATUS'));
    stage = 'PENDENTE';
    await receive('READY_TO_PICKUP');
    await sync.tick();
    assert.equal(calls.at(-1).action, 'READY');
    assert.equal(calls.at(-1).deliveryId, deliveryId);
    const list = async () => (await call('/me/ifood-orders?group=in_progress', ownerB, 200)).items.find(x => x.orderId === orderId);
    const row = await list();
    assert.equal(row.rappidexStatus, stage);
    assert.equal(row.actions.includes('dispatch'), false);
    assert.equal(row.rappidexDeliveryId, undefined);
    assert.equal(row.acceptedInMenuFlow, undefined);
    const grouped = await call('/integrations/ifood-orders?group=in_progress', admin, 200);
    const adminRow = grouped.items.find(x => x.orderId === orderId);
    assert.equal(adminRow.rappidexStatus, stage);
    assert.deepEqual(adminRow.actions, []);
    otherId = randomUUID();
    stage = 'CANCELADO';
    await tick();
    assert.equal((await list()).rappidexStatus, 'PENDENTE');
    otherId = undefined;
    for (stage of ['ACAMINHO', 'CHEGOU_ESTABELECIMENTO', 'COLETADO', 'CHEGOU_DESTINO', 'AGUARDANDO_CODIGO', 'FINALIZADO']) {
      await tick();
      assert.equal(calls.at(-1).action, 'STATUS');
      assert.equal((await list()).rappidexStatus, stage);
    }
    assert.equal((await orders.findOne({ orderId })).rappidexSyncAfter, undefined);
    assert.equal((await list()).status, 'Pronto para retirada');
    const gestor = randomUUID();
    await receive('READY_TO_PICKUP', gestor);
    stage = 'AGUARDANDO_LIBERACAO';
    await sync.tick();
    assert.equal(calls.at(-1).orderId, gestor);
    assert.equal(calls.at(-1).action, 'STATUS');
    assert.equal(calls.filter(x => x.action === 'READY').length, 1);
    const gestorRow = async () => (await call('/me/ifood-orders?group=in_progress',ownerB,200)).items.find(x=>x.orderId===gestor);
    assert.equal((await gestorRow()).actions.includes('dispatch'),false);
    // Recover old records whose retry date was removed by a no-link response.
    await orders.updateOne({orderId:gestor},{$unset:{rappidexSyncAfter:1}});
    noLink=true;
    await sync.tick();
    assert.equal((await gestorRow()).rappidexStatus,'AGUARDANDO_LIBERACAO');
    assert.equal((await gestorRow()).actions.includes('dispatch'),false);
    assert.ok((await orders.findOne({orderId:gestor})).rappidexSyncAfter);
    noLink=false;
    stage='DESVINCULADO';
    await orders.updateOne({orderId:gestor},{$set:{rappidexSyncAfter:new Date(0)}});
    await sync.tick();
    const detached = await gestorRow();
    assert.equal(detached.rappidexStatus,'DESVINCULADO');
    // With automatic routing enabled, a remote detach is not permission for
    // the PDV to bypass the courier pickup. Only official external movement
    // or the authorized courier can advance the order.
    assert.deepEqual(detached.actions,['requestCancellation']);
    assert.equal((await orders.findOne({orderId:gestor})).rappidexSyncAfter,undefined);
    await assert.rejects(()=>pdv.submit({sub:String(b._id),restaurantId:b.id},gestor,{eventId:detached.eventId,action:'dispatch'}),
      error=>error?.getStatus?.()===409);
    await receive('DISPATCHED',gestor);
    await sync.tick();
    assert.equal((await orders.findOne({orderId:gestor})).rappidexStatus,'DESVINCULADO');
    assert.equal((await orders.findOne({orderId:gestor})).status,'Saiu para entrega');
    const isolatedId=randomUUID();
    officialTest=true;
    await receive('READY_TO_PICKUP',isolatedId);
    const beforeIsolation=(await call('/me/ifood-orders?group=in_progress',ownerB,200)).items.find(x=>x.orderId===isolatedId);
    assert.equal(beforeIsolation.actions.includes('dispatch'),false);
    await sync.tick();
    const isolated=(await call('/me/ifood-orders?group=in_progress',ownerB,200)).items.find(x=>x.orderId===isolatedId);
    assert.equal(isolated.rappidexStatus,'DESVINCULADO');
    assert.equal(isolated.actions.includes('dispatch'),true);
    assert.equal(calls.at(-1).action,'ISOLATE_TEST');
    assert.equal(calls.filter(x=>x.action==='READY').length,1);
    officialTest=false;
    carrier = 'IFOOD';
    const count = calls.length;
    await receive('CONFIRMED', randomUUID());
    await sync.tick();
    assert.equal(calls.length, count);
    await db.model('Restaurant').updateOne({ _id: b._id }, { $unset: { ifoodPdvSince: 1 } });
    assert.deepEqual(await (await origin(key)).json(), { accepted: false });
    await orders.updateOne({ orderId: gestor }, { $set: { rappidexSyncAfter: new Date(0) } });
    await sync.tick();
    assert.equal(calls.length, count);
  });

  test('360 iFood never rewinds active or cancelled orders and duplicate stages preserve the pending action', async t => {
    const service = app.get(require('../dist/restaurants/ifood-orders').IfoodOrders);
    const merchantId = randomUUID(), now = Date.now(), orderId = randomUUID();
    const created = await db.model('Restaurant').create({ name: 'Fila', slug: randomUUID(), ifoodPdvSince: new Date(now - 60000), ifoodWidgetMerchantId: merchantId });
    const store = { _id: created._id, ifoodPdvSince: created.ifoodPdvSince, ifoodWidgetMerchantId: merchantId };
    const orders = db.model('IfoodOrder');
    t.mock.method(global, 'fetch', async path => path.endsWith('/oauth/token')
      ? Response.json({ accessToken: 'local', expiresIn: 3600 })
      : Response.json({ id: path.split('/').at(-1), displayId: '1234', merchant: { id: merchantId },
        createdAt: new Date(now).toISOString(), total: { orderAmount: 10 }, items: [{ name: 'X', quantity: 1 }] }));
    const send = (fullCode, delta, id = orderId) => service.receive(store, { fullCode, orderId: id, merchantId,
      id: randomUUID(), createdAt: new Date(now + delta).toISOString() });
    const read = () => orders.findOne({orderId}).lean();
    await send('CONFIRMED', 100);
    const original = await read();
    await orders.updateOne({orderId},{$set:{actionUntil:new Date(now+90000)}});
    await send('CONFIRMED', 110);
    assert.equal((await read()).eventId,original.eventId);
    assert.ok((await read()).actionUntil);
    await send('PREPARATION_STARTED',120);
    assert.equal((await read()).actionUntil,undefined);
    await send('READY_TO_PICKUP',130);
    await send('PLACED',130);
    await send('CONFIRMED',140);
    assert.equal((await read()).status,'Pronto para retirada');
    await send('CANCELLED',150);
    await send('CONCLUDED',160);
    assert.equal((await read()).status,'Cancelado');
    const concurrent = randomUUID();
    await Promise.all([send('CONFIRMED',170,concurrent),send('DISPATCHED',170,concurrent)]);
    assert.equal(await orders.countDocuments({orderId:concurrent}),1);
    assert.equal((await orders.findOne({orderId:concurrent})).status,'Saiu para entrega');
  });

  test('360 PDV keeps the combination, customizations and official totals without persisting the raw payload', async t => {
    const service = app.get(require('../dist/restaurants/ifood-orders').IfoodOrders);
    const merchantId = randomUUID(), orderId = randomUUID(), now = new Date();
    const row = await db.model('Restaurant').create({ name: 'Combo', slug: randomUUID(), ifoodPdvSince: now, ifoodWidgetMerchantId: merchantId });
    const store = { _id: row._id, ifoodPdvSince: now, ifoodWidgetMerchantId: merchantId };
    t.mock.method(global, 'fetch', async path => path.endsWith('/oauth/token')
      ? Response.json({ accessToken: 'local', expiresIn: 3600 })
      : Response.json({ id: orderId, merchant: { id: merchantId }, createdAt: now, total: {
          orderAmount: 27, subTotal: 26, deliveryFee: 3.50, benefits: 2.50,
        }, items: [{ name: 'Combo', quantity: 1, options: [{ name: 'Suco', quantity: 2, extraField: 'do not persist',
          customizations: [{ name: 'Sem gelo', quantity: 1 }] }] }] }));
    assert.ok(await service.receive(store,{id:randomUUID(), orderId, merchantId, fullCode:'PLACED', createdAt:now.toISOString()}));
    const saved = await db.model('IfoodOrder').findOne({orderId}).lean();
    assert.deepEqual(saved.items[0].options, [{name:'Suco', quantity:2, customizations:[{name:'Sem gelo',quantity:1}]}]);
    assert.deepEqual([saved.totalCents,saved.subtotalCents,saved.deliveryFeeCents,saved.benefitsCents], [2700,2600,350,250]);
  });

  test('360 a failing polling batch does not prevent polling the next merchants', async t => {
    const env = { IFOOD_PDV_ENABLED: 'true', IFOOD_CLIENT_ID: 'local', IFOOD_CLIENT_SECRET: randomUUID(), IFOOD_EVENT_MODE:'polling' };
    Object.assign(process.env, env);
    t.after(() => { for (const k of Object.keys(env)) delete process.env[k]; });
    const { IfoodOrders } = require('../dist/restaurants/ifood-orders');
    const stores = Array.from({length:101},()=>({_id:randomUUID(),ifoodWidgetMerchantId:randomUUID(),ifoodPdvSince:new Date()}));
    const service = new IfoodOrders(null,null,{
      find:()=>({select:()=>({lean:async()=>stores})}),updateOne:async()=>({modifiedCount:1}),
    },null);
    const calls = [];
    t.mock.method(service.log,'warn',()=>{});
    t.mock.method(service,'call',async (path,init)=>{
      calls.push(init.headers['x-polling-merchants'].split(','));
      if (calls.length===1) throw new Error('synthetic unavailable');
      return new Response(null,{status:204});
    });
    await service.poll();
    assert.deepEqual(calls.map(batch=>batch.length),[100,1]);
    assert.equal(calls[1][0],stores[100].ifoodWidgetMerchantId);
  });

  test('360 exhausted webhook is identifiable for reconciliation without logging its content', async t => {
    const env = { IFOOD_PDV_ENABLED: 'true', IFOOD_CLIENT_ID: 'local', IFOOD_CLIENT_SECRET: randomUUID() };
    Object.assign(process.env, env);
    t.after(() => { for (const k of Object.keys(env)) delete process.env[k]; });
    const { IfoodWebhook } = require('../dist/restaurants/ifood-webhook');
    const events = db.model('IfoodWebhookEvent');
    const worker = new IfoodWebhook({exists:async()=>true},events,{receive:async()=>false});
    const logs = [];
    t.mock.method(worker.log,'warn',entry=>logs.push(entry));
    const job = await events.create({ merchantId:randomUUID(), eventId:randomUUID(), orderId:randomUUID(), restaurantId:b._id,
      since:new Date(), eventAt:new Date(), fullCode:'PLACED', attempts:9, nextAttemptAt:new Date(0) });
    await worker.drain();
    const row = await events.findById(job._id).lean();
    assert.ok(row.failedAt && row.expiresAt > row.failedAt);
    assert.equal(row.nextAttemptAt,undefined);
    assert.deepEqual(logs[0],{ event:'ifood.webhook.exhausted',jobId:job.id,attempts:10 });
  });
});
