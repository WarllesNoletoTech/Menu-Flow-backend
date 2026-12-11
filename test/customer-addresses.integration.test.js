'use strict';

// Real customer HTTP routes, session guards and transactions against a disposable
// Mongo replica set. No account, address or provider outside this process is used.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const test = require('node:test');
const { Module, ValidationPipe } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { JwtService } = require('@nestjs/jwt');
const { getModelToken } = require('@nestjs/mongoose');
const { createConnection } = require('mongoose');

const dist = process.env.CUSTOMER_ADDRESS_TEST_DIST || path.resolve(__dirname, '../dist');
const load = file => require(path.join(dist, file));
const { User, UserSchema, Restaurant, RestaurantSchema } = load('common/schemas');
const { Role } = load('common/roles');
const { JwtGuard } = load('auth/jwt.guard');
const { RolesGuard } = load('common/roles.guard');
const { CustomersController } = load('customers/customers.controller');
const { CustomersService } = load('customers/customers.service');
const uri = process.env.CUSTOMER_ADDRESSES_TEST_MONGODB_URI || process.env.MERCHANT_OPERATIONS_TEST_MONGODB_URI;

const home = {
  label: 'Casa', street: 'Rua Graciliano Ramos', number: '10', neighborhood: 'Aripuanã',
  city: 'Marabá', state: 'PA', zipCode: '68500-000', complement: 'Apto 2', reference: 'Portão verde',
};

