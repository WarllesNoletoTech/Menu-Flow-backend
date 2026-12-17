const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Test } = require('@nestjs/testing');
const { ValidationPipe } = require('@nestjs/common');
const { JwtGuard } = require('../dist/auth/jwt.guard');
const { ManagementAccess } = require('../dist/ifood-management/access');
const { MerchantController, shifts } = require('../dist/ifood-management/merchant.controller');
const { IfoodCatalogController } = require('../dist/ifood-management/catalog.controller');
const { editItem, newItem, patch, encodedPhoto } = require('../dist/ifood-management/catalog');

const restaurantId = 'a'.repeat(24),
  merchantId = randomUUID();
const owner = { user: { role: 'RESTAURANT_ADMIN', restaurantId } };
const pdv = { app: 'pdv', restaurantId, merchantId };
const target = '/' + restaurantId + '/' + merchantId;
const catalog = '/pdv' + target + '/catalog';
const bindings = [{ _id: restaurantId, ifoodWidgetMerchantId: merchantId }];
const stores = {
  find: () => ({ select: () => ({ lean: async () => bindings }) }),
  exists: async (q) =>
    q._id === restaurantId && q.ifoodWidgetMerchantId === merchantId && q.blocked === false,
};
Object.assign(process.env, {
  IFOOD_EVENT_MODE: 'polling',
  IFOOD_PDV_ENABLED: 'true',
  IFOOD_CLIENT_ID: 'test-pdv',
  IFOOD_CLIENT_SECRET: 'secret-pdv',
  IFOOD_LOGISTICS_ENABLED: 'true',
  IFOOD_LOGISTICS_CLIENT_ID: 'test-logistics',
  IFOOD_LOGISTICS_CLIENT_SECRET: 'secret-logistics',
});

test('Merchant separa o cliente e a loja, pagina sem expor outros estabelecimentos', async (t) => {
  const first = [
    ...Array.from({ length: 99 }, () => ({ id: randomUUID() })),
    { id: merchantId, name: 'Loja' },
  ];
  const pages = [];
  const access = new ManagementAccess(
    stores,
    {
      managementRequest: async (path) => {
        pages.push(path);
        return Response.json(path.endsWith('page=1&size=100') ? first : [{ id: randomUUID() }]);
      },
    },
    { accessToken: async () => 'log-token', observeRateLimit() {} },
  );
  const { stores: rows, clientId } = await access.list(owner, 'pdv');
  assert.equal(clientId, 'test-pdv');
  assert.deepEqual(
    rows.map((r) => r.merchantId),
    [merchantId],
  );
  assert.equal(pages[1], '/merchant/v1.0/merchants?page=2&size=100');
  assert.equal((await access.list({ user: { role: 'SUPER_ADMIN' } }, 'pdv')).stores.length, 101);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer log-token');
    assert.match(url, /^https:\/\/merchant-api\.ifood\.com\.br\/merchant\/v1\.0\/merchants\?page=1/);
    return Response.json([{ id: merchantId }]);
  });
  assert.equal((await access.list(owner, 'logistics')).clientId, 'test-logistics');
  assert.throws(() => access.scope(owner, { ...pdv, app: 'logistics' }, true), /incompatível/);
  assert.throws(() => access.scope(owner, { ...pdv, restaurantId: 'b'.repeat(24) }), { status: 403 });
  await assert.rejects(access.scope(owner, { ...pdv, merchantId: randomUUID() })('/status'), { status: 409 });
});

test('revogação durante a consulta e falha remota não vazam dados', async () => {
  let bound = true;
  const access = new ManagementAccess(
    { exists: async () => bound },
    {
      managementRequest: async () => {
        bound = false;
        return Response.json({ name: 'confidencial' });
      },
    },
  );
  await assert.rejects(access.scope(owner, pdv)(''), { status: 409 });
  const denied = new ManagementAccess(stores, {
    managementRequest: async () => new Response('secret', { status: 401 }),
  });
  await assert.rejects(
    denied.scope(owner, pdv)(''),
    (e) => e.status === 502 && !e.message.includes('secret'),
  );
});

