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

test('uma resposta nula não confirma a remoção de todas as pausas', async () => {
  const access = new ManagementAccess(stores, {
    managementRequest: async () => Response.json(null),
  });
  await assert.rejects(access.pauseScope(owner, pdv)('/interruptions'), { status: 502 });
});

async function harness(t) {
  const calls = [];
  const access = new ManagementAccess(stores, {
    managementRequest: async (path, init) => {
      const body = init.body && JSON.parse(init.body);
      if ((path.endsWith('/interruptions') || path.startsWith('/catalog/v2.0/')) && init.method === 'GET') {
        assert.equal(init.cache, 'no-store');
        assert.match(init.headers['Cache-Control'], /no-cache/);
      }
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
    start: '2026-12-16T21:19:00',
    end: '2026-12-16T21:49:00',
  });
  const [pause] = await request(path);
  assert.equal(pause.start, '2026-12-16T21:19:00');
  assert.equal(pause.end, '2026-12-16T21:49:00');
  await request(path, 'POST', {
    description: 'Virada',
    start: '2026-12-16T23:45:00-03:00',
    end: '2026-12-17T03:15:00Z',
  });
  assert.equal(calls.at(-1).body.start, '2026-12-16T23:45:00');
  assert.equal(calls.at(-1).body.end, '2026-12-17T00:15:00');
  await request(path, 'POST', {
    description: 'Meia-noite',
    start: '2027-01-01T03:00:00Z',
    end: '2027-01-01T03:30:00Z',
  });
  assert.equal(calls.at(-1).body.start, '2027-01-01T00:00:00');
});

