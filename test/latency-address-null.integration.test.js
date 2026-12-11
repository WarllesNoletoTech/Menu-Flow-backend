const assert = require('node:assert/strict');
const { before, after, describe, test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { createConnection, Types } = require('mongoose');
const common = require('../dist/common/schemas');
const schemas = require('../dist/whatsapp/whatsapp.schemas');
const { nextAddressField } = require('../dist/whatsapp/whatsapp-ai.logic');
const { WhatsappAiService } = require('../dist/whatsapp/whatsapp-ai.service');

test('missing or malformed Mixed address values identify a missing field without inventing a value', () => {
  for (const value of [undefined, null, false, 42, 'legacy address', [], { street: null }, { street: 123 }, { street: '  ' }])
    assert.equal(nextAddressField(value), 'street');
  assert.equal(nextAddressField({ street: 'Rua Teste', number: null }), 'number');
  assert.equal(nextAddressField({ street: 'Rua Teste', number: '123', neighborhood: [] }), 'neighborhood');
  assert.equal(nextAddressField({ street: 'Rua Teste', number: '123', neighborhood: 'Centro' }), undefined);
});

const uri = process.env.WHATSAPP_TEST_MONGODB_URI;
describe('address continuation after real Mongoose Mixed serialization', { skip: !uri || !/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri) }, () => {
  let db, models, previous, previousFetch, modelCalls = 0;
  const env = { OPENAI_API_KEY: 'local-synthetic-key', WHATSAPP_AI_MODEL: 'gpt-6-luna',
    WHATSAPP_AI_ORDER_PILOT: 'true', WHATSAPP_AI_FIRST: 'true', WHATSAPP_AI_UNIFIED: 'true',
    WHATSAPP_AI_DIALOGUE_CONTEXT: 'true', WHATSAPP_AI_AGENT_ENABLED: 'true' };
  before(async () => {
    previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    Object.assign(process.env, env);
    previousFetch = global.fetch;
    global.fetch = async () => { modelCalls++; throw Error('No remote request is allowed for these address replies'); };
    db = await createConnection(uri, { dbName: 'mf_latency_address_' + randomUUID().replaceAll('-', ''), serverSelectionTimeoutMS: 5000 }).asPromise();
    models = Object.fromEntries(['Product', 'Category', 'Payment', 'DeliveryZone', 'Order'].map(name => [name, db.model(name, common[name + 'Schema'])]));
    for (const name of ['WhatsappConversation', 'WhatsappMessage']) models[name] = db.model(name, schemas[name + 'Schema']);
    await Promise.all(Object.values(models).map(model => model.init()));
  });
  after(async () => {
    global.fetch = previousFetch;
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    if (db) { try { await db.dropDatabase(); } finally { await db.close(); } }
  });

  async function fixture(stage = 'memoryAddress', addressPartial) {
    const rid = new Types.ObjectId();
    const category = await models.Category.create({ restaurantId: rid, name: 'Pizzas' });
    const pizza = await models.Product.create({ restaurantId: rid, categoryId: category._id,
      name: 'Pizza GG', price: 80, addonGroups: [{ name: 'Sabores', min: 1, max: 2, required: true, pricingMode: 'MAX',
        addons: [{ name: 'Calabresa', price: 0 }, { name: 'Frango ao Creme', price: 5 }] }] });
    const drink = await models.Product.create({ restaurantId: rid, categoryId: category._id, name: 'Coca-Cola 1 Litro', price: 10 });
    await models.DeliveryZone.create({ restaurantId: rid, name: 'Aripuana', fee: 9, feeCents: 900, active: true });
    const group = pizza.addonGroups[0];
    const items = [{ productId: String(pizza._id), quantity: 1,
      addons: group.addons.map(addon => ({ groupId: String(group._id), addonId: String(addon._id) })) },
    { productId: String(drink._id), quantity: 1, addons: [] }];
    const sessionStartedAt = new Date();
    const chat = await models.WhatsappConversation.create({ restaurantId: rid, phoneNumberId: randomUUID(),
      customerPhone: '5594999999999', customerName: 'Pessoa Teste', sessionStartedAt,
      aiDraft: { items, stage, fulfillment: 'DELIVERY', memoryOrderId: String(new Types.ObjectId()),
        memoryAddressAsked: true, suggestionDone: true, addressPartial, updatedAt: Date.now() } });
    let checkouts = 0;
    const settings = { findById: () => ({ select() { return this; }, lean: async () => ({ aiEnabled: true, aiFeatures: { memory: true } }) }) };
    const ai = new WhatsappAiService(settings, models.Product, models.Category, models.Payment, models.DeliveryZone,
      models.Order, models.WhatsappConversation, models.WhatsappMessage, {}, {
        quote: async () => { throw Error('A missing address must not be quoted'); },
        create: async () => { checkouts++; throw Error('An address reply must not submit an order'); },
      });
    const context = { _id: chat._id, restaurantId: rid, customerPhone: chat.customerPhone,
      customerName: chat.customerName, sessionStartedAt };
    const store = { name: 'Loja Teste', city: 'Redenção', state: 'PA', open: true, establishmentType: 'RESTAURANT' };
    const bot = { name: store.name, menuUrl: 'https://example.test/loja', openingHours: [], open: true,
      deliveryEnabled: true, pickupEnabled: true };
    return { ai, context, items, get checkouts() { return checkouts; },
      read: async () => (await models.WhatsappConversation.findById(chat._id).select('+aiDraft').lean()).aiDraft,
      respond: text => ai.respond(context, { key: 'in:' + randomUUID(), text }, store, bot),
    };
  }

  test('outro persists null, then social, cart and partial address replies continue without TypeError', async () => {
    const f = await fixture();
    assert.match((await f.respond('outro')).text, /Qual é a rua/);
    assert.equal((await f.read()).addressPartial, null, 'Reproduce the actual BSON representation that escaped mock tests');
    assert.match((await f.respond('oi')).text, /Podemos continuar.*Qual é a rua/);
    const cart = await f.respond('meu carrinho');
    assert.match(cart.text, /Pizza GG/);
    assert.match(cart.text, /Calabresa.*Frango ao Creme/);
    assert.match(cart.text, /Coca-Cola 1 Litro/);
    const shortCart = await f.respond('carrinho');
    assert.match(shortCart.text, /Pizza GG/);
    assert.match(shortCart.text, /Calabresa.*Frango ao Creme/);
    assert.match(shortCart.text, /Coca-Cola 1 Litro/);
    assert.equal((await f.read()).addressPartial, null, 'A cart command is not a street address');
    assert.match((await f.respond('quanto fica tudo?')).text, /Qual é a rua/);
    assert.match((await f.respond('graciliano ramos aripuana')).text, /número da casa/);
    const partial = await f.read();
    assert.equal(partial.addressPartial.street, 'graciliano ramos');
    assert.equal(partial.addressPartial.neighborhood, 'Aripuana');
    assert.deepEqual(partial.items, f.items);
    const recovery = await f.ai.recoverInterruptedOrder(f.context, 'recovery-partial');
    assert.match(recovery.text, /número da casa/);
    assert.match((await f.respond('123')).text, /localização/);
    assert.equal((await f.read()).address.number, '123');
    assert.equal(f.checkouts, 0);
    assert.equal(modelCalls, 0);
  });

  test('an existing null snapshot can recover and accept a complete address without a migration', async () => {
    const f = await fixture('address', null);
    const recovery = await f.ai.recoverInterruptedOrder(f.context, 'recovery-null');
    assert.match(recovery.text, /Qual é a rua/);
    assert.deepEqual((await f.read()).items, f.items);
    assert.match((await f.respond('Rua Graciliano Ramos, 123, Aripuana')).text, /localização/);
    const draft = await f.read();
    assert.equal(draft.address.street, 'Rua Graciliano Ramos');
    assert.equal(draft.address.number, '123');
    assert.equal(draft.address.neighborhood, 'Aripuana');
    assert.deepEqual(draft.items, f.items);
    assert.equal(f.checkouts, 0);
    assert.equal(modelCalls, 0);
  });
});
