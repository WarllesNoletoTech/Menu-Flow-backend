const assert = require('node:assert/strict');
const { test } = require('node:test');
const { collectAddress } = require('../dist/whatsapp/whatsapp-address');
const { WhatsappAiService } = require('../dist/whatsapp/whatsapp-ai.service');
const { applyAddonPricing } = require('../dist/orders/addon-pricing');

test('an unprefixed street followed by a registered neighborhood keeps both supplied fields', () => {
  const result = collectAddress('graciliano ramos aripuana', {}, 'Redenção', 'PA', ['Aripuanã']);
  assert.deepEqual(result.partial, { street: 'graciliano ramos', neighborhood: 'Aripuanã' });
  assert.equal(result.address, undefined);
  const completed = collectAddress('123', result.partial, 'Redenção', 'PA', ['Aripuanã']);
  assert.equal(completed.address.street, 'graciliano ramos');
  assert.equal(completed.address.number, '123');
  assert.equal(completed.address.neighborhood, 'Aripuanã');
});

test('the longest registered suffix is matched without inventing a neighborhood', () => {
  const result = collectAddress('Graciliano Ramos Jardim Aripuana', {}, 'Redenção', 'PA', ['Aripuana', 'Jardim Aripuana']);
  assert.deepEqual(result.partial, { street: 'Graciliano Ramos', neighborhood: 'Jardim Aripuana' });
  const unregistered = collectAddress('graciliano ramos aripuana', {}, 'Redenção', 'PA', ['Centro']);
  assert.deepEqual(unregistered.partial, { street: 'graciliano ramos aripuana' });
});

test('short or ambiguous street names are not split only because they mention a neighborhood', () => {
  for (const text of ['Aripuana', 'Graciliano Aripuana', 'Rua Aripuana', 'Rua Jardim Aripuana']) {
    const result = collectAddress(text, {}, 'Redenção', 'PA', ['Aripuana', 'Jardim Aripuana']);
    assert.deepEqual(result.partial, { street: text }, text);
  }
  const reference = collectAddress('casa azul aripuana', {}, 'Redenção', 'PA', ['Aripuana']);
  assert.deepEqual(reference.partial, { complement: 'casa azul aripuana' });
});

test('a later address field does not replace a known street or conflicting neighborhood', () => {
  const knownStreet = collectAddress('graciliano ramos aripuana', { street: 'Rua já informada' }, 'Redenção', 'PA', ['Aripuana']);
  assert.equal(knownStreet.partial.street, 'Rua já informada');
  assert.notEqual(knownStreet.partial.neighborhood, 'Aripuana');
  const conflicting = collectAddress('graciliano ramos aripuana', { neighborhood: 'Centro' }, 'Redenção', 'PA', ['Aripuana']);
  assert.deepEqual(conflicting.partial, { neighborhood: 'Centro', street: 'graciliano ramos aripuana' });
});

