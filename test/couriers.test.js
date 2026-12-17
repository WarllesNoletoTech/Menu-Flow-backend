const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Test } = require('@nestjs/testing');
const { ConfigModule } = require('@nestjs/config');
const { ValidationPipe } = require('@nestjs/common');
const { getConnectionToken, MongooseModule } = require('@nestjs/mongoose');
const { JwtService } = require('@nestjs/jwt');
const { CourierModule } = require('../dist/couriers/courier.module');
const { CourierService } = require('../dist/couriers/courier.service');
const { OrdersService } = require('../dist/orders/orders.service');
const { payout, remoteLocal } = require('../dist/couriers/policy');
const { statuses } = require('../dist/restaurants/ifood-actions');
const profile = {
  pay: 'MIXED',
  limit: 1,
  bps: 2500,
  daily: 5000,
  fixed: 400,
  districts: [{ name: 'Sé', cents: 710 }],
};
test('rates and positive external responsibility', () => {
  for (const [pay, amount] of Object.entries({
    MIXED: 400,
    FIXED: 400,
    DAILY: 0,
    DISTRICT: 710,
    PERCENT: 251,
    MANUAL: 99,
  }))
    assert.equal(payout({ ...profile, pay }, 1002, ' SE ', 99), amount);
  assert.equal(payout({ ...profile, pay: 'DISTRICT' }, 20, 'Unknown'), undefined);
  assert.equal(remoteLocal({ rappidexSyncStatus: 'FAILED' }), true);
  assert.equal(remoteLocal({ rappidexLastAttemptAt: new Date() }), true);
  assert.equal(remoteLocal({ rappidexDeliveryId: 'd', rappidexSyncStatus: 'NOT_LINKED' }), true);
});
test('iFood standalone intake requires an explicit merchant grant independently of missing credentials', () => {
  const { standaloneIntake } = require('../dist/restaurants/ifood-logistics-policy');
  const keys = ['RAPPIDEX_API_URL', 'RAPPIDEX_INTEGRATION_SECRET', 'IFOOD_STANDALONE_MERCHANT_IDS', 'IFOOD_HOMOLOGATION_MERCHANT_IDS'];
  const original = keys.map((key) => process.env[key]);
  const merchantId = randomUUID();
  try {
    for (const key of keys) delete process.env[key];
    assert.equal(standaloneIntake({ merchantId }), false);
    process.env.IFOOD_STANDALONE_MERCHANT_IDS = merchantId;
    assert.equal(standaloneIntake({ merchantId: randomUUID() }), false);
    assert.equal(standaloneIntake({ merchantId }), true);
    assert.equal(standaloneIntake({ merchantId, test: true }), false);
    process.env.IFOOD_HOMOLOGATION_MERCHANT_IDS = merchantId;
    assert.equal(standaloneIntake({ merchantId }), false);
    delete process.env.IFOOD_HOMOLOGATION_MERCHANT_IDS;
    process.env.RAPPIDEX_API_URL = 'https://example.test';
    assert.equal(standaloneIntake({ merchantId }), false);
  } finally {
    keys.forEach((key, index) => {
      if (original[index] === undefined) delete process.env[key];
      else process.env[key] = original[index];
    });
  }
});
const uri = process.env.MERCHANT_OPERATIONS_TEST_MONGODB_URI;
describe('Courier API • MongoDB and actual JWT', { skip: !uri }, () => {
  let app, db, url, controller, api, a, b, admin, owner, other, staff, A, B, product, customer;
  const call = async (
    path,
    token,
    body,
    method = body ? 'POST' : 'GET',
    expected = body && method === 'POST' ? 201 : 200,
    headers = {},
  ) => {
    const res = await fetch(url + path, {
      method,
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, ...headers },
    });
    const data = await res.json();
    if (expected) assert.equal(res.status, expected, path + ': ' + JSON.stringify(data).slice(0, 500));
    return expected ? data : { status: res.status, data };
  };
  const configure = async (shop, mode='OWN', autoRelease=true, requireCode=true) => {
    const path='/couriers/admin/'+shop.id+'/config';
    const current=await call(path,admin);
    return call(path,admin,{mode,autoRelease,delayMinutes:10,requireCode,revision:current.revision},'PATCH');
  };
  const setup = (mode='OWN',autoRelease=true) => configure(a,mode,autoRelease);
  const list = (token) => call('/couriers', token);
  const command = (t, j, action, more = {}, expected = 201) =>
    call('/couriers/jobs/' + j.id, t, { version: j.version, action, ...more }, 'POST', expected);
  async function sign(role, restaurantId) {
    const user = await db
      .model('User')
      .create({ name: role, email: randomUUID() + '@example.test', passwordHash: 'test', role, restaurantId });
    return { id: user.id, token: app.get(JwtService).sign({ sub: user.id, role, restaurantId }) };
  }
  const make = async (name) => {
    const login = { email: randomUUID() + '@example.test', password: randomUUID() };
    const employee = await call('/restaurants/me/users', owner, {
      name,
      employeePosition: 'COURIER',
      permissions: ['TABLES_VIEW'],
      courier: profile,
      ...login,
    });
    const auth = await call('/auth/login', null, login);
    assert.equal(auth.user.employeePosition, 'COURIER');
    assert.deepEqual(auth.user.permissions, []);
    await call('/couriers/availability', auth.accessToken, { available: true }, 'PATCH');
    return { token: auth.accessToken, id: employee.id };
  };
  before(async () => {
    process.env.JWT_SECRET = randomUUID();
    for (const key of [
      'RAPPIDEX_API_URL',
      'RAPPIDEX_INTEGRATION_SECRET',
      'IFOOD_PDV_ENABLED',
      'ONESIGNAL_REST_API_KEY',
    ])
      delete process.env[key];
    const mod = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        MongooseModule.forRoot(uri, { dbName: 'courier_test_' + randomUUID().replaceAll('-', '') }),
        CourierModule,
        require('../dist/catalog/catalog.module').CatalogModule,
      ],
    }).compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
    db = app.get(getConnectionToken());
    await Promise.all(Object.values(db.models).map((m) => m.init()));
    api = app.get(CourierService);
    api.onModuleDestroy();
    controller = app.get(OrdersService);
    [a, b] = await db.model('Restaurant').create([
      { name: 'A', slug: 'a', city: 'Belém', state: 'PA', address: 'Praça 1', open: true },
      { name: 'B', slug: 'b' },
    ]);
    owner = (await sign('RESTAURANT_ADMIN', a.id)).token;
    other = (await sign('RESTAURANT_ADMIN', b.id)).token;
    staff = (await sign('EMPLOYEE', a.id)).token;
    admin = (await sign('SUPER_ADMIN')).token;
    customer = await sign('CUSTOMER');
    const restaurantId = a._id;
    const category = await db.model('Category').create({ restaurantId, name: 'Food' });
    product = await db
      .model('Product')
      .create({ restaurantId, categoryId: category._id, name: 'Food', price: 30 });
    const openingHours = Array.from({ length: 7 }, (_, dayOfWeek) => ({
      dayOfWeek,
      isOpen: true,
      periods: [
        { openTime: '00:00', closeTime: '12:00' },
        { openTime: '12:00', closeTime: '00:00' },
      ],
    }));
    await db.model('RestaurantSettings').create({ restaurantId, openingHours, deliveryEnabled: true });
    await db.model('Payment').create({ restaurantId, name: 'Pix', method: 'PIX' });
    await db
      .model('DeliveryZone')
      .create({ restaurantId, coverageType: 'ALL', name: 'Cidade', fee: 10, feeCents: 1000 });
    await call('/couriers/admin/' + a.id, admin, { kind: 'store', enabled: true }, 'PATCH');
    await setup();
    A = await make('Alpha');
    B = await make('Beta');
  });
  after(async () => {
    try {
      if (db) await db.dropDatabase();
    } finally {
      await app?.close();
    }
  });
  async function ready(source, fulfillment = 'DELIVERY') {
    const payload = {
      customerName: 'Customer',
      phone: '91988881111',
      address: {
        zipCode: '66000000',
        street: 'Rua secreta',
        number: '42',
        neighborhood: 'Centro',
        city: 'Belém',
        state: 'PA',
      },
      fulfillment,
      paymentMethod: 'PIX',
      items: [{ productId: product.id, quantity: 1 }],
    };
    const path = '/restaurants/' + a.id + '/orders';
    const order =
      source === 'AI'
        ? await controller.create(a.id, payload, undefined, 'wa-ai:' + randomUUID(), 'AI')
        : await call(
            path + (source === 'POS' ? '/manual' : ''),
            source === 'POS' ? owner : customer.token,
            payload,
            'POST',
            201,
            { 'idempotency-key': randomUUID() },
          );
    const oid = String(order._id);
    for (const status of ['ACCEPTED', 'PREPARING', 'READY'])
      await call(path + '/' + oid + '/status', owner, { status }, 'PATCH');
    await api.tick();
    return oid;
  }
  test('logistics settings are read-only to merchants and revision-protected for the platform admin',async()=>{
    const path='/couriers/admin/'+a.id+'/config';
    const original=await call(path,admin);
    const changes={mode:'OWN',autoRelease:true,delayMinutes:10,requireCode:true,revision:original.revision};
    for(const token of [owner,other,staff,A.token,customer.token]){
      await call(path,token,undefined,'GET',403);
      await call(path,token,changes,'PATCH',403);
    }
    await call('/couriers/config',owner,changes,'PATCH',403);
    await call('/couriers/config',other,changes,'PATCH',403);
    assert.equal((await call('/couriers/config',owner)).revision,original.revision);
    const previousOther=await call('/couriers/admin/'+b.id+'/config',admin);
    await call(path,admin,changes,'PATCH');
    await call(path,admin,changes,'PATCH',409);
    assert.equal((await call('/couriers/admin/'+b.id+'/config',admin)).revision,previousOther.revision);
    assert.equal((await call(path,admin)).revision,original.revision+1);
  });
  test('employee restrictions, tenant, no PII before acceptance, WEB and AI, races, snapshots and payment', async () => {
    for (const path of [
      '/employee/orders',
      '/restaurants/me/users',
      '/restaurants/' + a.id + '/orders',
      '/couriers/admin',
      '/restaurants/me/catalog/products',
    ])
      await call(path, A.token, undefined, 'GET', 403);
    await call('/couriers', staff, undefined, 'GET', 403);
    const first = await ready('WEB'),
      second = await ready('AI');
    const free = await list(A.token);
    assert.equal(free.jobs.length, 2);
    assert.doesNotMatch(JSON.stringify(free), /Rua secreta|91988881111|Beta/);
    assert.equal((await list(other)).jobs.length, 0);
    const job = free.jobs.find((j) => j.id === first);
    await command(other, job, 'ASSIGN', { driver: A.id }, 409);
    const race = await Promise.all([A, B].map((u) => command(u.token, job, 'ACCEPT', {}, 0)));
    assert.deepEqual(race.map((x) => x.status).sort(), [201, 409]);
    const winner = race[0].status === 201 ? A : B;
    const mine = async () => (await list(winner.token)).jobs.find((j) => j.id === first);
    assert.match((await mine()).destination.address, /Rua secreta/);
    await command(
      winner.token,
      free.jobs.find((j) => j.id === second),
      'ACCEPT',
      {},
      409,
    );
    await command(winner.token, await mine(), 'DONE', {}, 409);
    await setup('MANUAL');
    assert.equal((await list(owner)).jobs.length, 1);
    await call('/restaurants/me/users/' + winner.id, owner, { courier: { ...profile, fixed: 10000 } }, 'PATCH');
    for (const step of ['PICKED', 'OUT', 'ARRIVED']) await command(winner.token, await mine(), step);
    await command(winner.token, await mine(), 'DONE', { code: 'invalid' }, 409);
    const code = (await call('/customer/orders', customer.token)).find((j) => j._id === first).deliveryCode;
    const finish = await mine();
    await command(winner.token, finish, 'DONE', { code });
    await command(winner.token, finish, 'DONE', { code }, 409);
    const summary = await list(owner);
    assert.equal(summary.gains.amount, 5400);
    assert.equal(summary.stats.fees, 1000);
    const pay = '/couriers/payments/' + summary.entries[0]._id;
    await call(pay, other, {}, 'POST', 409);
    await call(pay, owner, {});
    await call(pay, owner, {}, 'POST', 409);
    assert.ok((await list(winner.token)).alerts.length);
    await setup('OWN', false);
    assert.equal((await list(owner)).jobs.find((j) => j.id === second).stage, 'WAITING');
  });
  test('manual sale, release, assignment, reassignment, cancellation and pickup exclusion', async () => {
    await setup('OWN', false);
    const key = await ready('POS');
    await ready('WEB', 'PICKUP');
    const current = async () => (await list(owner)).jobs.find((j) => j.id === key);
    assert.equal((await current()).source, 'POS');
    await command(owner, await current(), 'RELEASE');
    await command(owner, await current(), 'ASSIGN', { driver: A.id });
    await command(owner, await current(), 'ASSIGN', { driver: B.id });
    await call('/restaurants/' + a.id + '/orders/' + key + '/status', owner, { status: 'CANCELLED' }, 'PATCH');
    await api.tick();
    assert.equal((await current()).stage, 'CANCELLED');
    assert.equal((await list(owner)).entries.length, 2);
    assert.equal(await db.collection('courier_jobs').countDocuments(), 3);
  });
  test('simultaneous shops, courier capacity, incidents, delay and duplicate daily rate', async () => {
    await setup();
    await call('/couriers/admin/' + b.id, admin, { kind: 'store', enabled: true }, 'PATCH');
    await configure(b,'OWN',true,false);
    const outsider = await db
      .model('User')
      .create({
        name: 'Other',
        email: randomUUID() + '@example.test',
        passwordHash: 'test',
        role: 'EMPLOYEE',
        restaurantId: b._id,
        employeePosition: 'COURIER',
        courier: profile,
        courierAvailable: true,
      });
    const otherToken = app.get(JwtService).sign({ sub: outsider.id, role: 'EMPLOYEE', restaurantId: b.id });
    const newOrder = (r, n) => ({
      restaurantId: r,
      orderNumber: n,
      status: 'READY',
      customerName: 'Teste',
      phone: '91999999999',
      fulfillment: 'DELIVERY',
      subtotal: 10,
      subtotalCents: 1000,
      total: 10,
      totalCents: 1000,
      paymentMethod: 'PIX',
      items: [],
      address: { neighborhood: 'Test' },
      rappidexSyncStatus: 'OWN',
      courierDue: new Date(),
    });
    const docs = await db
      .model('Order')
      .create([newOrder(a._id, 'mine1'), newOrder(a._id, 'mine2'), newOrder(b._id, 'theirs')]);
    await api.tick();
    const mine = (await list(A.token)).jobs.filter((j) => j.number.startsWith('mine'));
    const theirs = await list(otherToken);
    assert.equal(theirs.jobs.length, 1);
    assert.equal(theirs.jobs[0].number, 'theirs');
    assert.equal(theirs.alerts.length, 1);
    assert(!JSON.stringify(theirs).includes('mine1'));
    await command(A.token, theirs.jobs[0], 'ACCEPT', {}, 409);
    const race = await Promise.all(mine.map((j) => command(A.token, j, 'ACCEPT', {}, 0)));
    assert.deepEqual(race.map((r) => r.status).sort(), [201, 409]);
    const won = docs.find((d) => d.id === mine[race.findIndex((r) => r.status === 201)].id);
    const task = async () => (await list(A.token)).jobs.find((j) => j.id === won.id);
    await command(A.token, await task(), 'ISSUE', { message: 'Portão fechado' });
    await db.collection('courier_jobs').updateOne({ _id: won._id }, { $set: { delayAt: new Date(0) } });
    await api.tick();
    await api.tick();
    assert.equal((await task()).late, true);
    const audit = await call('/couriers/jobs/' + won.id + '/history', owner);
    assert.equal(audit.filter((e) => e.action === 'LATE').length, 1);
    assert.equal(audit.filter((e) => e.action === 'ISSUE').length, 1);
    await call(
      '/restaurants/' + a.id + '/orders/' + won.id + '/status',
      owner,
      { status: 'COMPLETED' },
      'PATCH',
      409,
    );
    await command(A.token, await task(), 'PICKED');
    await command(owner, await task(), 'ASSIGN', { driver: B.id }, 409);
    await call(
      '/restaurants/' + a.id + '/orders/' + won.id + '/status',
      owner,
      { status: 'CANCELLED' },
      'PATCH',
      409,
    );
    for (const step of ['OUT', 'ARRIVED']) await command(A.token, await task(), step);
    const code = (await db.model('Order').findById(won.id).select('+deliveryCode')).deliveryCode;
    await command(A.token, await task(), 'DONE', { code });
    assert.equal(
      await db
        .collection('courier_earnings')
        .countDocuments({ driver: new (require('mongoose').Types.ObjectId)(A.id), type: 'DAILY' }),
      1,
    );
    assert.equal((await list(otherToken)).alerts.length, 1);
  });
  test('Rappidex handoff waits for the matching receipt even when the cancellation webhook arrives first', async () => {
    const service = app.get(require('../dist/integrations/rappidex.service').RappidexIntegrationService);
    const restaurantId = a._id;
    const base = {
      restaurantId,
      status: 'READY',
      customerName: 'Teste',
      phone: '91999999999',
      fulfillment: 'DELIVERY',
      subtotal: 10,
      subtotalCents: 1000,
      total: 10,
      totalCents: 1000,
      paymentMethod: 'PIX',
      items: [],
      rappidexStatus: 'PENDENTE',
      rappidexSyncStatus: 'SYNCED',
      courierDue: new Date(),
    };
    const deliveryId = randomUUID();
    const [local, assigned, uncertain] = await db.model('Order').create([
      { ...base, rappidexDeliveryId: deliveryId },
      { ...base, rappidexStatus: 'ACAMINHO', rappidexDeliveryId: randomUUID() },
      { ...base, rappidexStatus: undefined, rappidexSyncStatus: 'FAILED', rappidexLastAttemptAt: new Date() },
    ]);
    const read = () => db.model('Order').findById(local._id);
    await api.drain();
    assert.ok((await read()).rappidexDetachAfter);
    await service.applyStatusUpdate({ orderId: local.id, deliveryId, status: 'CANCELADO' });
    assert.equal((await read()).status, 'READY');
    const original = service.requestDeliveryAction;
    try {
      for (const response of [
        null,
        { found: false },
        { found: true, cancelled: true, deliveryId: randomUUID() },
        { found: true, cancelled: true, deliveryId },
      ]) {
        service.requestDeliveryAction = async () => {
          if (!response) throw new Error('offline');
          return response;
        };
        await db.model('Order').updateOne({ _id: local._id }, { $set: { rappidexDetachAfter: new Date(0) } });
        await api.tick();
        const transferred = response?.deliveryId === deliveryId;
        assert.equal((await read()).rappidexSyncStatus, transferred ? 'OWN' : 'SYNCED');
        assert.equal(
          await db
            .collection('courier_jobs')
            .countDocuments({ _id: { $in: [local._id, assigned._id, uncertain._id] } }),
          transferred ? 1 : 0,
        );
      }
    } finally {
      service.requestDeliveryAction = original;
    }
    assert.ok((await service.applyStatusUpdate({ orderId: local.id, deliveryId, status: 'CANCELADO' })).stale);
    assert.equal((await read()).status, 'READY');
  });
  test('iFood excludes tests, external logistics and uncertain links', async () => {
    Object.assign(process.env, {
      IFOOD_PDV_ENABLED: 'true',
      IFOOD_CLIENT_ID: 'test',
      IFOOD_CLIENT_SECRET: 'test',
      IFOOD_EVENT_MODE: 'webhook',
    });
    const merchantId = randomUUID();
    await db
      .model('Restaurant')
      .updateOne(
        { _id: a._id },
        {
          $set: {
            ifoodWidgetMerchantId: merchantId,
            ifoodManagedMerchantId: merchantId,
            ifoodPdvSince: new Date(0),
          },
        },
      );
    for (const extra of [
      { rappidexNoLink: true },
      {},
      { test: true, rappidexNoLink: true },
      { deliveredBy: 'IFOOD', rappidexNoLink: true },
      { rappidexNoLink: true, destination: { address: 'Rua', requiresExternalCode: true } },
      { rappidexNoLink: true, destination: {} },
      { rappidexDeliveryId: randomUUID() },
      { rappidexSyncAfter: new Date() },
      { rappidexStatus: 'DESVINCULADO', rappidexDeliveryId: randomUUID() },
    ]) {
      await db
        .model('IfoodOrder')
        .create({
          restaurantId: a._id,
          merchantId,
          orderId: randomUUID(),
          eventId: randomUUID(),
          displayId: '123',
          placedAt: new Date(),
          eventAt: new Date(),
          status: statuses.READY_TO_PICKUP,
          orderType: 'DELIVERY',
          deliveredBy: 'MERCHANT',
          totalCents: 2000,
          items: [],
          destination: { address: 'Rua' },
          acceptedInMenuFlow: true,
          readyInMenuFlow: true,
          courierDue: new Date(),
          ...extra,
        });
    }
    await api.tick();
    const initialCount = (await list(owner)).entries.length;
    const group = (await list(owner)).jobs.filter((j) => j.source === 'IFOOD');
    assert.equal(group.length, 2);
    assert.equal(await db.model('IfoodOrder').countDocuments({
      restaurantId: a._id,
      logisticsError: { $in: ['Validar código no Gestor iFood', 'Endereço indisponível no iFood'] },
    }), 2);
    assert.equal((await list(owner)).entries.length, initialCount);
    const selected = group[0];
    await command(owner, selected, 'ASSIGN', { driver: A.id });
    const mine = async () => (await list(A.token)).jobs.find((j) => j.id === selected.id);
    // No API imitation. Start from a persisted pickup and exercise the state
    // barrier before and after persisted official event states.
    const oid = new (require('mongoose').Types.ObjectId)(selected.id);
    await db.collection('courier_jobs').updateOne({ _id: oid }, { $set: { stage: 'PICKED' } });
    const order = db.model('IfoodOrder');
    await order.updateOne({ _id: oid }, { $set: { courierStage: 'PICKED' } });
    await command(A.token, await mine(), 'OUT', {}, 409);
    await order.updateOne({ _id: oid }, { $set: { status: statuses.DISPATCHED, courierDue: new Date() } });
    await api.tick();
    for (const stage of ['OUT', 'ARRIVED', 'DONE']) await command(A.token, await mine(), stage);
    assert.equal((await mine()).stage, 'VERIFYING');
    assert.equal((await list(owner)).entries.length, initialCount);
    for (let n = 0; n < 2; n++) {
      await order.updateOne({ _id: oid }, { $set: { status: statuses.CONCLUDED, courierDue: new Date() } });
      await api.tick();
      assert.equal((await mine()).stage, 'DONE');
      assert.equal(await db.collection('courier_earnings').countDocuments({ job: oid, type: 'RIDE' }), 1);
      assert.equal((await list(owner)).entries.length, initialCount + 1);
    }
  });
  test('plan and store controls, reports and isolated notifications', async () => {
    const plan = await db
      .model('BillingPlan')
      .create({
        name: 'Teste',
        active: true,
        isDefault: true,
        tiers: [{ minRevenueCents: 0, maxRevenueCents: null, amountCents: 3000 }],
      });
    const access = (kind, key, enabled) => call('/couriers/admin/' + key, admin, { kind, enabled }, 'PATCH');
    await access('plan', plan.id, true);
    await access('store', a.id, null);
    assert.equal((await list(owner)).config.enabled, true);
    await access('plan', plan.id, false);
    assert.equal((await list(owner)).config.enabled, false);
    assert.equal((await list(other)).alerts.length, 0);
    await access('store', a.id, true);
    const { start, end } = await list(A.token);
    const pdf = await fetch(url + '/couriers/report?start=' + start + '&end=' + end + '&driver=' + B.id, {
      headers: { Authorization: 'Bearer ' + A.token },
    });
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.equal(
      Buffer.from(await pdf.arrayBuffer())
        .subarray(0, 4)
        .toString(),
      '%PDF',
    );
    await call('/couriers/admin/' + a.id, A.token, { kind: 'store', enabled: false }, 'PATCH', 403);
    assert.ok((await call('/couriers/admin', admin)).shops.length >= 2);
  });
  test('grouped courier finance, exact preview, concurrent confirmation, historical receipts and tenant isolation',async()=>{
    const {Types}=require('mongoose');
    const ledger=db.collection('courier_earnings'),batches=db.collection('courier_payment_batches');
    // Dedicated historical period keeps these test fixtures separate from
    // orders produced in the other integration tests. Same displayed name,
    // different driver IDs must remain separate groups.
    const start='2025-01-07',end='2025-01-13',at=new Date('2025-01-09T15:00:00Z');
    const restaurantId=a._id,driver=new Types.ObjectId(A.id),second=new Types.ObjectId(B.id);
    const makeEntry=(ownerId,member,amount,kind='RIDE',paid=false)=>({
      _id:new Types.ObjectId(),restaurantId:ownerId,driver:member,name:'Mesmo nome',
      job:new Types.ObjectId(),number:'MF-TEST',key:'finance-test:'+randomUUID(),type:kind,amount,at,
      ...(paid&&{paidAt:new Date('2025-01-10T15:00:00Z')})
    });
    const pending=Array.from({length:61},()=>makeEntry(restaurantId,driver,700));
    const daily=makeEntry(restaurantId,driver,3000,'DAILY'),already=makeEntry(restaurantId,driver,700,'RIDE',true);
    const foreign=makeEntry(b._id,driver,800),otherDriver=makeEntry(restaurantId,second,900);
    await ledger.insertMany([...pending,daily,already,foreign,otherDriver]);
    const base='/couriers/finance',q='start='+start+'&end='+end,own=q+'&driver='+A.id;
    const summary=await call(base+'/summary?'+q,owner);
    assert.equal(summary.groups.length,2);
    const group=summary.groups.find(g=>g.driver===A.id);
    assert.equal(group.pending,61*700+3000);
    assert.equal(group.paid,700);assert.equal(group.pendingCount,62);assert.equal(group.dailyCount,1);
    assert.equal((await call(base+'/summary?'+q,other)).totals.amount,800);
    await call(base+'/summary?'+q,A.token,undefined,'GET',403);
    const d1=await call(base+'/detail?'+own+'&status=PENDING',owner);
    assert.equal(d1.entries.length,50);assert.equal(d1.hasMore,true);
    assert.equal((await call(base+'/detail?'+own+'&status=PENDING&page=2',owner)).entries.length,12);
    const getPreview=()=>call(base+'/preview?'+own,owner);
    const payload=p=>({driver:p.driver,start:p.start,end:p.end,count:p.count,amount:p.amount,fingerprint:p.fingerprint});
    const stale=await getPreview(),additional=makeEntry(restaurantId,driver,600);
    await ledger.insertOne(additional);
    await call(base+'/settle',owner,payload(stale),'POST',409);
    assert.equal(await ledger.countDocuments({restaurantId,driver,at,paidAt:null}),63);
    const current=payload(await getPreview());
    await call(base+'/settle',other,current,'POST',409);
    await call(base+'/settle',A.token,current,'POST',403);
    // Repeated click / lost HTTP response returns the original batch.
    const [first,secondResponse]=await Promise.all([call(base+'/settle',owner,current),call(base+'/settle',owner,current)]);
    assert.equal(first.id,secondResponse.id);
    assert.equal(first.count,63);assert.equal(first.amount,61*700+3000+600);
    assert.equal(await batches.countDocuments({restaurantId,driver,fingerprint:current.fingerprint}),1);
    assert.equal(await ledger.countDocuments({restaurantId,driver,at,paidAt:null}),0);
    assert.equal(await ledger.countDocuments({restaurantId,driver,at,paymentBatchId:new Types.ObjectId(first.id)}),63);
    assert.equal(await ledger.countDocuments({_id:{$in:[foreign._id,otherDriver._id]},paidAt:null}),2);
    assert.equal(await ledger.countDocuments({_id:already._id,paymentBatchId:{$exists:false}}),1);
    const historical=await call(base+'/detail?'+own,owner);
    assert.equal(historical.batches[0].id,first.id);
    assert.equal((await getPreview()).count,0);
    const receiptPath=base+'/batches/'+first.id+'/report';
    await call(receiptPath,other,undefined,'GET',404);
    for(const path of [receiptPath,base+'/report?'+q,base+'/report?'+own]){
      const pdf=await fetch(url+path,{headers:{Authorization:'Bearer '+owner}});
      assert.equal(pdf.status,200);assert.equal(pdf.headers.get('content-type'),'application/pdf');
      assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0,4).toString(),'%PDF');
    }
    // Entries arriving after the confirmation remain pending, not included
    // in an idempotent retry of the original payment.
    const later=makeEntry(restaurantId,driver,1000);await ledger.insertOne(later);
    assert.equal((await call(base+'/settle',owner,current)).id,first.id);
    assert.equal((await getPreview()).amount,1000);
  });


  test('employee custom permissions, server projection, revocation, audit and owner isolation',async()=>{
    const login={email:randomUUID()+'@example.test',password:randomUUID()};
    const body={name:'Atendimento',employeePosition:'ATTENDANT',...login};
    await call('/restaurants/me/users',owner,{...body,permissions:['SUPER_ADMIN']},'POST',403);
    const created=await call('/restaurants/me/users',owner,{...body,permissions:['ORDERS_VIEW']});
    const path='/restaurants/me/users/'+created.id;
    const {accessToken:token,user}=await call('/auth/login',null,login);
    assert.equal(user.home,'/funcionario/pedidos');
    await call('/restaurants/'+a.id+'/orders',token,undefined,'GET',403);
    const orders=await call('/employee/orders',token);
    assert.ok(orders.every(o=>o.restaurantId===a.id&&!('totalCents' in o)&&!('phone' in o)&&!('publicToken' in o)));
    await call('/employee/orders/'+a.id+'/status',token,{status:'CANCELLED'},'PATCH',403);
    await call(path,other,{permissions:[]},'PATCH',404);
    await call(path,owner,{permissions:[]},'PATCH');
    await call('/auth/me',token,undefined,'GET',401);
    const renewed=await call('/auth/login',null,login);
    await call('/employee/orders',renewed.accessToken,undefined,'GET',403);
    assert.equal(renewed.user.home,'/funcionario');
    await call(path,owner,{employeePosition:'STOCK'},'PATCH');
    await call('/auth/me',renewed.accessToken,undefined,'GET',401);
    assert.equal(await db.model('AuditLog').countDocuments({targetId:new (require('mongoose').Types.ObjectId)(created.id),action:'STORE_ACCESS_CHANGED'}),2);
  });

  test('report in Orders, switch mid-route once, protect staff, preserve payout and resolve after delivery',async()=>{
    await setup();
    const rider=await make('Bruno'), next=await make('Raquel');
    await call('/restaurants/me/users/'+next.id,owner,{courier:{...profile,pay:'FIXED',fixed:987}},'PATCH');
    const login={email:randomUUID()+'@example.test',password:randomUUID()};
    await call('/restaurants/me/users',owner,{name:'Balcão',employeePosition:'ATTENDANT',...login,permissions:['ORDERS_VIEW']});
    const {accessToken:viewer}=await call('/auth/login',null,login);
    const key=await ready('WEB');
    const current=async()=> (await list(owner)).jobs.find(j=>j.id===key);
    const board=async(token=owner)=>(await call('/couriers/order-board',token)).find(j=>j.id===key);
    const path='/couriers/jobs/'+key;
    await command(owner,await current(),'ASSIGN',{driver:rider.id});
    for(const step of ['PICKED','OUT'])await command(rider.token,await current(),step);
    await command(rider.token,await current(),'ISSUE',{message:'   '},400);
    await command(next.token,await current(),'ISSUE',{message:'Pneu furado'},403);
    await command(rider.token,await current(),'ISSUE',{message:'Pneu furado'});
    const alert=await board();
    assert.equal(alert.issue,'Pneu furado');
    assert.equal(alert.reportedBy,'Bruno');
    assert.equal(alert.stage,'OUT');
    assert.ok(alert.issueAt);
    assert.equal(await board(other),undefined);
    const employeeAlert=await board(viewer);
    assert.equal(employeeAlert.issue,alert.issue);
    for(const field of ['price','phone','address','driver','version','code'])assert.ok(!(field in employeeAlert));
    await call('/couriers/order-board',rider.token,undefined,'GET',403);
    await call(path+'/replacements',viewer,undefined,'GET',403);
    await call(path+'/replacements',other,undefined,'GET',409);
    const {options}=await call(path+'/replacements',owner);
    assert.ok(!options.some(d=>d.id===rider.id));
    assert.equal(options.find(d=>d.id===next.id).price,987);
    const input={driver:next.id,handoverConfirmed:true,message:'Substituta recebeu a entrega'};
    await command(owner,alert,'REASSIGN',{...input,handoverConfirmed:false},400);
    await command(owner,alert,'REASSIGN',{...input,expectedPrice:900},409);
    await command(owner,alert,'REASSIGN',{...input,expectedDaily:4500},409);
    const foreign=await db.model('User').create({name:'Outra loja',email:randomUUID()+'@example.test',passwordHash:'test',
      role:'EMPLOYEE',restaurantId:b._id,employeePosition:'COURIER',courierAvailable:true,courier:profile});
    assert.ok(foreign);
    assert.ok(!(await call(path+'/replacements',owner)).options.some(d=>d.id===foreign.id));
    await command(owner,alert,'REASSIGN',{...input,driver:foreign.id},409);
    await command(owner,alert,'REASSIGN',{...input,driver:rider.id},409);
    await command(viewer,alert,'REASSIGN',input,403);
    await command(rider.token,alert,'RESOLVE_ISSUE',{},403);
    await call('/couriers/availability',next.token,{available:false},'PATCH');
    await command(owner,alert,'REASSIGN',input,409);
    assert.equal((await board()).driver,rider.id);
    await call('/couriers/availability',next.token,{available:true},'PATCH');
    const race=await Promise.all([0,1].map(()=>command(owner,alert,'REASSIGN',input,0)));
    assert.deepEqual(race.map(r=>r.status).sort(),[201,409]);
    const active=await board();
    assert.equal(active.driver,next.id);
    assert.equal(active.stage,'OUT');
    assert.equal(active.reportedBy,'Bruno');
    assert.equal((await current()).issue,alert.issue);
    assert.ok(!(await list(rider.token)).jobs.some(j=>j.id===key));
    const previous=await db.model('User').findById(rider.id).select('+courierJobs').lean();
    assert.equal(previous.courierJobs.length,0);
    await command(rider.token,active,'ARRIVED',{},403);
    await command(next.token,active,'ARRIVED');
    const code=(await db.model('Order').findById(key).select('+deliveryCode')).deliveryCode;
    await command(next.token,await board(),'DONE',{code});
    const closed=await board();
    assert.equal(closed.stage,'DONE');
    assert.equal(closed.issue,alert.issue);
    await command(owner,closed,'REASSIGN',{...input,driver:rider.id},409);
    const entries=await db.collection('courier_earnings').find({job:new (require('mongoose').Types.ObjectId)(key)}).toArray();
    assert.deepEqual(entries.map(e=>[String(e.driver),e.amount]),[[next.id,987]]);
    await command(owner,closed,'RESOLVE_ISSUE',{message:'Pedido entregue'});
    assert.equal(await board(),undefined);
    assert.equal(await board(viewer),undefined);
    const history=await call(path+'/history',owner);
    assert.equal(history.filter(e=>e.action==='REASSIGN').length,1);
    assert.equal(history.find(e=>e.action==='REASSIGN').details.previousName,'Bruno');
    assert.match(history.find(e=>e.action==='RESOLVE_ISSUE').details.message,/Pedido entregue/);
    assert.equal(JSON.stringify(await call('/customer/orders',customer.token)).includes('Pneu furado'),false);
  });

  test('troca antes da retirada exige novo repasse manual e conserva o prazo original',async()=>{
    await setup();
    const first=await make('Entregador manual A'),second=await make('Entregador manual B');
    for (const user of [first,second]) {
      await call('/restaurants/me/users/'+user.id,owner,{courier:{...profile,pay:'MANUAL',daily:0}},'PATCH');
    }
    const key=await ready('POS');
    const path='/couriers/jobs/'+key;
    const current=async()=> (await list(owner)).jobs.find(j=>j.id===key);
    await command(owner,await current(),'ASSIGN',{driver:first.id,manual:223});
    const id=new (require('mongoose').Types.ObjectId)(key);
    const deadline=new Date(Date.now()+185000);
    await db.collection('courier_jobs').updateOne({_id:id},{$set:{delayAt:deadline}});
    const offer=(await call(path+'/replacements',owner)).options.find(d=>d.id===second.id);
    assert.ok(offer.manual);
    assert.equal(offer.price,undefined);
    const data={driver:second.id,message:'Troca de turno',handoverConfirmed:true};
    const before=await current();
    await command(owner,before,'REASSIGN',data,409);
    assert.equal((await current()).driver,first.id);
    await command(owner,before,'REASSIGN',{...data,manual:500});
    const job=await db.collection('courier_jobs').findOne({_id:id});
    assert.equal(String(job.driver),second.id);
    assert.equal(job.price,500);
    assert.equal(+job.delayAt,+deadline);
    await command(second.token,await current(),'ISSUE',{message:'Cliente pediu cancelamento'});
    await call('/restaurants/'+a.id+'/orders/'+key+'/status',owner,{status:'CANCELLED'},'PATCH');
    await api.tick();
    const cancelled=(await call('/couriers/order-board',owner)).find(j=>j.id===key);
    assert.equal(cancelled.stage,'CANCELLED');
    assert.ok(cancelled.issue);
    await command(owner,cancelled,'RESOLVE_ISSUE');
    assert.equal(await db.collection('courier_earnings').countDocuments({job:id}),0);
  });
});
