const test = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const { OrdersService } = require('../dist/orders/orders.service');

const query = value => ({ select() { return this; }, lean: async () => value });

function setup(initialFeeCents = 125) {
  const restaurantId = new Types.ObjectId();
  const zoneId = new Types.ObjectId();
  const categoryId = new Types.ObjectId();
  const productId = new Types.ObjectId();
  const groupId = new Types.ObjectId();
  const firstAddonId = new Types.ObjectId();
  const secondAddonId = new Types.ObjectId();
  const couponId = new Types.ObjectId();
  const product = {
    _id: productId,
    categoryId,
    name: 'Sanduíche',
    price: 25,
    promotionalPriceCents: 2000,
    addonGroups: [{
      _id: groupId, name: 'Queijos', min: 0, max: 2, pricingMode: 'MAX',
      addons: [
        { _id: firstAddonId, name: 'Prato', priceCents: 200 },
        { _id: secondAddonId, name: 'Gorgonzola', priceCents: 300 },
      ],
    }],
  };
  const restaurant = {
    _id: restaurantId, name: 'Loja', blocked: false, open: true, city: 'Belém', state: 'PA',
  };
  const openingHours = Array.from({ length: 7 }, (_, dayOfWeek) => ({
    dayOfWeek, isOpen: true,
    periods: [{ openTime: '00:00', closeTime: '12:00' }, { openTime: '12:00', closeTime: '00:00' }],
  }));
  const orders = [];
  const feeSources = [];
  const events = [];
  const transactionSession = {};
  let feeCents = initialFeeCents;
  let sequence = 0;

  const service = new OrdersService(
    {
      db: {
        db: { collection: () => ({ findOneAndUpdate: async () => ({ sequence: ++sequence }) }) },
        transaction: callback => callback(transactionSession),
      },
      findOne: filter => query(orders.find(order => order.idempotencyKey === filter.idempotencyKey && (
        filter.customerId === null ? order.customerId == null : filter.customerId.$in.includes(order.customerId?.toString())
      ))),
      findOneAndUpdate: (filter, update) => {
        const order = orders.find(row => row._id.equals(filter._id) && row.checkoutNoticePending && !row.checkoutNoticeNextAttemptAt);
        if (order) Object.assign(order, update.$set);
        return query(order);
      },
      updateOne: async (filter, update) => {
        const order = orders.find(row => row._id.equals(filter._id));
        if (!order) return;
        Object.assign(order, update.$set);
        for (const field of Object.keys(update.$unset ?? {})) delete order[field];
      },
      create: async (input, options) => {
        const inTransaction = Array.isArray(input);
        if (inTransaction) assert.equal(options.session, transactionSession);
        const values = inTransaction ? input[0] : input;
        if (values.idempotencyKey && orders.some(order => order.idempotencyKey === values.idempotencyKey)) {
          throw Object.assign(new Error('Duplicate confirmation key'), { code: 11000, keyPattern: { idempotencyKey: 1 } });
        }
        const order = { ...values, _id: new Types.ObjectId() };
        orders.push(order);
        const document = { ...order, toJSON: () => order, toObject: () => order };
        return inTransaction ? [document] : document;
      },
    },
    { find: () => query([product]) },
    { countDocuments: async () => 1, find: () => query([{ _id: categoryId, productionSector: 'KITCHEN' }]) },
    { findOneAndUpdate: async (_filter, _update, options) => {
      assert.equal(options.session, transactionSession);
      events.push('customer');
    } },
    { findOne: () => query({ _id: zoneId, coverageType: 'SPECIFIC', name: 'Centro', feeCents: 650 }) },
    { findById: () => query(restaurant) },
    { findOne: () => query({ deliveryEnabled: true, pickupEnabled: true, openingHours }) },
    {
      findOne: () => query({ _id: couponId, type: 'PERCENTAGE', value: 10 }),
      updateOne: async (_filter, _update, options) => {
        assert.equal(options.session, transactionSession);
        events.push('coupon');
        return { modifiedCount: 1 };
      },
    },
    { exists: async () => true },
    { publishNewOrder: () => { events.push('publish'); } },
    { getOrThrow: () => 'https://menu.example' },
    { notifyNewOrder: async () => { events.push('notify'); } },
    undefined,
    { getOrderFeeCents: async (id, source) => {
      assert.ok(id.equals(restaurantId));
      feeSources.push(source);
      return feeCents;
    } },
  );

  return {
    service,
    restaurantId: restaurantId.toString(),
    zoneId: zoneId.toString(),
    orders,
    feeSources,
    events,
    setFeeCents: value => { feeCents = value; },
    items: [{ productId: productId.toString(), quantity: 2, addons: [
      { groupId: groupId.toString(), addonId: firstAddonId.toString() },
      { groupId: groupId.toString(), addonId: secondAddonId.toString() },
    ] }],
  };
}