function fixture() {
  const oid = character => character.repeat(24);
  const rid = oid('a'), cid = oid('b'), categoryId = oid('c'), beverageCategoryId = oid('d');
  const pizzaId = oid('1'), drinkId = oid('2'), groupId = oid('3'), calabresaId = oid('4'), chickenId = oid('5');
  const initialItems = [
    { productId: pizzaId, quantity: 1, addons: [{ groupId, addonId: calabresaId }, { groupId, addonId: chickenId }], observation: '' },
    { productId: drinkId, quantity: 1, addons: [], observation: '' },
  ];
  const products = [
    { _id: pizzaId, categoryId, name: 'Pizza GG', price: 80, addonGroups: [
      { _id: groupId, name: 'Sabores', required: true, min: 1, max: 2, pricingMode: 'MAX',
        addons: [{ _id: calabresaId, name: 'Calabresa', price: 0 }, { _id: chickenId, name: 'Frango ao Creme', price: 5 }] },
    ] },
    { _id: drinkId, categoryId: beverageCategoryId, name: 'Coca-Cola 1 Litro', price: 10, addonGroups: [] },
  ];
  const state = { aiDraft: { items: structuredClone(initialItems), stage: 'memoryAddress', fulfillment: 'DELIVERY',
    memoryOrderId: oid('9'), memoryAddressAsked: true, suggestionDone: true, updatedAt: Date.now() } };
  const chain = value => ({ select() { return this; }, sort() { return this; }, limit() { return this; },
    lean: async () => structuredClone(value) });
  const write = (target, key, value, remove = false) => {
    const parts = key.split('.');
    const leaf = parts.pop();
    for (const part of parts) target = target[part] ||= {};
    if (remove) delete target[leaf]; else target[leaf] = structuredClone(value);
  };
  const created = [];
  let modelCalls = 0;
  let seq = 0;
  const service = new WhatsappAiService(
    { findById: () => chain({ aiEnabled: true, aiModelMode: 'CONFIGURED',
      aiFeatures: { memory: true, sales: true }, aiBudget: { daily: 100, monthly: 100, conversation: 20 } }) },
    { find: query => {
      assert.equal(query.restaurantId, rid);
      let selected = products;
      if (query._id?.$in) selected = selected.filter(row => query._id.$in.includes(row._id));
      if (query._id?.$nin) selected = selected.filter(row => !query._id.$nin.includes(row._id));
      return chain(selected);
    } },
    { find: () => chain([{ _id: categoryId, name: 'Pizzas' }, { _id: beverageCategoryId, name: 'Bebidas' }]) },
    { find: () => chain([{ method: 'PIX' }, { method: 'CASH' }]), exists: async () => true },
    { find: query => {
      assert.equal(query.restaurantId, rid);
      assert.equal(query.active, true);
      return chain([{ name: 'Aripuana', coverageType: 'NEIGHBORHOOD' }]);
    } },
    { findOne: () => chain(null), find: () => chain([]) },
    { findOne: () => chain(state), updateOne: async (filter, update) => {
      assert.equal(filter.restaurantId, rid);
      for (const [key, value] of Object.entries(update.$set || {})) write(state, key, value);
      for (const key of Object.keys(update.$unset || {})) write(state, key, undefined, true);
      return { matchedCount: 1, modifiedCount: 1 };
    } },
    { updateOne: async () => ({ matchedCount: 1, modifiedCount: 1 }) },
    { countDocuments: async () => 0, create: async () => {}, updateOne: async () => ({}) },
    { quote: async (restaurantId, input) => {
      assert.equal(restaurantId, rid);
      const subtotalCents = input.items.reduce((total, item) => {
        const product = products.find(row => row._id === item.productId);
        const addons = (item.addons || []).map(selection => {
          const group = product.addonGroups.find(row => row._id === selection.groupId);
          const addon = group.addons.find(row => row._id === selection.addonId);
          return { groupId: group._id, price: addon.price, priceCents: Math.round(addon.price * 100) };
        });
        const priced = applyAddonPricing(product.addonGroups, addons);
        return total + item.quantity * (product.price * 100 + priced.reduce((sum, addon) => sum + addon.priceCents, 0));
      }, 0);
      const deliveryFeeCents = input.fulfillment === 'DELIVERY' ? 900 : 0;
      return { subtotalCents, deliveryFeeCents, customerServiceFeeCents: 0, developmentFeeCents: 99,
        discountCents: 0, totalCents: subtotalCents + deliveryFeeCents + 99 };
    }, create: async (_, input) => {
      created.push(structuredClone(input));
      return { orderNumber: 'PHASE1-TEST', totalCents: input.confirmedPricing.totalCents, status: 'PENDING' };
    } },
  );
  const sessionStartedAt = new Date();
  const store = { name: 'Loja de teste', city: 'Redenção', state: 'PA', open: true, establishmentType: 'RESTAURANT' };
  return { initialItems, created, get draft() { return state.aiDraft; }, get modelCalls() { return modelCalls; },
    fetch: async () => { modelCalls++; throw new Error('An address field must not require a model request'); },
    respond: text => service.respond({ _id: cid, restaurantId: rid, customerName: 'Cliente Teste',
      customerPhone: '5594999999999', sessionStartedAt }, { key: `phase1-address:${++seq}`, text }, store,
    { name: store.name, menuUrl: 'https://example.test/loja', openingHours: [], open: true,
      deliveryEnabled: true, pickupEnabled: true }),
  };
}

test('new address, house number and payment continue with the cart intact and no paid calls before confirmation', async () => {
  const env = { OPENAI_API_KEY: 'phase1-test-key', WHATSAPP_AI_MODEL: 'gpt-6-luna',
    WHATSAPP_AI_ORDER_PILOT: 'true', WHATSAPP_AI_FIRST: 'true', WHATSAPP_AI_AGENT_ENABLED: 'true',
    WHATSAPP_AI_CONTEXTUAL_TURNS: 'true', WHATSAPP_AI_OPERATIONAL_AGENT: 'true',
    WHATSAPP_AI_FULL_AGENT: 'true', WHATSAPP_AI_UNIFIED: 'true', WHATSAPP_AI_DIALOGUE_CONTEXT: 'true' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const previousFetch = global.fetch;
  const f = fixture();
  Object.assign(process.env, env);
  global.fetch = f.fetch;
  try {
    assert.match((await f.respond('outro')).text, /Qual é a rua/);
    const street = await f.respond('graciliano ramos aripuana');
    assert.match(street.text, /número da casa/);
    assert.equal(street.source, 'RULE');
    assert.deepEqual(f.draft.addressPartial, { street: 'graciliano ramos', neighborhood: 'Aripuana' });
    assert.deepEqual(f.draft.items, f.initialItems);
    const number = await f.respond('123');
    assert.match(number.text, /localização/);
    assert.doesNotMatch(number.text, /Qual é o bairro/);
    assert.match((await f.respond('sem localização')).text, /pagar/);
    const review = await f.respond('pix');
    assert.match(review.text, /Confere seu pedido/);
    assert.match(review.text, /graciliano ramos, 123, Aripuana/);
    assert.match(review.text, /Calabresa.*Frango ao Creme/);
    assert.match(review.text, /Coca-Cola 1 Litro/);
    assert.deepEqual(f.draft.items, f.initialItems);
    assert.equal(f.modelCalls, 0);
    assert.equal(f.created.length, 0);
    const confirmed = await f.respond('sim');
    assert.match(confirmed.text, /Pedido #PHASE1-TEST enviado/);
    assert.equal(f.created.length, 1);
    assert.equal(f.created[0].address.street, 'graciliano ramos');
    assert.equal(f.created[0].address.number, '123');
    assert.equal(f.created[0].address.neighborhood, 'Aripuana');
    assert.deepEqual(f.created[0].items, f.initialItems);
    assert.equal(f.modelCalls, 0);
  } finally {
    global.fetch = previousFetch;
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
  }
});