async function harness(t) {
  const calls = [];
  const access = new ManagementAccess(stores, {
    managementRequest: async (path, init) => {
      const body = init.body && JSON.parse(init.body);
      calls.push({ path, method: init.method, body });
      return Response.json(remote.reply(path, init.method, body));
    },
  });
  const remote = { reply: () => ({}) };
  const module = await Test.createTestingModule({
    controllers: [MerchantController, IfoodCatalogController],
    providers: [{ provide: ManagementAccess, useValue: access }],
  })
    .overrideGuard(JwtGuard)
    .useValue({
      canActivate(context) {
        const req = context.switchToHttp().getRequest();
        req.user = { ...owner.user, role: req.headers.role || owner.user.role };
        return true;
      },
    })
    .compile();
  const app = module.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  t.after(() => app.close());
  const root = await app.getUrl();
  async function request(path, method = 'GET', data, expected, role) {
    const multipart = data instanceof FormData;
    const res = await fetch(root + '/ifood-management' + path, {
      method,
      body: multipart ? data : JSON.stringify(data),
      headers: { ...(!multipart ? { 'Content-Type': 'application/json' } : {}), ...(role ? { role } : {}) },
    });
    const text = await res.text();
    assert.equal(res.status, expected ?? (method === 'POST' ? 201 : 200), path + ' ' + text.slice(0, 240));
    return text && JSON.parse(text);
  }
  return { calls, remote, request };
}
test('Merchant keeps the Brasília clock for iFood even when UTC is already tomorrow', async (t) => {
  const { remote, calls, request } = await harness(t);
  t.mock.method(Date, 'now', () => Date.parse('2026-12-17T00:18:30Z'));
  const path = '/pdv' + target + '/merchant/interruptions';
  let saved;
  remote.reply = (_, method, data) => {
    if (method === 'GET') return [saved];
    // Model a store which uses the supplied local clock, ignoring the ISO offset.
    const wall = (v) => v.slice(0, 19);
    saved = { id: 'test', description: data.description, start: wall(data.start), end: wall(data.end) };
    return saved;
  };
  await request(path, 'POST', {
    description: 'Teste',
    start: '2026-12-17T00:19:00.000Z',
    end: '2026-12-17T00:49:00.000Z',
  });
  assert.deepEqual(calls.at(-1).body, {
    description: 'Teste',
    start: '2026-12-16T21:19:00-03:00',
    end: '2026-12-16T21:49:00-03:00',
  });
  const [pause] = await request(path);
  assert.equal(pause.start, '2026-12-16T21:19:00');
  assert.equal(pause.end, '2026-12-16T21:49:00');
  await request(path, 'POST', {
    description: 'Virada',
    start: '2026-12-16T23:45:00-03:00',
    end: '2026-12-17T03:15:00Z',
  });
  assert.equal(calls.at(-1).body.start, '2026-12-16T23:45:00-03:00');
  assert.equal(calls.at(-1).body.end, '2026-12-17T00:15:00-03:00');
  await request(path, 'POST', {
    description: 'Meia-noite',
    start: '2027-01-01T03:00:00Z',
    end: '2027-01-01T03:30:00Z',
  });
  assert.equal(calls.at(-1).body.start, '2027-01-01T00:00:00-03:00');
});

