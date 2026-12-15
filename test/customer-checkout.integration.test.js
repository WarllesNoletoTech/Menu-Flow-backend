'use strict';

// Real HTTP routes, JWT/session guards, order transactions and MongoDB indexes.
// Side-effect adapters are local stubs: no WhatsApp, push, print or delivery call.
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const path = require('node:path');
const test = require('node:test');
const { Module, ValidationPipe } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { JwtService } = require('@nestjs/jwt');
const { getModelToken } = require('@nestjs/mongoose');
const { createConnection, Types } = require('mongoose');

const dist = process.env.CHECKOUT_TEST_DIST || path.resolve(__dirname, '../dist');
const load = file => require(path.join(dist, file));
const schemas = load('common/schemas');
const { Role } = load('common/roles');
const { JwtGuard } = load('auth/jwt.guard');
const { OptionalJwtGuard } = load('auth/optional-jwt.guard');
const { RolesGuard } = load('common/roles.guard');
const { AuthController } = load('auth/auth.controller');
const { AuthService } = load('auth/auth.service');
const { CustomersService } = load('customers/customers.service');
const { CustomersController } = load('customers/customers.controller');
const { OrdersService } = load('orders/orders.service');
const { OrdersController, CustomerOrdersController, PublicOrderController } = load('orders/orders.controller');
const { TablesService } = load('tables/tables.service');
const { TableQrController, TablesController } = load('tables/tables.controller');
const uri = process.env.CUSTOMER_CHECKOUT_TEST_MONGODB_URI || process.env.MERCHANT_OPERATIONS_TEST_MONGODB_URI;