function orderInput(pricingInput) {
  return { customerName: 'Cliente', phone: '5511999999999', paymentMethod: 'PIX', ...pricingInput };
}

function confirm(quote) {
  return { developmentFeeCents: quote.developmentFeeCents, totalCents: quote.totalCents };
}

test('quote and create share add-on, coupon, delivery and development fee pricing', async () => {
  const fixture = setup();
  const input = {
    fulfillment: 'DELIVERY', items: fixture.items, couponCode: 'DEZ', deliveryZoneId: fixture.zoneId,
    address: { neighborhood: 'Centro', zipCode: '66000-000', street: 'Rua A', number: '10' },
  };
  const quote = await fixture.service.quote(fixture.restaurantId, input);
  assert.deepEqual(quote, {
    subtotalCents: 4600, deliveryFeeCents: 650, discountCents: 460, customerServiceFeeCents: 0,
    developmentFeeCents: 125, totalCents: 4915,
  });
  assert.deepEqual(fixture.orders, []);
  assert.deepEqual(fixture.events, []);

  const order = await fixture.service.create(fixture.restaurantId, orderInput({
    ...input, paymentMethod: 'CASH', needsChange: true, changeForCents: 5000, confirmedPricing: confirm(quote),
  }));
  assert.equal(order.developmentFeeCents, 125);
  assert.equal(order.customerServiceFeeCents, 0);
  assert.equal(order.expectedChangeCents, 85);
  assert.equal(order.totalCents, 4915);
  assert.deepEqual(order.items[0].addons.map(addon => addon.priceCents), [0, 300]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(fixture.events, ['coupon', 'customer', 'publish', 'notify']);
  assert.deepEqual(fixture.feeSources, ['WEB', 'WEB']);
});

test('a fee change requires confirmation before any side effect, including when the fee goes to zero', async () => {
  const fixture = setup(100);
  const input = orderInput({ fulfillment: 'PICKUP', items: fixture.items });
  const first = await fixture.service.quote(fixture.restaurantId, input);
  await assert.rejects(fixture.service.create(fixture.restaurantId, input), error => {
    assert.equal(error.getStatus(), 409);
    assert.equal(error.getResponse().code, 'CHECKOUT_QUOTE_CHANGED');
    assert.deepEqual(error.getResponse().quote, first);
    return true;
  });
  fixture.setFeeCents(0);
  await assert.rejects(fixture.service.create(fixture.restaurantId, { ...input, confirmedPricing: confirm(first) }), error => {
    assert.equal(error.getStatus(), 409);
    assert.equal(error.getResponse().code, 'CHECKOUT_QUOTE_CHANGED');
    assert.equal(error.getResponse().quote.developmentFeeCents, 0);
    return true;
  });
  assert.deepEqual(fixture.orders, []);
  assert.deepEqual(fixture.events, []);
  const order = await fixture.service.create(fixture.restaurantId, input);
  assert.equal(order.developmentFeeCents, 0);
  assert.equal(order.totalCents, first.totalCents - 100);
});

test('an idempotent retry returns the order snapshot even if the current fee changed', async () => {
  const fixture = setup(120);
  const input = orderInput({ fulfillment: 'PICKUP', items: fixture.items });
  const quote = await fixture.service.quote(fixture.restaurantId, input);
  const submitted = { ...input, confirmedPricing: confirm(quote) };
  const created = await fixture.service.create(fixture.restaurantId, submitted, undefined, 'checkout-1');
  fixture.setFeeCents(400);
  const repeated = await fixture.service.create(fixture.restaurantId, submitted, undefined, 'checkout-1');
  assert.equal(repeated.orderNumber, created.orderNumber);
  assert.equal(repeated.developmentFeeCents, 120);
  assert.equal(repeated.totalCents, quote.totalCents);
  assert.equal(fixture.orders.length, 1);
  assert.deepEqual(fixture.feeSources, ['WEB', 'WEB']);
  assert.deepEqual(fixture.events, ['customer', 'publish', 'notify']);
});

test('a confirmation key cannot return an order belonging to a different customer', async () => {
  const fixture = setup(0);
  const input = orderInput({ fulfillment: 'PICKUP', items: fixture.items });
  const customerId = new Types.ObjectId().toString();
  const order = await fixture.service.create(fixture.restaurantId, input, customerId, 'private-checkout');
  for (const differentCustomer of [undefined, new Types.ObjectId().toString()]) {
    await assert.rejects(fixture.service.create(fixture.restaurantId, input, differentCustomer, 'private-checkout'), { status: 409 });
  }
  const retry = await fixture.service.create(fixture.restaurantId, input, customerId, 'private-checkout');
  assert.equal(retry.orderNumber, order.orderNumber);
  assert.equal(fixture.orders.length, 1);
  assert.deepEqual(fixture.events, ['customer', 'publish', 'notify']);
});

test('a selected delivery zone is sufficient to quote, while submission still validates the complete address', async () => {
  const fixture = setup();
  const input = { fulfillment: 'DELIVERY', items: fixture.items, deliveryZoneId: fixture.zoneId };
  const quote = await fixture.service.quote(fixture.restaurantId, input);
  assert.equal(quote.deliveryFeeCents, 650);
  await assert.rejects(fixture.service.quote(fixture.restaurantId, {
    ...input, address: { neighborhood: 'Outro bairro' },
  }), { status: 400 });
  await assert.rejects(fixture.service.create(fixture.restaurantId, orderInput({
    ...input, confirmedPricing: confirm(quote),
  })), { status: 400 });
  assert.equal(fixture.orders.length, 0);
});

test('a quote or order whose total would exceed the safe cent range is refused', async () => {
  const fixture = setup(Number.MAX_SAFE_INTEGER);
  const input = orderInput({ fulfillment: 'PICKUP', items: fixture.items });
  await assert.rejects(fixture.service.quote(fixture.restaurantId, input), { status: 400 });
  await assert.rejects(fixture.service.create(fixture.restaurantId, input), { status: 400 });
  assert.equal(fixture.orders.length, 0);
});

test('a table order keeps its base pricing and never reads the development fee', async () => {
  const fixture = setup();
  const order = await fixture.service.createTableOrder(fixture.restaurantId, {
    tableId: new Types.ObjectId().toString(), tableSessionId: new Types.ObjectId().toString(),
    tableName: 'Mesa 4', items: fixture.items,
  }, new Types.ObjectId().toString());
  assert.equal(order.developmentFeeCents, 0);
  assert.equal(order.totalCents, 4600);
  assert.deepEqual(fixture.feeSources, []);
});
test('idempotência não divulga pedido de outro telefone ou origem', async () => {
 const fixture=setup(0),input=orderInput({fulfillment:'PICKUP',items:fixture.items});
 await fixture.service.create(fixture.restaurantId,input,undefined,'retry-isolation','AI');
 await assert.rejects(fixture.service.create(fixture.restaurantId,input,undefined,'retry-isolation','WEB'),{status:409});
 await assert.rejects(fixture.service.create(fixture.restaurantId,{...input,phone:'5511988888888'},undefined,'retry-isolation','AI'),{status:409});
 assert.equal(fixture.orders.length,1);
});
