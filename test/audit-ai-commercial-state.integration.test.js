const assert = require('node:assert/strict');
const { before, after, describe, test } = require('node:test');
const { randomUUID, randomBytes } = require('node:crypto');
const { createConnection } = require('mongoose');
const common = require('../dist/common/schemas');
const whatsapp = require('../dist/whatsapp/whatsapp.schemas');
const { WhatsappAiService } = require('../dist/whatsapp/whatsapp-ai.service');
const { OrdersService } = require('../dist/orders/orders.service');
const { checkoutProjection } = require('../dist/whatsapp/whatsapp-operational-checkout');

test('checkout projection requires an explicit boolean for the cash-change answer', () => {
  for (const needsChange of [undefined, null, 0, 1, '', 'false', [], {}])
    assert.equal(checkoutProjection({ needsChange }).trocoDefinido, false);
  for (const needsChange of [false, true])
    assert.equal(checkoutProjection({ needsChange }).trocoDefinido, true);
});

const uri = process.env.WHATSAPP_TEST_MONGODB_URI;
describe('commercial cash decisions survive real Mixed persistence and checkout', {
  skip: !uri || !/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri),
}, () => {
  let db, models, oldFetch, previous;
  const env = { OPENAI_API_KEY: 'synthetic-only', WHATSAPP_AI_MODEL: 'gpt-6-luna',
    WHATSAPP_AI_FIRST: 'true', WHATSAPP_AI_ORDER_PILOT: 'true', WHATSAPP_AI_UNIFIED: 'true',
    WHATSAPP_AI_DIALOGUE_CONTEXT: 'true', WHATSAPP_AI_ADAPTIVE: 'true', WHATSAPP_AI_OPERATIONAL_CORE: 'true' };
  let modelCalls = 0;
  before(async () => {
    previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    Object.assign(process.env, env);
    oldFetch = global.fetch;
    global.fetch = async () => { modelCalls++; throw Error('Cash choices must not call a remote model'); };
    db = await createConnection(uri, { dbName: 'mf_audit_cash_' + randomUUID().replaceAll('-', ''),
      serverSelectionTimeoutMS: 5000 }).asPromise();
    models = Object.fromEntries(['Restaurant', 'RestaurantSettings', 'Category', 'Product', 'Payment',
      'DeliveryZone', 'Coupon', 'Order', 'Customer'].map(name => [name, db.model(name, common[name + 'Schema'])]));
    for (const name of ['WhatsappConversation', 'WhatsappMessage']) models[name] = db.model(name, whatsapp[name + 'Schema']);
    await Promise.all(Object.values(models).map(model => model.init()));
  });
  after(async () => {
    global.fetch = oldFetch;
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    if (db) { try { await db.dropDatabase(); } finally { await db.close(); } }
  });

  async function fixture({ name = 'Loja Teste', categoryName = 'Pizzas', productName = 'Pizza GG', price = 80,
    groupName = 'Sabores', addons = [{ name: 'Calabresa', price: 0 }, { name: 'Frango ao Creme', price: 5 }], pricingMode = 'MAX' } = {}) {
    const store = await models.Restaurant.create({ name, slug: randomUUID(), open: true,
      city: 'Redenção', state: 'PA', establishmentType: 'RESTAURANT' });
    const rid = store._id;
    const openingHours = Array.from({ length: 7 }, (_, dayOfWeek) => ({ dayOfWeek, isOpen: true,
      periods: [{ openTime: '00:00', closeTime: '12:00' }, { openTime: '12:00', closeTime: '00:00' }] }));
    await models.RestaurantSettings.create({ restaurantId: rid, pickupEnabled: true, deliveryEnabled: true, openingHours });
    const category = await models.Category.create({ restaurantId: rid, name: categoryName, active: true });
    const product = await models.Product.create({ restaurantId: rid, categoryId: category._id,
      name: productName, price, addonGroups: [{ name: groupName, min: 1, max: 2, required: true, pricingMode, addons }] });
    const group = product.addonGroups[0];
    const items = [{ productId: String(product._id), quantity: 1, observation: '',
      addons: group.addons.map(addon => ({ groupId: String(group._id), addonId: String(addon._id) })) }];
    await models.Payment.create([{ restaurantId: rid, method: 'PIX', name: 'Pix' },
      { restaurantId: rid, method: 'CASH', name: 'Dinheiro' }]);
    const sessionStartedAt = new Date();
    const conversation = await models.WhatsappConversation.create({ restaurantId: rid,
      phoneNumberId: randomUUID(), customerPhone: '5594999999999', customerName: 'Pessoa Teste', sessionStartedAt,
      aiDraft: { items, stage: 'fulfillment', checkoutChoices: ['entrega', 'retirada'],
        suggestionDone: true, updatedAt: Date.now() } });
    const checkout = new OrdersService(models.Order, models.Product, models.Category, models.Customer,
      models.DeliveryZone, models.Restaurant, models.RestaurantSettings, models.Coupon, models.Payment,
      { publishNewOrder() {} }, { getOrThrow: () => 'https://example.test' }, { notifyNewOrder: async () => {} },
      undefined, { getOrderFeeCents: async () => 0 });
    // This test covers the real quote, transaction and idempotency path; outbound notices are separate.
    checkout.queueCheckoutNotice = () => {};
    let creates = 0;
    const create = checkout.create.bind(checkout);
    checkout.create = (...args) => { creates++; return create(...args); };
    const settings = { findById: () => ({ select() { return this; }, lean: async () => ({ aiEnabled: true }) }) };
    const ai = new WhatsappAiService(settings, models.Product, models.Category, models.Payment,
      models.DeliveryZone, models.Order, models.WhatsappConversation, models.WhatsappMessage, {}, checkout);
    const context = { _id: conversation._id, restaurantId: rid, customerPhone: conversation.customerPhone,
      customerName: conversation.customerName, sessionStartedAt };
    const bot = { name: store.name, menuUrl: 'https://example.test/loja', openingHours, open: true,
      deliveryEnabled: true, pickupEnabled: true };
    return { ai, checkout, context, items, rid,
      get creates() { return creates; },
      read: async () => (await models.WhatsappConversation.findById(conversation._id).select('+aiDraft').lean()).aiDraft,
      write: draft => models.WhatsappConversation.updateOne({ _id: conversation._id }, { $set: { aiDraft: draft } }),
      orders: () => models.Order.find({ restaurantId: rid }).lean(),
      respond: text => ai.respond(context, { key: 'in:' + randomUUID(), text }, store.toObject(), bot),
    };
  }

  test('unanswered null survives resumo; simple yes asks amount locally and only a valid amount permits confirmation', async () => {
    const f = await fixture();
    await f.respond('retirada');
    assert.match((await f.respond('dinheiro')).text, /precisar de troco/);
    assert.equal((await f.read()).needsChange, null, 'Exercise the actual BSON round trip');
    assert.match((await f.respond('resumo')).text, /precisar de troco/);
    assert.equal((await f.read()).stage, 'change');
    assert.ok(!(await f.read()).quote);
    assert.equal(f.creates, 0);
    assert.deepEqual(await f.orders(), []);
    assert.match((await f.respond('s')).text, /Para quanto precisa de troco/);
    assert.equal((await f.read()).needsChange, true);
    assert.ok(!(await f.read()).quote);
    assert.match((await f.respond('troco para 200')).text, /Posso enviar o pedido/);
    assert.equal(f.creates, 0);
    assert.match((await f.respond('sim')).text, /Pedido #/);
    const [order] = await f.orders();
    assert.equal(f.creates, 1);
    assert.equal(order.needsChange, true);
    assert.equal(order.changeForCents, 20000);
    assert.equal(order.expectedChangeCents, 20000 - order.totalCents);
    assert.equal(order.items.length, 1);
    assert.equal(order.items[0].addons.length, 2);
    assert.equal(await f.read(), undefined);
    assert.equal(modelCalls, 0);
  });

  test('insufficient cash cannot turn into no change through resumo; explicit sem troco remains valid', async () => {
    const f = await fixture();
    await f.respond('retirada');
    await f.respond('dinheiro');
    assert.match((await f.respond('troco para 20')).text, /Para quanto precisa de troco/);
    assert.equal((await f.read()).needsChange, null);
    assert.match((await f.respond('resumo')).text, /precisar de troco/);
    assert.ok(!(await f.read()).quote);
    assert.equal(f.creates, 0);
    assert.match((await f.respond('sem troco')).text, /Posso enviar o pedido/);
    assert.equal((await f.read()).needsChange, false);
    await f.respond('sim');
    const [order] = await f.orders();
    assert.equal(f.creates, 1);
    assert.equal(order.needsChange, false);
    assert.equal(order.changeForCents, undefined);
    assert.equal(order.expectedChangeCents, undefined);
    assert.equal(modelCalls, 0);
  });

  test('an old quote whose cash choice was never answered is reopened before any order claim', async () => {
    const f = await fixture();
    await f.respond('retirada');
    await f.respond('dinheiro');
    const d = await f.read();
    assert.equal(d.needsChange, null);
    d.stage = 'confirm';
    const products = await f.ai.cartProducts(f.context, d);
    const pricing = await f.checkout.quote(String(f.rid), f.ai.checkoutInput(f.context, d), 'AI');
    d.quote = { code: randomBytes(4).toString('hex').toUpperCase(), expires: Date.now() + 600000,
      pricing: { developmentFeeCents: pricing.developmentFeeCents, totalCents: pricing.totalCents },
      fingerprint: f.ai.quoteFingerprint(f.context, d, products, pricing), promptKey: 'legacy-question' };
    await f.write(d);
    assert.match((await f.respond('sim')).text, /precisar de troco/);
    const after = await f.read();
    assert.equal(after.stage, 'change');
    assert.ok(!after.quote);
    assert.ok(!after.pendingKey);
    assert.deepEqual(after.items, f.items);
    assert.equal(f.creates, 0);
    assert.deepEqual(await f.orders(), []);
    assert.equal(modelCalls, 0);
  });

  test('the same WhatsApp customer can confirm homonymous items concurrently at a pizzeria and an açaiteria', async () => {
    const [pizza, acai] = await Promise.all([
      fixture({ name: 'Pizzaria de teste', productName: 'Combo da Casa' }),
      fixture({ name: 'Açaiteria de teste', categoryName: 'Açaí', productName: 'Combo da Casa', price: 25,
        groupName: 'Complementos', pricingMode: 'SUM', addons: [{ name: 'Banana', price: 2 }, { name: 'Granola', price: 3 }] }),
    ]);
    assert.equal(pizza.context.customerPhone, acai.context.customerPhone);
    await Promise.all([pizza.respond('retirada'), acai.respond('retirada')]);
    const [pizzaQuote, acaiQuote] = await Promise.all([pizza.respond('pix'), acai.respond('pix')]);
    for (const quote of [pizzaQuote, acaiQuote]) assert.match(quote.text, /Posso enviar o pedido/);
    assert.deepEqual(await Promise.all([pizza.orders(), acai.orders()]), [[], []]);
    const replies = await Promise.all([pizza.respond('sim'), acai.respond('sim')]);
    for (const reply of replies) assert.match(reply.text, /Pedido #/);
    const [pizzaOrders, acaiOrders] = await Promise.all([pizza.orders(), acai.orders()]);
    assert.equal(pizzaOrders.length, 1);
    assert.equal(acaiOrders.length, 1);
    assert.equal(pizzaOrders[0].totalCents, 8500);
    assert.equal(acaiOrders[0].totalCents, 3000);
    assert.deepEqual(pizzaOrders[0].items[0].addons.map(addon => addon.name), ['Calabresa', 'Frango ao Creme']);
    assert.deepEqual(acaiOrders[0].items[0].addons.map(addon => addon.name), ['Banana', 'Granola']);
    assert.equal(modelCalls, 0);
  });
});