test('checkout do cardápio exige conta e confirma sem encaminhamento ao WhatsApp', {
  skip: !uri && 'Run through scripts/phase1/with-local-mongo.cjs',
  timeout: 60000,
}, async t => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\//, 'Only a disposable local MongoDB is permitted');
  const connection = createConnection(uri, {
    dbName: `menuflow_customer_checkout_${randomUUID().replaceAll('-', '')}`,
    serverSelectionTimeoutMS: 5000,
  });
  await connection.asPromise();
  let app;
  t.after(async () => {
    try { await app?.close(); await connection.dropDatabase(); }
    finally { await connection.close(); }
  });
  const names = ['Order', 'Product', 'Category', 'Customer', 'DeliveryZone', 'Restaurant',
    'RestaurantSettings', 'Coupon', 'Payment', 'User', 'RestaurantTable', 'TableSession', 'TableEvent'];
  const models = Object.fromEntries(names.map(name => [name, connection.model(name, schemas[name + 'Schema'])]));
  await Promise.all(Object.values(models).map(model => model.init()));
  const jwt = new JwtService({ secret: 'customer-checkout-isolated-test-only', signOptions: { expiresIn: '1h' } });
  const config = { get: () => undefined, getOrThrow: () => 'https://menu.example.test' };
  const notices = [], published = [], updated = [], printed = [];
  const notifications = {
    notifyNewOrder: async input => { notices.push(input); },
    notifyOrderCancelled: async () => {}, notifyOrderStatus: async () => {},
  };
  const customers = new CustomersService(models.User);
  const orders = new OrdersService(
    models.Order, models.Product, models.Category, models.Customer, models.DeliveryZone,
    models.Restaurant, models.RestaurantSettings, models.Coupon, models.Payment,
    { publishNewOrder: (_rid, order) => { published.push(order); },
      publishOrderUpdated: (restaurantId, customerId, order) => { updated.push({ restaurantId, customerId, order }); } },
    config, notifications, undefined, { getOrderFeeCents: async () => 0 }, undefined, customers,
  );
  const tables = new TablesService(
    models.RestaurantTable, models.TableSession, models.TableEvent, models.Order, models.User,
    models.RestaurantSettings, orders,
    { flushTableOrder: async (_rid, id) => { printed.push(id); return { queued: true }; } },
    notifications, {}, models.Restaurant,
  );
  const auth = new AuthService(models.User, models.Restaurant, jwt, config);
  class TestModule {}
  Module({
    controllers: [AuthController, CustomersController, OrdersController, CustomerOrdersController, PublicOrderController, TableQrController, TablesController],
    providers: [
      { provide: JwtService, useValue: jwt }, { provide: AuthService, useValue: auth },
      { provide: CustomersService, useValue: customers },
      { provide: OrdersService, useValue: orders }, { provide: TablesService, useValue: tables },
      { provide: getModelToken(schemas.User.name), useValue: models.User },
      { provide: getModelToken(schemas.Restaurant.name), useValue: models.Restaurant },
      JwtGuard, OptionalJwtGuard, RolesGuard,
    ],
  })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false, abortOnError: false });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  const request = async (url, token, body, key, method = 'POST') => {
    const response = await fetch(base + url, {
      method, headers: {
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...(key && { 'Idempotency-Key': key }),
      }, ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  const expect = async (status, ...args) => {
    const result = await request(...args);
    assert.equal(result.status, status, JSON.stringify(result.body));
    return result;
  };
  const noHandoff = body => {
    for (const key of ['whatsappUrl', 'whatsappMessage', 'checkoutRequestFingerprint', 'tableRequestFingerprint'])
      assert.equal(Object.hasOwn(body, key), false, `Unexpected ${key} in checkout response`);
  };
  const shop = await models.Restaurant.create({ name: 'Loja isolada', slug: randomUUID(), orderWhatsapp: '5511000000000', city: 'São Paulo', state: 'SP' });
  const openingHours = Array.from({ length: 7 }, (_, dayOfWeek) => ({
    dayOfWeek, isOpen: true,
    periods: [{ openTime: '00:00', closeTime: '12:00' }, { openTime: '12:00', closeTime: '00:00' }],
  }));
  await models.RestaurantSettings.create({ restaurantId: shop._id, pickupEnabled: true, deliveryEnabled: true, openingHours,
    tableServiceEnabled: true, waiterAppEnabled: true, qrOrderingEnabled: true, qrRequireWaiterApproval: true });
  const category = await models.Category.create({ restaurantId: shop._id, name: 'Pratos', productionSector: 'KITCHEN' });
  const product = await models.Product.create({ restaurantId: shop._id, categoryId: category._id, name: 'Prato', price: 30, priceCents: 3000,
    addonGroups: [{ name: 'Extras', min: 0, max: 1, addons: [{ name: 'Queijo', price: 2, priceCents: 200 }] }] });
  await models.Payment.create({ restaurantId: shop._id, name: 'Pix', method: 'PIX' });
  const zone = await models.DeliveryZone.create({ restaurantId: shop._id, name: 'Área atendida', coverageType: 'ALL', fee: 0, feeCents: 0 });
  async function actor(role, fields = {}) {
    const user = await models.User.create({ name: 'Conta de teste', email: randomUUID() + '@example.test', role,
      passwordHash: 'not-used', ...(role === Role.EMPLOYEE || role === Role.RESTAURANT_ADMIN ? { restaurantId: shop._id, permissions: ['TABLES_VIEW', 'TABLES_ORDER'] } : {}), ...fields });
    return { id: user.id, user, token: jwt.sign({ sub: user.id, role, authVersion: 0,
      ...(user.restaurantId ? { restaurantId: String(user.restaurantId) } : {}) }) };
  }
  const admin = await actor(Role.SUPER_ADMIN), merchant = await actor(Role.RESTAURANT_ADMIN), employee = await actor(Role.EMPLOYEE);
  const customerA = await actor(Role.CUSTOMER), customerB = await actor(Role.CUSTOMER);
  const qrToken = randomBytes(18).toString('base64url');
  const table = await models.RestaurantTable.create({ restaurantId: shop._id, number: 1, name: 'Mesa 1', qrToken });
  async function openSession() {
    return models.TableSession.create({ restaurantId: shop._id, primaryTableId: table._id, tableIds: [table._id],
      openedBy: merchant.user._id, waiterId: employee.user._id, status: 'OPEN', serviceFeePercent: 0 });
  }
  const session = await openSession();
  const webPath = `/restaurants/${shop.id}/orders`, qrPath = `/restaurants/${shop.id}/table-qr/${qrToken}/orders`;
  const items = [{ productId: product.id, quantity: 1 }];
  const pricing = { fulfillment: 'PICKUP', paymentMethod: 'PIX', items };
  const webBody = { ...pricing, customerName: 'Pessoa que recebe', phone: '5511999999999' };
  const address = { zipCode: '01001000', street: '  Rua João   Pessoa  ', number: ' 25 ', neighborhood: ' Centro ',
    city: 'São Paulo', state: 'sp', complement: ' apto 10 ', reference: 'Portão azul' };
  const deliveryBody = { ...webBody, fulfillment: 'DELIVERY', deliveryZoneId: zone.id, address };
  const savedAddresses = async (customer) => (await expect(200, '/customer/me', customer.token, undefined, undefined, 'GET')).body.addresses;
  const qrBody = { sessionId: session.id, confirmedSubtotalCents: 3000, items };

  await t.test('consulta de preço e contexto QR continuam públicos; confirmação anônima é 401 sem gravar', async () => {
    assert.equal((await expect(200, webPath + '/quote', undefined, pricing)).body.totalCents, 3000);
    assert.equal((await expect(200, qrPath.replace(/\/orders$/, ''), undefined, undefined, undefined, 'GET')).body.sessionId, session.id);
    await expect(401, webPath, undefined, webBody, randomUUID());
    await expect(401, qrPath, undefined, qrBody, randomUUID());
    assert.equal(await models.Order.countDocuments(), 0);
  });

  await t.test('360 checkout com preço confirmado exige chave antes de gravar', async () => {
    const confirmed = { ...webBody, confirmedPricing: { totalCents: 3000, developmentFeeCents: 0 } };
    const replies = await Promise.all([1,2].map(() => request(webPath, customerA.token, confirmed)));
    assert.deepEqual(replies.map(response => response.status), [400,400]);
    assert.equal(await models.Order.countDocuments(),0);
  });

  await t.test('tokens inválidos, expirados, revogados, contas desativadas e identidade forjada são 401', async () => {
    const revoked = await actor(Role.CUSTOMER, { authVersion: 1 }), disabled = await actor(Role.CUSTOMER, { active: false });
    const invalidTokens = ['invalid.jwt', jwt.sign({ sub: customerA.id, role: Role.CUSTOMER, authVersion: 0 }, { expiresIn: -1 }),
      revoked.token, disabled.token,
      jwt.sign({ sub: merchant.id, role: Role.CUSTOMER, authVersion: 0 }),
      jwt.sign({ sub: new Types.ObjectId().toHexString(), role: Role.CUSTOMER, authVersion: 0 })];
    const count = await models.Order.countDocuments();
    for (const token of invalidTokens) {
      await expect(401, webPath, token, webBody, randomUUID());
      await expect(401, qrPath, token, qrBody, randomUUID());
    }
    assert.equal(await models.Order.countDocuments(), count);
  });

  await t.test('contas de administrador, lojista e funcionário não substituem a conta CUSTOMER', async () => {
    const count = await models.Order.countDocuments();
    for (const member of [admin, merchant, employee]) {
      await expect(403, webPath, member.token, webBody, randomUUID());
      await expect(403, qrPath, member.token, qrBody, randomUUID());
    }
    assert.equal(await models.Order.countDocuments(), count);
  });

  await t.test('cadastro e login reais geram sessão CUSTOMER e o pedido pertence à conta autenticada', async () => {
    const registration = { name: 'Cliente cadastrado', email: randomUUID() + '@example.test', phone: '5511988888888', password: 'local-test-password' };
    const created = (await expect(201, '/auth/customer/register', undefined, registration)).body;
    assert.equal(created.user.role, Role.CUSTOMER);
    const login = (await expect(201, '/auth/login', undefined, { email: registration.email, password: registration.password })).body;
    assert.equal(login.user.id, created.user.id);
    const order = (await expect(201, webPath, login.accessToken, webBody, randomUUID())).body;
    assert.equal(order.customerId, login.user.id);
    assert.equal(order.customerName, webBody.customerName);
    assert.equal(order.phone, webBody.phone);
    assert.match(order.trackingUrl, /^\/acompanhar\/[^?]+\?token=.+$/);
    noHandoff(order);
    const saved = await models.Order.findById(order._id).lean();
    assert.equal(String(saved.customerId), login.user.id);
    assert.equal(saved.checkoutSource, 'WEB');
    assert.equal(String(saved.statusHistory[0].changedBy), login.user.id);
  });

  await t.test('customerId e origem enviados no corpo não podem forjar propriedade nem burlar o checkout', async () => {
    const count = await models.Order.countDocuments();
    await expect(400, webPath, customerA.token, { ...webBody, customerId: customerB.id }, randomUUID());
    await expect(400, webPath, customerA.token, { ...webBody, source: 'AI' }, randomUUID());
    await expect(400, qrPath, customerA.token, { ...qrBody, customerId: customerB.id }, randomUUID());
    assert.equal(await models.Order.countDocuments(), count);
  });

  let webOrder;
  const webKey = randomUUID();
  await t.test('duas confirmações concorrentes com a mesma chave criam um pedido e um aviso à loja', async () => {
    const responses = await Promise.all([expect(201, webPath, customerA.token, webBody, webKey), expect(201, webPath, customerA.token, webBody, webKey)]);
    webOrder = responses[0].body;
    assert.equal(responses[1].body._id, webOrder._id);
    assert.equal(await models.Order.countDocuments({ idempotencyKey: webKey }), 1);
    assert.equal(webOrder.customerId, customerA.id);
    responses.forEach(response => noHandoff(response.body));
    const deadline = Date.now() + 3000;
    while (await models.Order.exists({ _id: webOrder._id, checkoutNoticePending: true })) {
      assert.ok(Date.now() < deadline, 'Order notice did not finish');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(notices.filter(notice => notice.orderNumber === webOrder.orderNumber).length, 1);
    assert.equal(published.filter(order => order.orderNumber === webOrder.orderNumber).length, 1);
  });

  await t.test('outra conta, conteúdo diferente ou retry sem sessão não reutilizam confirmação WEB', async () => {
    assert.ok(webOrder);
    const conflict = (await expect(409, webPath, customerB.token, webBody, webKey)).body;
    assert.equal(conflict.code, 'CHECKOUT_KEY_CONFLICT');
    assert.equal(Object.hasOwn(conflict, 'orderNumber'), false);
    await expect(409, webPath, customerA.token, { ...webBody, items: [{ productId: product.id, quantity: 2 }] }, webKey);
    await expect(401, webPath, undefined, webBody, webKey);
    assert.equal(await models.Order.countDocuments({ idempotencyKey: webKey }), 1);
  });

  await t.test('mesmo telefone não transfere histórico; acompanhamento continua exigindo o token do pedido', async () => {
    assert.ok(webOrder);
    const other = (await expect(201, webPath, customerB.token, webBody, randomUUID())).body;
    const ownA = (await expect(200, '/customer/orders', customerA.token, undefined, undefined, 'GET')).body;
    const ownB = (await expect(200, '/customer/orders', customerB.token, undefined, undefined, 'GET')).body;
    assert.equal(ownA.some(order => order._id === webOrder._id), true);
    assert.equal(ownB.some(order => order._id === webOrder._id), false);
    assert.equal(ownA.some(order => order._id === other._id), false);
    await expect(404, `/customer/orders/${webOrder._id}/cancel`, customerB.token, {}, undefined, 'PATCH');
    await expect(404, `/track/orders/${webOrder.orderNumber}/wrong-token`, undefined, undefined, undefined, 'GET');
    const tracked = (await expect(200, `/track/orders/${webOrder.orderNumber}/${webOrder.publicToken}`, undefined, undefined, undefined, 'GET')).body;
    assert.equal(tracked._id, webOrder._id);
    noHandoff(tracked);
    for(const key of ['customerId','phone','publicToken','idempotencyKey','rappidexDeliveryId'])assert.equal(key in tracked,false,key);
  });

  let deliveryOrder, firstAddress;
  const deliveryKey = randomUUID();
  await t.test('entrega confirmada salva endereço completo na conta com referência; replay não duplica', async () => {
    assert.deepEqual(await savedAddresses(customerA), []);
    deliveryOrder = (await expect(201, webPath, customerA.token, deliveryBody, deliveryKey)).body;
    const addresses = await savedAddresses(customerA);
    assert.equal(addresses.length, 1);
    firstAddress = addresses[0];
    assert.equal(firstAddress.label, 'Endereço de entrega');
    assert.equal(firstAddress.street, 'Rua João Pessoa');
    assert.equal(firstAddress.number, '25');
    assert.equal(firstAddress.neighborhood, 'Centro');
    assert.equal(firstAddress.zipCode, '01001-000');
    assert.equal(firstAddress.complement, 'apto 10');
    assert.equal(firstAddress.city, 'São Paulo');
    assert.equal(firstAddress.state, 'SP');
    assert.equal(firstAddress.reference, 'Portão azul');
    assert.equal(firstAddress.primary, true);
    const retry = (await expect(201, webPath, customerA.token, deliveryBody, deliveryKey)).body;
    assert.equal(retry._id, deliveryOrder._id);
    assert.deepEqual(await savedAddresses(customerA), addresses);
    assert.equal(await models.Order.countDocuments({ idempotencyKey: deliveryKey }), 1);
  });

  await t.test('formatação e acentos não duplicam endereço; novo número ou apartamento preservam os anteriores', async () => {
    assert.ok(firstAddress);
    await expect(200, `/customer/addresses/${firstAddress._id}`, customerA.token, { label: 'Casa', primary: true }, undefined, 'PATCH');
    const equivalent = { ...address, street: 'rua joao pessoa', zipCode: '01001-000', number: '25', neighborhood: 'CENTRO',
      complement: 'APTO 10', city: 'sao paulo', state: 'SP', reference: 'Entrada pela lateral' };
    await expect(201, webPath, customerA.token, { ...deliveryBody, address: equivalent }, randomUUID());
    let addresses = await savedAddresses(customerA);
    assert.equal(addresses.length, 1);
    assert.equal(addresses[0]._id, firstAddress._id);
    assert.equal(addresses[0].label, 'Casa');
    assert.equal(addresses[0].primary, true);
    assert.equal(addresses[0].reference, 'Entrada pela lateral');
    await expect(201, webPath, customerA.token, { ...deliveryBody, address: { ...equivalent, reference: '' } }, randomUUID());
    assert.equal((await savedAddresses(customerA))[0].reference, 'Entrada pela lateral');
    await expect(201, webPath, customerA.token, { ...deliveryBody, address: { ...address, number: '26' } }, randomUUID());
    await expect(201, webPath, customerA.token, { ...deliveryBody, address: { ...address, complement: 'apto 20' } }, randomUUID());
    addresses = await savedAddresses(customerA);
    assert.equal(addresses.length, 3);
    assert.equal(addresses.filter(item => item.primary).length, 1);
    assert.equal(addresses.find(item => item.primary)._id, firstAddress._id);
    assert.equal(addresses[0].label, 'Casa');
  });

  await t.test('mesmo telefone em outra conta salva somente nela; edição ou exclusão não muda snapshot do pedido', async () => {
    const beforeA = await savedAddresses(customerA);
    assert.deepEqual(await savedAddresses(customerB), []);
    await expect(201, webPath, customerB.token, deliveryBody, randomUUID());
    const addressesB = await savedAddresses(customerB);
    assert.equal(addressesB.length, 1);
    assert.notEqual(addressesB[0]._id, firstAddress._id);
    assert.deepEqual(await savedAddresses(customerA), beforeA);
    await expect(404, `/customer/addresses/${firstAddress._id}`, customerB.token, { street: 'Rua forjada' }, undefined, 'PATCH');
    await expect(404, `/customer/addresses/${firstAddress._id}`, customerB.token, undefined, undefined, 'DELETE');
    const original = await models.Order.findById(deliveryOrder._id).lean();
    await expect(200, `/customer/addresses/${firstAddress._id}`, customerA.token, { street: 'Rua nova', reference: 'Nova referência' }, undefined, 'PATCH');
    await expect(200, `/customer/addresses/${firstAddress._id}`, customerA.token, undefined, undefined, 'DELETE');
    assert.deepEqual((await models.Order.findById(deliveryOrder._id).lean()).address, original.address);
    assert.deepEqual(await savedAddresses(customerB), addressesB);
    const remaining = await savedAddresses(customerA);
    assert.equal(remaining.length, 2);
    assert.equal(remaining.filter(item => item.primary).length, 1);
    // A retry remains a read of the receipt; it does not recreate a removed address.
    await expect(201, webPath, customerA.token, deliveryBody, deliveryKey);
    assert.deepEqual(await savedAddresses(customerA), remaining);
  });

  await t.test('quote, pedido rejeitado, retirada e IA não gravam endereço na conta', async () => {
    const before = await savedAddresses(customerA), count = await models.Order.countDocuments();
    const { customerName, phone, ...deliveryPricing } = deliveryBody;
    await expect(200, webPath + '/quote', undefined, deliveryPricing);
    await expect(400, webPath, customerA.token, { ...deliveryBody, customerName: '' }, randomUUID());
    await expect(400, webPath, customerA.token, { ...deliveryBody, address: { ...address, street: '' } }, randomUUID());
    await expect(401, webPath, undefined, deliveryBody, randomUUID());
    assert.equal(await models.Order.countDocuments(), count);
    assert.deepEqual(await savedAddresses(customerA), before);
    await expect(201, webPath, customerA.token, { ...webBody, address }, randomUUID());
    await orders.create(shop.id, deliveryBody, undefined, `wa-ai:address-anonymous:${randomUUID()}`, 'AI');
    await orders.create(shop.id, deliveryBody, customerA.id, `wa-ai:address-authenticated:${randomUUID()}`, 'AI');
    assert.deepEqual(await savedAddresses(customerA), before);
  });

  await t.test('falha ao salvar endereço reverte pedido, cupom e CRM; retry pode confirmar uma única vez', async sub => {
    const customer = await actor(Role.CUSTOMER);
    const coupon = await models.Coupon.create({ restaurantId: shop._id, code: 'ADDRESS5', type: 'FIXED', value: 5 });
    const body = { ...deliveryBody, phone: '5511977777777', couponCode: coupon.code }, key = randomUUID();
    const originalSave = customers.saveCheckoutAddress.bind(customers);
    const failure = sub.mock.method(customers, 'saveCheckoutAddress', async (...args) => {
      await originalSave(...args);
      throw new Error('synthetic failure after address persistence');
    });
    await expect(500, webPath, customer.token, body, key);
    assert.equal(await models.Order.countDocuments({ idempotencyKey: key }), 0);
    assert.equal((await models.Coupon.findById(coupon._id).lean()).usageCount, 0);
    assert.equal(await models.Customer.countDocuments({ restaurantId: shop._id, phone: body.phone }), 0);
    assert.deepEqual(await savedAddresses(customer), []);
    failure.mock.restore();
    const first = (await expect(201, webPath, customer.token, body, key)).body;
    const retry = (await expect(201, webPath, customer.token, body, key)).body;
    assert.equal(retry._id, first._id);
    assert.equal(await models.Order.countDocuments({ idempotencyKey: key }), 1);
    assert.equal((await models.Coupon.findById(coupon._id).lean()).usageCount, 1);
    const crm = await models.Customer.findOne({ restaurantId: shop._id, phone: body.phone }).lean();
    assert.equal(crm.orderCount, 1);
    assert.equal((await savedAddresses(customer)).length, 1);
  });

  await t.test('pedidos concorrentes com endereços iguais ou diferentes mantêm uma cópia e um principal', async () => {
    const customer = await actor(Role.CUSTOMER);
    const place = address => expect(201, webPath, customer.token, { ...deliveryBody, address, phone: '5511966666666' }, randomUUID());
    await Promise.all([place(address), place({ ...address, street: 'rua joao pessoa', zipCode: '01001-000' })]);
    let addresses = await savedAddresses(customer);
    assert.equal(addresses.length, 1);
    assert.equal(addresses[0].primary, true);
    await Promise.all([place({ ...address, number: '27' }), place({ ...address, number: '28' })]);
    addresses = await savedAddresses(customer);
    assert.equal(addresses.length, 3);
    assert.equal(addresses.filter(item => item.primary).length, 1);
    assert.equal(await models.Order.countDocuments({ customerId: customer.user._id }), 4);
  });

  const qrAddressesBefore = await savedAddresses(customerA);
  const qrKey = randomUUID();
  let qrOrder;
  await t.test('QR concorrente vincula cliente sem torná-lo garçom e aguarda aprovação da equipe', async () => {
    const results = await Promise.all([expect(201, qrPath, customerA.token, qrBody, qrKey), expect(201, qrPath, customerA.token, qrBody, qrKey)]);
    qrOrder = results[0].body;
    assert.deepEqual(qrOrder, results[1].body);
    assert.equal(qrOrder.status, 'PENDING_TABLE_APPROVAL');
    noHandoff(qrOrder);
    const saved = await models.Order.findOne({ orderNumber: qrOrder.orderNumber }).lean();
    assert.equal(String(saved.customerId), customerA.id);
    assert.equal(String(saved.waiterId), employee.id);
    assert.equal(String(saved.statusHistory[0].changedBy), customerA.id);
    assert.equal(await models.Order.countDocuments({ tableSessionId: session._id }), 1);
    assert.equal((await models.TableSession.findById(session._id).lean()).balanceCents, 0);
    assert.equal(printed.length, 0);
    assert.deepEqual(await savedAddresses(customerA), qrAddressesBefore);
  });

  await t.test('QR recusa replay entre contas, alteração de itens/adicionais e preço confirmado', async () => {
    assert.ok(qrOrder);
    const group = product.addonGroups[0], addon = group.addons[0];
    const changes = [
      { ...qrBody, items: [{ productId: product.id, quantity: 2 }] },
      { ...qrBody, items: [{ ...items[0], addons: [] }] },
      { ...qrBody, items: [{ ...items[0], observation: 'sem sal' }] },
      { ...qrBody, items: [{ ...items[0], addons: [{ groupId: String(group._id), addonId: String(addon._id) }] }] },
      { ...qrBody, confirmedSubtotalCents: 1 },
    ];
    const conflict = (await expect(409, qrPath, customerB.token, qrBody, qrKey)).body;
    assert.equal(conflict.code, 'CHECKOUT_KEY_CONFLICT');
    assert.equal(Object.hasOwn(conflict, 'orderNumber'), false);
    for (const body of changes) await expect(409, qrPath, customerA.token, body, qrKey);
    assert.equal(await models.Order.countDocuments({ tableSessionId: session._id }), 1);
    assert.deepEqual((await expect(201, qrPath, customerA.token, qrBody, qrKey)).body, qrOrder);
  });

  await t.test('aprovação QR emite atualização para a conta proprietária e não repete impressão', async () => {
    assert.ok(qrOrder);
    const saved = await models.Order.findOne({ orderNumber: qrOrder.orderNumber }).lean();
    const url = `/table-service/sessions/${session.id}/orders/${saved._id}/approve-qr`;
    await expect(200, url, employee.token, {}, undefined, 'PATCH');
    const committed = await models.Order.findById(saved._id).lean();
    assert.equal(committed.status, 'PREPARING');
    const events = updated.filter(event => event.order.orderNumber === qrOrder.orderNumber);
    assert.equal(events.length, 1);
    assert.equal(events[0].customerId, customerA.id);
    assert.equal(events[0].restaurantId, shop.id);
    assert.equal(events[0].order.status, committed.status);
    assert.deepEqual(printed, [String(saved._id)]);
    await expect(409, url, employee.token, {}, undefined, 'PATCH');
    assert.equal(updated.filter(event => event.order.orderNumber === qrOrder.orderNumber).length, 1);
    assert.deepEqual(printed, [String(saved._id)]);
    qrOrder = { ...qrOrder, status: committed.status };
  });

  await t.test('comanda fechada permite consultar a confirmação já registrada; impede outro pedido', async () => {
    await models.TableSession.updateOne({ _id: session._id }, { $set: { status: 'CLOSED', active: false } });
    assert.deepEqual((await expect(201, qrPath, customerA.token, qrBody, qrKey)).body, qrOrder);
    await expect(409, qrPath, customerA.token, qrBody, randomUUID());
    assert.equal(await models.Order.countDocuments({ tableSessionId: session._id }), 1);
  });

  await t.test('garçom mantém lançamento interno e idempotência sem se passar por cliente', async () => {
    await models.RestaurantSettings.updateOne({ restaurantId: shop._id }, { $set: { qrRequireWaiterApproval: false } });
    const next = await openSession(), key = randomUUID(), url = `/table-service/sessions/${next.id}/orders`;
    await expect(403, url, customerA.token, { items }, key);
    const first = (await expect(201, url, employee.token, { items }, key)).body;
    const retry = (await expect(201, url, employee.token, { items }, key)).body;
    assert.equal(first.orders.length, 1);
    assert.equal(retry.orders.length, 1);
    assert.equal(Object.hasOwn(first.orders[0], 'customerId'), false);
    assert.equal(String(first.orders[0].waiterId), employee.id);
    assert.equal(await models.Order.countDocuments({ tableSessionId: next._id }), 1);
  });

  await t.test('360 legacy checkout retries have one result across workers, scoped to a customer and an attempt', async () => {
    const before = await models.Order.countDocuments();
    const send = (customer) => expect(201, webPath, customer.token, webBody).then(r => r.body);
    const [first, second] = await Promise.all([send(customerA), send(customerA)]);
    assert.equal(first._id, second._id);
    assert.equal((await send(customerA))._id, first._id);
    assert.equal(await models.Order.countDocuments(), before + 1);
    assert.notEqual((await send(customerB))._id, first._id);
    await expect(400, webPath, customerA.token, webBody, 'legacy-web:reserved');
    await models.Order.collection.updateOne({ _id: new Types.ObjectId(first._id) }, { $set: { createdAt: new Date(Date.now() - 121000) } });
    const [later, retry] = await Promise.all([send(customerA), send(customerA)]);
    assert.notEqual(later._id, first._id);
    assert.equal(later._id, retry._id);
    assert.equal(await models.Order.countDocuments(), before + 3);
  });

  await t.test('IA interna continua criando pedido sem autenticação do site e sem link de reenvio', async () => {
    const key = `wa-ai:checkout-test:${randomUUID()}`;
    const first = await orders.create(shop.id, webBody, undefined, key, 'AI');
    const retry = await orders.create(shop.id, webBody, undefined, key, 'AI');
    assert.equal(String(first._id), String(retry._id));
    assert.equal(first.checkoutSource, 'AI');
    assert.equal(Object.hasOwn(first, 'customerId'), false);
    assert.equal(await models.Order.countDocuments({ idempotencyKey: key }), 1);
    noHandoff(first);
  });
});
