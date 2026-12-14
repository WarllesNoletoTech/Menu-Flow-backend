const assert = require('node:assert/strict');
const { before, after, describe, test } = require('node:test');
const { randomBytes, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { createConnection } = require('mongoose');
const bcrypt = require('bcrypt');
const schemas = require('../dist/common/schemas');

const testUri = process.env.MERCHANT_OPERATIONS_TEST_MONGODB_URI;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

function databaseUri(uri, database) {
  const match = /^(mongodb:\/\/[^/?]+)(?:\/[^?]*)?(\?.*)?$/.exec(uri);
  if (!match) throw new Error('The HTTP bootstrap test requires a standard mongodb:// test URI.');
  return `${match[1]}/${database}${match[2] || ''}`;
}

describe('phase 1 production API bootstrap and HTTP boundaries', { skip: !testUri, concurrency: false }, () => {
  const allowedOrigin = 'https://phase1-menu.example.test';
  const disallowedOrigin = 'https://untrusted.example.test';
  const initialPassword = `Phase1-${randomBytes(16).toString('hex')}`;
  const jwtSecret = randomBytes(48).toString('base64url');
  let connection;
  let models;
  let workdir;
  let api;
  let apiExited;
  let apiSpawnError;
  let apiLog = '';
  let baseUrl;
  let fixtures;

  async function request(route, { token, body, method = 'GET', headers = {} } = {}) {
    const response = await fetch(baseUrl + route, {
      method,
      headers: { ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10000),
    });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { response, data };
  }

  async function login(email, password = initialPassword) {
    const result = await request('/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(result.response.status, 201, JSON.stringify(result.data));
    assert.equal(typeof result.data.accessToken, 'string');
    return result.data;
  }

  before(async () => {
    const database = `menuflow_phase1_http_${randomUUID().replaceAll('-', '')}`;
    const uri = databaseUri(testUri, database);
    connection = createConnection(uri, { serverSelectionTimeoutMS: 5000 });
    await connection.asPromise();
    const names = ['User', 'Restaurant', 'Order'];
    models = Object.fromEntries(names.map(name => [name, connection.model(name, schemas[name + 'Schema'])]));
    await Promise.all(Object.values(models).map(model => model.init()));
    const passwordHash = await bcrypt.hash(initialPassword, 4);
    const stores = await models.Restaurant.create([
      { name: 'Loja HTTP A', slug: randomUUID() }, { name: 'Loja HTTP B', slug: randomUUID() },
    ]);
    const [admin, customer, employeeA, employeeB, owner, courier] = await models.User.create([
      { name: 'Admin HTTP', email: `${randomUUID()}@example.test`, role: 'SUPER_ADMIN', passwordHash },
      { name: 'Cliente HTTP', email: `${randomUUID()}@example.test`, role: 'CUSTOMER', passwordHash },
      { name: 'Funcionário A', email: `${randomUUID()}@example.test`, role: 'EMPLOYEE', restaurantId: stores[0]._id, passwordHash },
      { name: 'Funcionário B', employeePosition: 'WAITER', email: `${randomUUID()}@example.test`, role: 'EMPLOYEE', restaurantId: stores[1]._id, passwordHash },
      { name: 'Lojista HTTP', email: `${randomUUID()}@example.test`, role: 'RESTAURANT_ADMIN', restaurantId: stores[0]._id, passwordHash },
      { name: 'Motoboy HTTP', email: `${randomUUID()}@example.test`, role: 'EMPLOYEE', employeePosition: 'COURIER', restaurantId: stores[0]._id, passwordHash },
    ]);
    const row = (restaurantId, status, createdAt) => ({ restaurantId, status, createdAt,
      orderNumber: randomUUID(), customerName: 'Pedido de teste', phone: '5594999999999',
      fulfillment: 'PICKUP', paymentMethod: 'PIX', items: [],
      subtotal: 10, subtotalCents: 1000, total: 10, totalCents: 1000 });
    const active = await models.Order.create(row(stores[0]._id, 'PREPARING', new Date('2000-01-01T00:00:00Z')));
    await models.Order.insertMany(Array.from({ length: 230 }, (_, i) =>
      row(stores[0]._id, 'COMPLETED', new Date(Date.UTC(2020, 0, 1) + i * 1000))));
    const foreign = await models.Order.create([
      row(stores[1]._id, 'PREPARING', new Date()), row(stores[1]._id, 'COMPLETED', new Date()),
    ]);

    workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'menuflow-phase1-http-'));
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    // A clean working directory prevents ConfigModule from reading the project's .env.
    // The whitelist intentionally carries no Meta, OpenAI, Rappidex or notification credentials.
    api = spawn(process.execPath, [path.resolve(__dirname, '../dist/main.js')], {
      cwd: workdir,
      env: {
        PATH: process.env.PATH || '',
        NODE_ENV: 'production',
        PORT: String(port),
        MONGODB_URI: uri,
        JWT_SECRET: jwtSecret,
        JWT_EXPIRES_IN: '10m',
        CUSTOMER_JWT_EXPIRES_IN: '10m',
        FRONTEND_URL: allowedOrigin,
        BILLING_AUTOMATION_ENABLED: 'false',
        ADMIN_SEED_ENABLED: 'false',
        TZ: 'UTC',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const capture = chunk => { apiLog = (apiLog + String(chunk)).slice(-32768); };
    api.stdout.on('data', capture);
    api.stderr.on('data', capture);
    api.once('error', error => { apiSpawnError = error; });
    apiExited = new Promise(resolve => api.once('exit', (code, signal) => resolve({ code, signal })));
    const deadline = Date.now() + 45000;
    for (;;) {
      if (apiSpawnError) throw apiSpawnError;
      if (api.exitCode !== null || api.signalCode !== null) throw new Error(`API exited during bootstrap:\n${apiLog}`);
      try {
        const response = await fetch(baseUrl + '/api-json', { signal: AbortSignal.timeout(1000) });
        if (response.status === 200) break;
      } catch {}
      if (Date.now() > deadline) throw new Error(`API did not become ready:\n${apiLog}`);
      await pause(100);
    }
    fixtures = { stores, admin, customer, employeeA, employeeB, owner, courier, active, foreign,
      adminLogin: await login(admin.email), customerLogin: await login(customer.email),
      employeeALogin: await login(employeeA.email), employeeBLogin: await login(employeeB.email),
      ownerLogin: await login(owner.email), courierLogin: await login(courier.email) };
  }, { timeout: 60000 });

  after(async () => {
    try {
      if (api && api.exitCode === null && api.signalCode === null && !apiSpawnError) {
        api.kill('SIGTERM');
        const timeout = setTimeout(() => api.kill('SIGKILL'), 10000);
        try { await apiExited; } finally { clearTimeout(timeout); }
      }
    } finally {
      try {
        if (connection?.readyState === 1) await connection.dropDatabase();
      } finally {
        await connection?.close();
        if (workdir) await fs.rm(workdir, { recursive: true, force: true });
      }
    }
  });

  test('the real production entrypoint serves its API schema and enforces authentication', async () => {
    const { response, data } = await request('/api-json');
    assert.equal(response.status, 200);
    assert.equal(data.info.title, 'Menu Flow API');
    assert.ok(data.paths['/auth/login']);
    assert.ok(data.paths['/employee/orders']);
    assert.equal((await request('/auth/me')).response.status, 401);
    const profile = await request('/auth/me', { token: fixtures.adminLogin.accessToken });
    assert.equal(profile.response.status, 200);
    assert.equal(profile.data.id, String(fixtures.admin._id));
    assert.equal(profile.data.role, 'SUPER_ADMIN');
    assert.equal(Object.hasOwn(profile.data, 'passwordHash'), false);
    assert.equal(Object.hasOwn(profile.data, 'authVersion'), false);
  });

  test('all five profiles authenticate through the actual production HTTP entrypoint and the isolated MongoDB', async () => {
    const health=await request('/health');
    assert.equal(health.response.status,200,JSON.stringify(health.data));
    for (const [key,role,position] of [
      ['admin','SUPER_ADMIN'],['owner','RESTAURANT_ADMIN'],['employeeA','EMPLOYEE'],
      ['courier','EMPLOYEE','COURIER'],['customer','CUSTOMER'],
    ]) {
      const login=fixtures[key+'Login'];
      const result=await request('/auth/me',{token:login.accessToken});
      assert.equal(result.response.status,200,JSON.stringify(result.data));
      assert.equal(result.data.role,role);
      assert.equal(result.data.id,String(fixtures[key]._id));
      if(position)assert.equal(result.data.employeePosition,position);
    }
    assert.equal((await request('/employee/orders',{token:fixtures.courierLogin.accessToken})).response.status,403);
  });

  test('waiter, kitchen and cashier authenticate without restaurant admin privileges', async () => {
    for(const employeePosition of ['WAITER','KITCHEN','CASHIER']){
      const account=employeePosition==='WAITER'?fixtures.employeeB:await models.User.create({
        name:employeePosition, employeePosition, role:'EMPLOYEE', restaurantId:fixtures.stores[0]._id,
        email:randomUUID()+'@example.test',passwordHash:await bcrypt.hash(initialPassword,4),
      });
      const token=(employeePosition==='WAITER'?fixtures.employeeBLogin:await login(account.email)).accessToken;
      const me=await request('/auth/me',{token});
      assert.equal(me.response.status,200);
      assert.equal(me.data.employeePosition,employeePosition);
      assert.equal((await request('/restaurants/me/ifood-orders',{token})).response.status,403);
      assert.equal((await request('/admin/ifood-logistics/operational',{token})).response.status,403);
    }
  });

  test('an expired signed session cannot access the operational API',async()=>{
    const jwt=new (require('@nestjs/jwt').JwtService)({secret:jwtSecret});
    const claims=jwt.verify(fixtures.adminLogin.accessToken);
    const token=jwt.sign({...claims,exp:Math.floor(Date.now()/1000)-60});
    assert.equal((await request('/auth/me',{token})).response.status,401);
    assert.equal((await request('/admin/ifood-logistics/operational',{token})).response.status,401);
  });

  test('a password reset through HTTP invalidates the old JWT and accepts a new login', async () => {
    const oldToken = fixtures.customerLogin.accessToken;
    const customerId = String(fixtures.customer._id);
    assert.equal((await request('/auth/me', { token: oldToken })).response.status, 200);
    const password = `Changed-${randomBytes(16).toString('hex')}`;
    const reset = await request(`/users/${customerId}/password`, {
      method: 'PATCH', token: fixtures.adminLogin.accessToken, body: { password },
    });
    assert.equal(reset.response.status, 200, JSON.stringify(reset.data));
    assert.equal((await request('/auth/me', { token: oldToken })).response.status, 401);
    // The public checkout uses the optional guard and must reject a revoked supplied token too.
    const optional = await request(`/restaurants/${fixtures.stores[0]._id}/orders`, {
      method: 'POST', token: oldToken, body: {},
    });
    assert.equal(optional.response.status, 401);
    const previousPassword = await request('/auth/login', { method: 'POST',
      body: { email: fixtures.customer.email, password: initialPassword } });
    assert.equal(previousPassword.response.status, 401);
    const fresh = await login(fixtures.customer.email, password);
    const me = await request('/auth/me', { token: fresh.accessToken });
    assert.equal(me.response.status, 200);
    assert.equal(me.data.id, customerId);
    const stored = await models.User.findById(customerId).select('+authVersion').lean();
    assert.equal(stored.authVersion, 1);
  });

  test('CORS grants the configured origin and omits access permission for other origins', async () => {
    const allowed = await request('/api-json', { headers: { Origin: allowedOrigin } });
    assert.equal(allowed.response.headers.get('access-control-allow-origin'), allowedOrigin);
    assert.equal(allowed.response.headers.get('access-control-allow-credentials'), 'true');
    const denied = await request('/api-json', { headers: { Origin: disallowedOrigin } });
    assert.equal(denied.response.headers.get('access-control-allow-origin'), null);
    const preflight = await request('/auth/login', { method: 'OPTIONS', headers: {
      Origin: allowedOrigin, 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type,authorization',
    } });
    assert.equal(preflight.response.status, 204);
    assert.equal(preflight.response.headers.get('access-control-allow-origin'), allowedOrigin);
  });

  test('employee HTTP listing keeps the old active order and paginates more than 200 historical orders', async () => {
    const token = fixtures.employeeALogin.accessToken;
    const current = await request('/employee/orders', { token });
    assert.equal(current.response.status, 200, JSON.stringify(current.data));
    assert.equal(current.data.length, 201);
    assert.ok(current.data.some(order => order._id === String(fixtures.active._id)));
    assert.ok(current.data.every(order => order.restaurantId === String(fixtures.stores[0]._id)));
    const page = await request('/employee/orders?group=completed&page=10&limit=25', { token });
    assert.equal(page.response.status, 200, JSON.stringify(page.data));
    assert.equal(page.data.total, 230);
    assert.equal(page.data.items.length, 5);
    assert.equal(page.data.hasMore, false);
    assert.equal(page.data.counts.completed, 230);
    assert.equal(page.data.counts.inProgress, 1);
    assert.ok(page.data.items.every(order => order.restaurantId === String(fixtures.stores[0]._id)));
  });

  test('employees cannot read another restaurant through the general orders endpoint', async () => {
    const token = fixtures.employeeBLogin.accessToken;
    const own = await request('/employee/orders', { token });
    assert.equal(own.response.status, 200);
    assert.equal(own.data.length, 2);
    assert.ok(own.data.every(order => order.restaurantId === String(fixtures.stores[1]._id)));
    const foreign = await request(`/restaurants/${fixtures.stores[0]._id}/orders`, { token });
    assert.equal(foreign.response.status, 403);
  });

  test('administrative bootstrap is disabled in production', async () => {
    const result = await request('/auth/bootstrap', { method: 'POST', body: {
      name: 'Unexpected admin', email: `${randomUUID()}@example.test`, password: initialPassword,
    } });
    assert.equal(result.response.status, 403);
    assert.equal(await models.User.countDocuments({ role: 'SUPER_ADMIN' }), 1);
  });
});