test('endereços da conta conservam propriedade, identidade e consistência em concorrência', {
  skip: !uri && 'Run through scripts/phase1/with-local-mongo.cjs', timeout: 60000,
}, async t => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\//, 'Only a disposable local MongoDB is permitted');
  const connection = createConnection(uri, {
    dbName: `menuflow_customer_addresses_${randomUUID().replaceAll('-', '')}`, serverSelectionTimeoutMS: 5000,
  });
  await connection.asPromise();
  let app;
  t.after(async () => {
    try { await app?.close(); await connection.dropDatabase(); }
    finally { await connection.close(); }
  });
  const users = connection.model(User.name, UserSchema);
  const restaurants = connection.model(Restaurant.name, RestaurantSchema);
  await Promise.all([users.init(), restaurants.init()]);
  const jwt = new JwtService({ secret: 'customer-address-isolated-test-only', signOptions: { expiresIn: '1h' } });
  const customers = new CustomersService(users);
  class TestModule {}
  Module({
    controllers: [CustomersController],
    providers: [
      { provide: JwtService, useValue: jwt }, { provide: CustomersService, useValue: customers },
      { provide: getModelToken(User.name), useValue: users },
      { provide: getModelToken(Restaurant.name), useValue: restaurants },
      JwtGuard, RolesGuard,
    ],
  })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false, abortOnError: false });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  const shop = await restaurants.create({ name: 'Loja sintética', slug: randomUUID() });
  async function actor(role = Role.CUSTOMER) {
    const user = await users.create({
      name: 'Cliente sintético', email: randomUUID() + '@example.test', phone: '5511999999999',
      passwordHash: 'not-used', role, active: true,
      ...(role === Role.RESTAURANT_ADMIN ? { restaurantId: shop._id } : {}),
    });
    return { id: user.id, token: jwt.sign({ sub: user.id, role, authVersion: 0,
      ...(user.restaurantId ? { restaurantId: String(user.restaurantId) } : {}) }) };
  }
  async function request(expected, method, route, owner, body) {
    const response = await fetch(base + route, { method, headers: {
      ...(owner && { Authorization: `Bearer ${owner.token}` }),
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
    }, ...(body !== undefined && { body: JSON.stringify(body) }) });
    const result = await response.json();
    assert.equal(response.status, expected, `${method} ${route}: ${JSON.stringify(result)}`);
    return result;
  }
  const profile = owner => request(200, 'GET', '/customer/me', owner);
  const add = (owner, value = home) => request(201, 'POST', '/customer/addresses', owner, value);
  const patch = (owner, id, value, expected = 200) => request(expected, 'PATCH', `/customer/addresses/${id}`, owner, value);
  const remove = (owner, id, expected = 200) => request(expected, 'DELETE', `/customer/addresses/${id}`, owner);
  const saveAtCheckout = (owner, value) => connection.transaction(session => customers.saveCheckoutAddress(owner.id, value, session));
  const onePrimary = addresses => assert.equal(addresses.filter(address => address.primary).length, addresses.length ? 1 : 0);

  await t.test('rotas de endereço exigem CUSTOMER; telefone igual não entrega dados de outra conta', async () => {
    const first = await actor(), second = await actor(), staff = await actor(Role.RESTAURANT_ADMIN);
    const [saved] = await add(first);
    for (const [method, route, body] of [
      ['GET', '/customer/me'], ['POST', '/customer/addresses', home],
      ['PATCH', `/customer/addresses/${saved._id}`, { label: 'Mudança' }], ['DELETE', `/customer/addresses/${saved._id}`],
    ]) {
      await request(401, method, route, undefined, body);
      await request(403, method, route, staff, body);
    }
    assert.deepEqual((await profile(second)).addresses, []);
    await patch(second, saved._id, { label: 'Outra conta' }, 404);
    await remove(second, saved._id, 404);
    const original = (await profile(first)).addresses;
    assert.equal(original.length, 1);
    assert.equal(original[0].label, 'Casa');
    assert.equal(original[0].reference, 'Portão verde');
  });

  await t.test('PATCH parcial atualiza campos permitidos e rejeita campos extras, nulos e tipos inválidos sem alterar o endereço', async () => {
    const owner = await actor(), [saved] = await add(owner);
    await patch(owner, saved._id, { reference: 'Entrada lateral', label: 'Casa principal' });
    const before = (await profile(owner)).addresses;
    assert.equal(before[0].street, home.street);
    assert.equal(before[0].reference, 'Entrada lateral');
    for (const body of [
      { _id: '000000000000000000000001' }, { customerId: owner.id }, { userId: owner.id },
      { role: Role.SUPER_ADMIN }, { mapUrl: 'https://example.test/private' }, { $set: { primary: true } },
      { street: null }, { reference: null }, { primary: 'true' }, { label: '' }, { state: 'PARA' },
    ]) await patch(owner, saved._id, body, 400);
    assert.deepEqual((await profile(owner)).addresses, before);
    assert.equal((await users.findById(owner.id).lean()).role, Role.CUSTOMER);
  });

  await t.test('oito cadastros simultâneos do mesmo endereço normalizado mantêm um registro e um principal', async () => {
    const owner = await actor();
    const variants = Array.from({ length: 8 }, (_, index) => index % 2 ? {
      ...home, street: '  rua  graciliano ramos ', neighborhood: ' aripuana ', city: 'maraba', state: 'pa',
      zipCode: '68500000', complement: ' apto 2 ', primary: true,
    } : { ...home, primary: true });
    const responses = await Promise.all(variants.map(value => add(owner, value)));
    const saved = (await profile(owner)).addresses;
    assert.equal(saved.length, 1);
    onePrimary(saved);
    assert.ok(responses.every(addresses => addresses.length === 1 && addresses[0]._id === saved[0]._id));
  });

  await t.test('endereços distintos concorrentes não se perdem e deixam somente um principal', async () => {
    const owner = await actor();
    await Promise.all(Array.from({ length: 8 }, (_, index) => add(owner, { ...home, number: String(index + 1), primary: true })));
    const saved = (await profile(owner)).addresses;
    assert.equal(saved.length, 8);
    assert.deepEqual(saved.map(address => address.number).sort(), ['1', '2', '3', '4', '5', '6', '7', '8']);
    onePrimary(saved);
  });

  await t.test('editar o segundo endereço e remover o primeiro em paralelo aplica ambas as operações', async () => {
    const owner = await actor();
    const [first] = await add(owner);
    const second = (await add(owner, { ...home, label: 'Trabalho', number: '20' })).find(address => address.number === '20');
    await Promise.all([patch(owner, second._id, { label: 'Trabalho editado', reference: 'Recepção' }), remove(owner, first._id)]);
    const saved = (await profile(owner)).addresses;
    assert.equal(saved.length, 1);
    assert.equal(saved[0]._id, second._id);
    assert.equal(saved[0].label, 'Trabalho editado');
    assert.equal(saved[0].reference, 'Recepção');
    onePrimary(saved);
  });

  await t.test('autosave do checkout concorre com POST, PATCH e DELETE sem duplicar ou perder alterações', async () => {
    const owner = await actor();
    const [first] = await add(owner);
    const second = (await add(owner, { ...home, label: 'Trabalho', number: '20' })).find(address => address.number === '20');
    const next = { ...home, label: 'Nova casa', number: '30', reference: 'Interfone 30' };
    await Promise.all([
      saveAtCheckout(owner, { ...next, reference: '' }), add(owner, next),
      patch(owner, second._id, { reference: 'Recepção atualizada' }), remove(owner, first._id),
    ]);
    const saved = (await profile(owner)).addresses;
    assert.equal(saved.length, 2);
    assert.equal(saved.filter(address => address.number === '30').length, 1);
    assert.equal(saved.find(address => address.number === '30').label, 'Nova casa');
    assert.equal(saved.find(address => address.number === '30').reference, 'Interfone 30');
    assert.equal(saved.find(address => address._id === second._id).reference, 'Recepção atualizada');
    assert.equal(saved.some(address => address._id === first._id), false);
    onePrimary(saved);
  });

  await t.test('autosaves simultâneos preservam rótulo, id e principal já escolhidos pelo cliente', async () => {
    const owner = await actor(), [saved] = await add(owner, { ...home, label: 'Minha casa', primary: true });
    await Promise.all(Array.from({ length: 8 }, () => saveAtCheckout(owner, { ...home, reference: 'Portão atualizado' })));
    const addresses = (await profile(owner)).addresses;
    assert.equal(addresses.length, 1);
    assert.equal(addresses[0]._id, saved._id);
    assert.equal(addresses[0].label, 'Minha casa');
    assert.equal(addresses[0].reference, 'Portão atualizado');
    onePrimary(addresses);
  });

  await t.test('número, complemento, cidade e UF distinguem endereços; editar para duplicar outro é conflito', async () => {
    const owner = await actor();
    const variants = [home, { ...home, number: '11' }, { ...home, complement: 'Apto 3' },
      { ...home, city: 'Redenção' }, { ...home, state: 'AM' }];
    for (const value of variants) await add(owner, value);
    const before = (await profile(owner)).addresses;
    assert.equal(before.length, 5);
    onePrimary(before);
    const differentNumber = before.find(address => address.number === '11');
    await patch(owner, differentNumber._id, { number: '10' }, 409);
    assert.deepEqual((await profile(owner)).addresses, before);
  });

  await t.test('remover o principal promove outro sem modificar referências dos endereços restantes', async () => {
    const owner = await actor(), [first] = await add(owner);
    const second = (await add(owner, { ...home, number: '20', reference: 'Entrada da loja' })).find(address => address.number === '20');
    const remaining = await remove(owner, first._id);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]._id, second._id);
    assert.equal(remaining[0].reference, 'Entrada da loja');
    onePrimary(remaining);
    assert.deepEqual(await remove(owner, second._id), []);
  });
});