test('pausa imediata de 22h09 não vira agendamento de 01h09 ao normalizar um offset', async (t) => {
  const { remote, calls, request } = await harness(t);
  const path = '/pdv' + target + '/merchant/interruptions';
  const input = { description: 'Intervalo', start: '2026-12-17T01:09:54.000Z', end: '2026-12-17T01:24:54.000Z' };
  t.mock.method(Date, 'now', () => Date.parse(input.start));
  // Reproduce the observed shift if a timestamp is normalized before reading the local clock.
  const local = value => /(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ? new Date(value).toISOString().slice(0, 19) : value;
  let saved;
  remote.reply = (_, method, data) => {
    if (method === 'GET') return [saved];
    saved = { id: 'p1', ...data, start: local(data.start), end: local(data.end) };
    return saved;
  };
  assert.equal(local('2026-12-16T22:09:54-03:00'), '2026-12-17T01:09:54');
  await request(path, 'POST', input);
  const [row] = await request(path);
  assert.equal(row.start, '2026-12-16T22:09:54');
  assert.equal(row.end, '2026-12-16T22:24:54');
  await request(path, 'POST', { ...input, start: '2026-12-17T01:09:54' }, 400);
  assert.equal(calls.filter(c => c.method === 'POST').length, 1);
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
  assert.equal(Date.parse(calls.at(-1).body.start + '-03:00'), Date.parse(start));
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
test('Catalog: recupera um produto existente mesmo quando a categoria veio sem itens', async (t) => {
  const { calls, remote, request } = await harness(t);
  const path = catalog + '/categories/homologacao/items';
  await request(path, 'GET', undefined, 403, 'EMPLOYEE');
  await request(path.replace('homologacao', 'invalid!'), 'GET', undefined, 400);
  assert.equal(calls.length, 0);
  const item = {
    id: 'item-1', productId: 'produto-1', categoryId: 'homologacao',
    status: 'AVAILABLE', price: { value: 25 },
  };
  const product = { id: item.productId, name: 'Produto Teste' };
  remote.reply = (url) => {
    if (url.endsWith('categories?include_items=true'))
      return [{ id: 'homologacao', name: 'Teste Homologação' }];
    if (url.endsWith('/categories/homologacao/items'))
      return { categoryId: 'homologacao', items: [item], products: [product] };
    if (url.endsWith('/items/item-1/flat'))
      return { item: { ...item, type: 'DEFAULT' }, products: [product] };
    throw new Error('Rota inesperada');
  };
  const [category] = await request(catalog + '/catalogs/main/categories');
  assert.equal(category.items, undefined);
  const [row] = await request(path);
  assert.equal(calls.at(-1).path, '/catalog/v2.0/merchants/' + merchantId + '/categories/homologacao/items');
  assert.deepEqual(row, {
    id: item.id, productId: product.id, name: product.name, price: item.price, status: 'AVAILABLE',
  });
  const detail = await request(catalog + '/items/' + row.id);
  assert.equal(detail.products[0].name, 'Produto Teste');
  assert.ok(calls.every((c) => c.method === 'GET'));
});

test('Catalog: não mistura categorias, mantém pausados e distingue falha de lista vazia', async (t) => {
  const { remote, request } = await harness(t);
  const path = catalog + '/categories/cat/items';
  const row = { id: 'item', productId: 'p', status: 'UNAVAILABLE', price: { value: 25 } };
  remote.reply = () => [{ item: row, products: [{ id: 'p', name: 'Teste' }] }, { ...row, name: 'Teste' }];
  assert.deepEqual(await request(path), [{ ...row, name: 'Teste' }]);
  remote.reply = () => [{ itemId: 'other', product: { id: 'main', name: 'Outro' }, price: 10 }];
  assert.deepEqual(await request(path), [{ id: 'other', productId: 'main', name: 'Outro', price: { value: 10 } }]);
  remote.reply = () => [];
  assert.deepEqual(await request(path), []);
  for (const bad of [null, {}, { categoryId: 'different', items: [] }, [{ ...row, categoryId: 'wrong' }], [{ productId: 'id' }]]) {
    remote.reply = () => bad;
    await request(path, 'GET', undefined, 502);
  }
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
  const before = structuredClone(flat.item);
  await request(catalog + '/items/' + id, 'PUT', {
    productId: before.productId,
    name: 'Produto Teste 2',
    description: 'Hambúrguer artesanal',
    imagePath: 'store/nova.png',
  });
  assert.deepEqual(flat.item, before);
  assert.deepEqual(flat.products[0], {
    id: before.productId,
    name: 'Produto Teste 2',
    description: 'Hambúrguer artesanal',
    imagePath: 'store/nova.png',
  });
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
test('Catalog via HTTP: preço e disponibilidade individuais usam o ID do item', async (t) => {
  const { calls, remote, request } = await harness(t);
  remote.reply = () => ({});
  const id = 'item-2';
  for (const [field, change, body] of [
    ['price', { productId: 'product-2', price: 20 }, { itemId: id, price: { value: 20 } }],
    ['price', { price: 22.9 }, { itemId: id, price: { value: 22.9 } }],
    ['status', { status: 'UNAVAILABLE' }, { itemId: id, status: 'UNAVAILABLE' }],
    ['status', { status: 'AVAILABLE' }, { itemId: id, status: 'AVAILABLE' }],
  ]) {
    const path = '/items/' + field;
    const result = await request(catalog + path, 'PATCH', { changes: [{ id, ...change }] });
    assert.equal(result.batchId, null);
    assert.deepEqual(calls.at(-1), {
      method: 'PATCH',
      path: '/catalog/v2.0/merchants/' + merchantId + path,
      body,
    });
  }
  for (const price of [0, -1, 2.111, '20', null])
    await request(catalog + '/items/price', 'PATCH', { changes: [{ id, price }] }, 400);
  assert.equal(calls.length, 4);
});

test('Catalog identifica a etapa rejeitada sem repetir a escrita nem expor a resposta do iFood', async () => {
  let count = 0;
  const send = new ManagementAccess(stores, {
    managementRequest: async () => {
      count++;
      return new Response('segredo', { status: 400 });
    },
  }).scope(owner, pdv, true);
  for (const [path, method, operation] of [
    ['/items/price', 'PATCH', 'alterar o preço'],
    ['/items', 'PUT', 'salvar os dados'],
    ['/image/upload', 'POST', 'enviar a foto'],
    ['/items/item-2/flat', 'GET', 'consultar o cardápio'],
  ]) {
    await assert.rejects(send(path, method), (e) => {
      assert.ok(e.message.includes('HTTP 400 ao ' + operation));
      assert.ok(!e.message.includes('segredo'));
      return true;
    });
  }
  assert.equal(count, 4);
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

const { OrderReceptionController } = require('../dist/ifood-management/reception.controller');
const { employeeAccess, grants, presets } = require('../dist/auth/employee-access');
const operator = { user: { role: 'EMPLOYEE', restaurantId, permissions: ['ORDERS_VIEW', 'STORE_PAUSE'] } };

test('Pausas exigem autorização específica e não dão acesso ao restante da integração', async () => {
  assert.ok(Object.values(presets).every((p) => !p.includes('STORE_PAUSE')));
  assert.ok(!employeeAccess({ permissions: ['STORE_PAUSE'] }).includes('STORE_PAUSE'));
  assert.throws(() => grants('ATTENDANT', ['STORE_PAUSE'], false), { status: 400 });
  assert.deepEqual(grants('ATTENDANT', operator.user.permissions, false), operator.user.permissions);
  const calls = [];
  const access = new ManagementAccess(
    stores,
    {
      managementRequest: async (path, init) => {
        calls.push([init.method, path]);
        return Response.json([]);
      },
    },
    {},
  );
  for (const permissions of [[], ['ORDERS_VIEW'], ['STORE_PAUSE']])
    assert.throws(() => access.pauseScope({ user: { ...operator.user, permissions } }, pdv), { status: 403 });
  assert.throws(() => access.pauseScope(operator, { ...pdv, restaurantId: 'b'.repeat(24) }), { status: 403 });
  assert.throws(() => access.scope(operator, pdv, true), { status: 403 });
  const send = access.pauseScope(operator, pdv);
  assert.throws(() => send('/opening-hours', 'PUT'), { status: 403 });
  assert.throws(() => send('/status'), { status: 403 });
  await assert.rejects(access.pauseScope(operator, { ...pdv, merchantId: randomUUID() })('/interruptions'), {
    status: 409,
  });
  const api = new MerchantController(access);
  await assert.rejects(api.read(operator, pdv, 'details'), { status: 403 });
  await api.read(operator, pdv, 'interruptions');
  await api.pause(operator, pdv, {
    start: new Date().toISOString(),
    end: new Date(Date.now() + 900000).toISOString(),
    description: 'Intervalo',
  });
  await api.remove(operator, pdv, 'active');
  assert.deepEqual(
    calls.map((c) => c[0]),
    ['GET', 'POST', 'DELETE'],
  );
});

test('Pedidos confere horários e altera somente o recebimento da própria loja', async () => {
  const store = {
    ...bindings[0],
    open: true,
    ifoodPdvSince: new Date(),
    ifoodLogisticsMode: 'LIVE',
    ifoodLogisticsMerchantId: merchantId,
  };
  const query = (data) => ({ select: () => ({ lean: async () => data }) });
  const controller = new OrderReceptionController(
    {
      findOne: (q) => {
        assert.deepEqual(q, { _id: restaurantId, blocked: false });
        return query(store);
      },
      updateOne: async (q, update) => {
        assert.equal(q._id, restaurantId);
        assert.equal(q.blocked, false);
        if (q.open !== store.open) return { matchedCount: 0 };
        assert.deepEqual(update, { $set: { open: !store.open } });
        store.open = !store.open;
        return { matchedCount: 1 };
      },
    },
    { findOne: () => query({ openingHours: [] }) },
  );
  await assert.rejects(controller.read({ user: { ...operator.user, permissions: ['ORDERS_VIEW'] } }), {
    status: 403,
  });
  await assert.rejects(controller.change(owner, { restaurantId: 'b'.repeat(24), open: false }), {
    status: 400,
  });
  await assert.rejects(controller.change(owner, { restaurantId, open: 'false' }), { status: 400 });
  const paused = await controller.change(operator, { restaurantId, open: false });
  assert.equal(paused.open, false);
  assert.equal(paused.receiving, false);
  assert.deepEqual(paused.apps, ['pdv', 'logistics']);
  await assert.rejects(controller.change(owner, { restaurantId, open: false }), { status: 409 });
  store.ifoodLogisticsMerchantId = randomUUID();
  const enabled = await controller.change(owner, { restaurantId, open: true });
  assert.equal(enabled.open, true);
  assert.equal(enabled.receiving, false);
  assert.equal(enabled.hours, 'UNCONFIGURED');
  assert.deepEqual(enabled.apps, ['pdv']);
});

test('Descrição do cardápio é opcional e editar dados não muda preço ou disponibilidade', () => {
  const item = newItem({
    categoryId: 'cat',
    name: 'Torta',
    description: '  Chocolate  ',
    status: 'AVAILABLE',
    price: 12.5,
  });
  const productId = item.item.productId;
  assert.equal(item.products[0].description, 'Chocolate');
  editItem(item, { productId, name: 'Torta de chocolate', price: 1, status: 'UNAVAILABLE' });
  assert.equal(item.products[0].description, 'Chocolate');
  assert.equal(item.item.price.value, 12.5);
  assert.equal(item.item.status, 'AVAILABLE');
  editItem(item, { productId, name: 'Torta', description: '' });
  assert.equal(item.products[0].description, '');
  assert.throws(() => editItem(item, { productId, name: 'Torta', description: 'x'.repeat(1001) }), {
    status: 400,
  });
});