test('Merchant via HTTP: detalhes, disponibilidade, pausa e substituição protegida da semana', async (t) => {
  const { calls, remote, request } = await harness(t);
  const base = '/pdv' + target + '/merchant';
  const monday = { dayOfWeek: 'MONDAY', start: '08:00:00', duration: 120 };
  remote.reply = (path) =>
    path.endsWith('/opening-hours')
      ? { shifts: [monday] }
      : path.endsWith('/status')
        ? [{ operation: 'DELIVERY', salesChannel: 'IFOOD', state: 'OK', available: true }]
        : path.endsWith('/interruptions')
          ? [{ id: 'pause' }]
          : { id: merchantId };
  assert.equal((await request(base + '/details')).id, merchantId);
  assert.equal(calls[0].path, '/merchant/v1.0/merchants/' + merchantId);
  assert.equal((await request(base + '/status'))[0].available, true);
  const start = new Date(Date.now() + 60000).toISOString(),
    end = new Date(Date.now() + 1800000).toISOString();
  await request(base + '/interruptions', 'POST', { description: 'Teste', start, end });
  assert.equal(Date.parse(calls.at(-1).body.start), Date.parse(start));
  assert.equal((await request(base + '/interruptions'))[0].id, 'pause');
  await request(base + '/interruptions/pause', 'DELETE');
  assert.equal(calls.at(-1).method, 'DELETE');
  const current = await request(base + '/opening-hours');
  const weekend = [
    ['SATURDAY', '10:00', 540],
    ['SUNDAY', '09:00', 180],
    ['SUNDAY', '13:00', 180],
    ['SUNDAY', '17:00', 360],
  ].map(([dayOfWeek, start, duration]) => ({ dayOfWeek, start, duration }));
  const data = { version: current.version, shifts: [...current.shifts, ...weekend] };
  await request(base + '/opening-hours', 'PUT', data);
  assert.deepEqual(calls.at(-1).body, {
    storeId: merchantId,
    shifts: [monday, ...weekend.map((s) => ({ ...s, start: s.start + ':00' }))],
  });
  await request(base + '/opening-hours', 'PUT', { ...data, version: 'old' }, 409);
  await request(base + '/opening-hours', 'PUT', { ...data, shifts: [monday, monday] }, 400);
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 1);
  assert.throws(
    () =>
      shifts([
        { dayOfWeek: 'SUNDAY', start: '23:00', duration: 120 },
        { dayOfWeek: 'MONDAY', start: '00:30', duration: 60 },
      ]),
    /sobrepostos/,
  );
});
test('Catalog via HTTP: somente PDV, categoria, foto, produto e grupo com dois complementos', async (t) => {
  const { calls, remote, request } = await harness(t);
  await request('/logistics' + target + '/catalog/catalogs', 'GET', undefined, 404);
  await request(catalog + '/catalogs', 'GET', undefined, 403, 'EMPLOYEE');
  assert.equal(calls.length, 0);
  let flat;
  remote.reply = (path, method, data) => {
    if (path.endsWith('/image/upload')) return { imagePath: 'store/a.png' };
    if (path.endsWith('/items') && method === 'PUT') flat = data;
    if (path.endsWith('/flat')) return flat;
    return {};
  };
  await request(catalog + '/catalogs/main/categories', 'POST', { name: 'Teste Homologação' });
  assert.equal(calls[0].path, '/catalog/v2.0/merchants/' + merchantId + '/catalogs/main/categories');
  const form = new FormData();
  form.append(
    'file',
    new Blob(
      [
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXBQAAAAASUVORK5CYII=',
          'base64',
        ),
      ],
      { type: 'image/png' },
    ),
    'foto.png',
  );
  const { imagePath } = await request(catalog + '/images', 'POST', form);
  assert.match(calls.at(-1).body.image, /^data:image\/png;base64,/);
  const data = { name: 'Produto Teste', categoryId: 'cat', status: 'AVAILABLE', price: 15, imagePath };
  const { id } = await request(catalog + '/items', 'POST', data);
  assert.equal(flat.item.id, id);
  assert.equal(flat.products[0].imagePath, imagePath);
  await request(catalog + '/items/' + id, 'PUT', {
    name: 'Extras',
    options: ['A', 'B'].map((name) => ({ ...data, name, price: 2 })),
  });
  assert.deepEqual(
    flat.optionGroups[0].optionIds,
    flat.options.map((o) => o.id),
  );
  assert.equal(flat.products[0].optionGroups[0].id, flat.optionGroups[0].id);
  assert.equal(flat.options.length, 2);
  const opt = flat.options[1];
  await request(catalog + '/items/' + id, 'PUT', {
    productId: opt.productId,
    name: 'B2',
    imagePath: 'store/b.png',
    price: 1,
    status: 'UNAVAILABLE',
  });
  assert.equal(flat.products[2].name, 'B2');
  assert.equal(flat.products[2].imagePath, 'store/b.png');
  assert.deepEqual(flat.options[1], opt);
  assert.equal(flat.products[1].name, 'A');
});
test('Catalog via HTTP: PATCH de itens em lote e de complementos, com consulta do lote', async (t) => {
  const { calls, remote, request } = await harness(t);
  remote.reply = (path) => (path.endsWith('/batch/b1') ? { status: 'COMPLETED' } : { batchId: 'b1' });
  const rows = ['a', 'b'].map((id) => ({ id, productId: 'p' + id, status: 'UNAVAILABLE', price: 3.25 }));
  for (const [path, changes, body] of [
    ['/items/price', rows, { prices: rows.map(({ productId, price }) => ({ productId, price })) }],
    ['/items/status', rows, { items: rows.map(({ id, status }) => ({ id, status })) }],
    ['/options/price', [rows[1]], { optionId: 'b', price: { value: 3.25 } }],
    ['/options/status', [rows[1]], { optionId: 'b', status: 'UNAVAILABLE' }],
  ]) {
    assert.equal((await request(catalog + path, 'PATCH', { changes })).batchId, 'b1');
    assert.deepEqual(calls.at(-1), {
      method: 'PATCH',
      path: '/catalog/v2.0/merchants/' + merchantId + path,
      body,
    });
  }
  assert.equal((await request(catalog + '/batch/b1')).status, 'COMPLETED');
});
test('Catalog recusa preços inválidos, identificadores duplicados, foto disfarçada e produtos de outro item', () => {
  const data = { name: 'A', status: 'AVAILABLE', price: 1, categoryId: 'cat' };
  assert.throws(() => patch('options', 'price', [{ id: 'opt', price: 1.222 }]));
  assert.throws(() => patch('items', 'status', [{ id: 'a' }, { id: 'a' }]), /repetida/);
  assert.throws(() => patch('items', 'other', [{ id: 'a' }]));
  assert.throws(() => encodedPhoto({ buffer: Buffer.from('texto qualquer'), mimetype: 'image/png' }));
  assert.throws(() => editItem(newItem(data), { name: 'Outro', productId: 'other' }), /pertence/);
});
