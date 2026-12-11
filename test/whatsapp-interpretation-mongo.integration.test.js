// Real Mongoose schemas, catalogue reads, quota reservations and persisted drafts.
// Only OpenAI HTTP replies and the checkout quote/create boundary are simulated.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { createConnection, Types } = require('mongoose');
const { CategorySchema, ProductSchema, PaymentSchema, DeliveryZoneSchema, OrderSchema } = require('../dist/common/schemas');
const { RestaurantDevelopmentSettingsSchema } = require('../dist/restaurants/restaurant-development-settings.schema');
const { WhatsappConversationSchema, WhatsappMessageSchema } = require('../dist/whatsapp/whatsapp.schemas');
const { WhatsappAiUsageSchema, WhatsappProviderPauseSchema } = require('../dist/whatsapp/whatsapp-ai.schema');
const { WhatsappAiService } = require('../dist/whatsapp/whatsapp-ai.service');
const uri = process.env.WHATSAPP_AUDIT_TEST_MONGODB_URI;
const final = (intent = 'CLARIFY', productIds = [], items = []) => ({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ intent, productIds, items, question: '', social: '' }) }] }], usage: { input_tokens: 100, output_tokens: 20 } });
const tool = (name, args) => ({ status: 'completed', output: [{ type: 'function_call', name, arguments: JSON.stringify(args), call_id: 'audit_call' }], usage: { input_tokens: 100, output_tokens: 20 } });

test('interrogative language cannot mutate persisted commerce state or history consent', {
  skip: !uri && 'Requires a disposable WHATSAPP_AUDIT_TEST_MONGODB_URI; no simulated pass.', timeout: 60000,
}, async t => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d{1,5}\//, 'Use only the ephemeral local MongoDB wrapper for this destructive test fixture.');
  const connection = await createConnection(uri, { dbName: 'menuflow_language_' + randomUUID().replaceAll('-', ''), serverSelectionTimeoutMS: 5000 }).asPromise();
  const model = (name, schema) => connection.model(name, schema);
  const Settings = model('RestaurantDevelopmentSettings', RestaurantDevelopmentSettingsSchema);
  const Products = model('Product', ProductSchema), Categories = model('Category', CategorySchema), Payments = model('Payment', PaymentSchema), Zones = model('DeliveryZone', DeliveryZoneSchema), Orders = model('Order', OrderSchema);
  const Conversations = model('WhatsappConversation', WhatsappConversationSchema), Messages = model('WhatsappMessage', WhatsappMessageSchema), Usage = model('WhatsappAiUsage', WhatsappAiUsageSchema), Pauses = model('WhatsappProviderPause', WhatsappProviderPauseSchema);
  const env = { OPENAI_API_KEY: 'synthetic-offline-audit-key', WHATSAPP_AI_MODEL: 'gpt-6-luna', WHATSAPP_AI_FIRST: 'true', WHATSAPP_AI_ORDER_PILOT: 'true', WHATSAPP_AI_AGENT_ENABLED: 'true', WHATSAPP_AI_OPERATIONAL_AGENT: 'true', WHATSAPP_AI_FULL_AGENT: 'true' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const originalFetch = global.fetch;
  const evidence = [];
  let responses = [], modelCalls = 0, creates = 0;
  Object.assign(process.env, env);
  global.fetch = async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(options.headers.Authorization, 'Bearer synthetic-offline-audit-key');
    modelCalls++;
    return Response.json(responses.shift() || final());
  };
  try {
    await Promise.all(Object.values(connection.models).map(value => value.init()));
    const rid = new Types.ObjectId(), category = new Types.ObjectId(), pizzaCategory = new Types.ObjectId();
    const drinkId = new Types.ObjectId(), waterId = new Types.ObjectId(), pizzaId = new Types.ObjectId(), flavorId = new Types.ObjectId(), calabresaId = new Types.ObjectId(), borderId = new Types.ObjectId(), cheeseId = new Types.ObjectId();
    await Settings.create({ _id: rid, aiEnabled: true, aiFeatures: { memory: true, sales: false }, aiBudget: { daily: 1000, monthly: 1000, conversation: 100 }, aiModelMode: 'CONFIGURED' });
    await Categories.create([{ _id: category, restaurantId: rid, name: 'Bebidas' }, { _id: pizzaCategory, restaurantId: rid, name: 'Pizzas' }]);
    await Products.create([
      { _id: drinkId, restaurantId: rid, categoryId: category, name: 'Suco de laranja', price: 8 },
      { _id: waterId, restaurantId: rid, categoryId: category, name: 'Água mineral', price: 5 },
      { _id: pizzaId, restaurantId: rid, categoryId: pizzaCategory, name: 'Monte sua Pizza - Grande', price: 40, addonGroups: [
        { _id: flavorId, name: 'Sabores', min: 1, max: 2, required: true, pricingMode: 'MAX', addons: [{ _id: calabresaId, name: 'Calabresa', price: 0 }] },
        { _id: borderId, name: 'Borda', min: 0, max: 1, addons: [{ _id: cheeseId, name: 'Catupiry', price: 10 }] },
      ] },
    ]);
    await Payments.create([{ restaurantId: rid, name: 'Pix', method: 'PIX' }, { restaurantId: rid, name: 'Dinheiro', method: 'CASH' }]);
    const checkout = {
      quote: async () => ({ subtotalCents: 800, deliveryFeeCents: 0, customerServiceFeeCents: 0, developmentFeeCents: 0, discountCents: 0, totalCents: 800 }),
      create: async () => { creates++; throw new Error('unexpected_order_creation'); },
    };
    const service = new WhatsappAiService(Settings, Products, Categories, Payments, Zones, Orders, Conversations, Messages, Usage, checkout, Pauses);
    const store = { _id: rid, name: 'Loja de teste isolada', city: 'Redenção', state: 'PA', open: true, establishmentType: 'RESTAURANT' };
    const bot = { name: store.name, menuUrl: 'https://example.test/test', openingHours: [], open: true, deliveryEnabled: true, pickupEnabled: true, timezone: 'America/Belem' };
    const drink = { productId: String(drinkId), quantity: 1, addons: [] };
    const water = { productId: String(waterId), quantity: 1, addons: [], observation: '' };
    const fulfillment = () => ({ items: [drink], stage: 'fulfillment', checkoutChoices: ['entrega', 'retirada'], updatedAt: Date.now(), suggestionDone: true });
    const pendingFlavor = () => ({ items: [], stage: 'choice', choicePurpose: 'purchase', pendingLine: { productId: String(pizzaId), quantity: 1, addons: [], doneGroups: [], groupId: String(flavorId) }, candidateIds: [String(pizzaId)], pendingRequest: 'pizza grande', pendingQuestion: 'Qual sabor?', updatedAt: Date.now() });
    const pendingBorder = () => { const draft = pendingFlavor(); draft.pendingLine.addons = [{ groupId: String(flavorId), addonId: String(calabresaId) }]; draft.pendingLine.doneGroups = [String(flavorId)]; draft.pendingLine.groupId = String(borderId); draft.pendingQuestion = 'Qual borda?'; return draft; };
    let sequence = 0;
    async function fixture(initial, extra = {}) {
      const conversation = await Conversations.create({ restaurantId: rid, phoneNumberId: 'offline-test', customerPhone: '551190000' + String(++sequence).padStart(4, '0'), customerName: 'Pessoa de teste', aiDraft: initial, ...extra });
      const c = { _id: conversation._id, restaurantId: rid, customerPhone: conversation.customerPhone, customerName: conversation.customerName };
      const read = () => Conversations.findById(c._id).select('+aiDraft +memoryAllowedAt +memoryForgotAt').lean();
      const respond = async (text, plan = []) => {
        responses = [...plan];
        const key = 'offline-audit:' + randomUUID();
        await Messages.create({ restaurantId: rid, conversationId: c._id, key, direction: 'IN', status: 'pending', text });
        return service.respond(c, { key, text }, store, bot);
      };
      return { c, read, respond };
    }
    async function unchanged(label, text, initial, setup) {
      const f = await fixture(initial);
      if (setup) await setup(f);
      const before = await f.read(), callsBefore = modelCalls;
      const reply = await f.respond(text);
      const after = await f.read();
      evidence.push({ label, text, before: before.aiDraft ?? null, after: after.aiDraft ?? null, reply, modelRequests: modelCalls - callsBefore, ordersCreated: creates });
      assert.deepEqual(after.aiDraft, before.aiDraft, text);
      assert.equal(creates, 0, text);
      return { f, before, after, reply };
    }
    async function each(values, verify) {
      const failures = [];
      for (const value of values) { try { await verify(value); } catch (error) { failures.push(error); } }
      if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join('\n'));
    }

    await t.test('interrogative confirmation preserves the exact cart edit proposal', async () => {
      await each(['sim?', 'sim？'], async raw => {
        const draft = fulfillment();
        draft.cartEditProposal = { edit: { index: 0, replacement: null }, base: service.cartFingerprint(draft), promptKey: 'bot:audit-edit' };
        await unchanged('cart_edit', raw, draft);
      });
    });
    await t.test('questions about fulfillment and payment preserve prior choices', async () => {
      await each([['fulfillment', '1?'], ['fulfillment', 'entrega?'], ['fulfillment', 'retirada?'], ['payment', '1?'], ['payment', 'pix?'], ['payment', 'dinheiro?']], async ([stage, raw]) => {
        await unchanged(stage, raw, stage === 'fulfillment' ? fulfillment() : { ...fulfillment(), stage: 'payment', fulfillment: 'PICKUP', checkoutChoices: ['pagamento PIX', 'pagamento CASH'] });
      });
    });
    await t.test('questions about a named flavor and optional border do not complete a line', async () => {
      await each([['flavor', 'Calabresa?', pendingFlavor()], ['border', 'sem borda?', pendingBorder()]], async ([label, text, initial]) => unchanged(label, text, initial));
    });
    await t.test('interrogative product offer acceptance cannot add the product', async () => {
      await unchanged('product_offer', 'sim?', { items: [], stage: 'choice', pendingOfferId: String(drinkId), selectedChoiceId: String(drinkId), updatedAt: Date.now() });
    });
    await t.test('questions about cancellation or a new order do not erase the cart', async () => {
      await each(['cancelar o pedido?', 'desistir?', 'novo pedido?'], async raw => unchanged('cart_reset', raw, fulfillment()));
    });
    await t.test('question about reusing an address does not apply historical personal data', async () => {
      await each(['sim?', 'mesmo endereço?'], async raw => {
        const oid = new Types.ObjectId();
        await unchanged('memory_address', raw, { ...fulfillment(), fulfillment: 'DELIVERY', stage: 'memoryAddress', memoryOrderId: String(oid), memoryAddressAsked: true }, async f => {
          await Orders.collection.insertOne({ _id: oid, restaurantId: rid, phone: f.c.customerPhone, checkoutSource: 'AI', idempotencyKey: `wa-ai:${f.c._id}:historical`, status: 'COMPLETED', fulfillment: 'DELIVERY', completedAt: new Date(), items: [drink], address: { street: 'Rua de teste', number: '42', neighborhood: 'Centro', city: 'Redenção', state: 'PA' } });
        });
      });
    });
    await t.test('interrogative memory enablement does not override the persisted objection', async () => {
      const forgotten = new Date(Date.now() - 1000), f = await fixture(fulfillment(), { memoryForgotAt: forgotten });
      const before = await f.read(), reply = await f.respond('ativar memória?'), after = await f.read();
      evidence.push({ label: 'memory_permission', text: 'ativar memória?', before: { allowed: before.memoryAllowedAt ?? null, forgotten: before.memoryForgotAt }, after: { allowed: after.memoryAllowedAt ?? null, forgotten: after.memoryForgotAt }, reply });
      assert.equal(after.memoryAllowedAt, undefined);
      assert.equal(after.memoryForgotAt.getTime(), forgotten.getTime());
      assert.deepEqual(after.aiDraft, before.aiDraft);
      await f.respond('ativar memória');
      assert.ok((await f.read()).memoryAllowedAt > forgotten);
    });
    await t.test('interrogative history reference cannot silently restore a cart', async () => {
      await each(['repete o de sempre?', 'penúltimo?', 'repete meu último pedido?'], async raw => {
        await unchanged('history_repeat', raw, { items: [], updatedAt: Date.now() }, async f => {
          await Orders.collection.insertMany([1, 2].map(index => ({ restaurantId: rid, phone: f.c.customerPhone, checkoutSource: 'AI', idempotencyKey: `wa-ai:${f.c._id}:old-${index}`, status: 'COMPLETED', completedAt: new Date(Date.now() - index * 60000), fulfillment: 'PICKUP', items: [drink] })));
        });
      });
    });
    await t.test('clear non-interrogative choices still advance their intended stages', async () => {
      let f = await fixture(fulfillment()); await f.respond('1'); assert.equal((await f.read()).aiDraft.fulfillment, 'DELIVERY');
      f = await fixture({ ...fulfillment(), fulfillment: 'PICKUP', stage: 'payment' }); await f.respond('pix'); assert.equal((await f.read()).aiDraft.paymentMethod, 'PIX');
      f = await fixture(pendingFlavor()); await f.respond('Calabresa'); assert.deepEqual((await f.read()).aiDraft.pendingLine.addons, [{ groupId: String(flavorId), addonId: String(calabresaId) }]);
      f = await fixture(pendingBorder()); await f.respond('sem borda'); assert.equal((await f.read()).aiDraft.items.length, 1);
      const draft = fulfillment(); draft.cartEditProposal = { edit: { index: 0, replacement: null }, base: service.cartFingerprint(draft), promptKey: 'bot:audit-explicit' };
      f = await fixture(draft); await f.respond('sim'); assert.equal((await f.read()).aiDraft, undefined);
      f = await fixture(fulfillment()); await f.respond('cancelar o pedido'); assert.equal((await f.read()).aiDraft, undefined);
      assert.equal(creates, 0);
    });
    await t.test('polite add/edit requests with question marks produce reviewable proposals', async () => {
      let f = await fixture(fulfillment());
      await f.respond('pode adicionar Água mineral?', [tool('adicionar_item', { item: water }), final('APPLY_DRAFT')]);
      let after = await f.read();
      assert.deepEqual(after.aiDraft.items, [drink]);
      assert.equal(after.aiDraft.operationProposal.items.length, 2);
      assert.equal(after.aiDraft.operationProposal.items[1].productId, water.productId);
      f = await fixture(fulfillment());
      await f.respond('pode trocar Suco de laranja por Água mineral?', [final('EDIT_CART', [String(drinkId)], [water])]);
      after = await f.read();
      assert.deepEqual(after.aiDraft.items, [drink]);
      assert.equal(after.aiDraft.cartEditProposal.edit.replacement.productId, water.productId);
      assert.equal(creates, 0);
    });
    await t.test('polite addon request proposes the current group; a later yes applies it once', async () => {
      const initial = pendingBorder(), f = await fixture(initial);
      const chosen = { productId: String(pizzaId), quantity: 1, addons: [{ groupId: String(borderId), addonId: String(cheeseId) }], observation: '' };
      const reply = await f.respond('pode colocar Catupiry?', [final('SELECT_ADDONS', [String(pizzaId)], [chosen])]);
      let after = await f.read();
      assert.deepEqual(after.aiDraft.items, initial.items);
      assert.deepEqual(after.aiDraft.pendingLine, initial.pendingLine);
      assert.deepEqual(after.aiDraft.agentProposal.addonIds, [String(cheeseId)]);
      assert.equal(after.aiDraft.agentProposal.productId, String(pizzaId));
      assert.equal(after.aiDraft.agentProposal.groupId, String(borderId));
      assert.match(reply.text, /Catupiry/);
      await f.respond('sim');
      after = await f.read();
      assert.equal(after.aiDraft.items.length, 1);
      assert.deepEqual(after.aiDraft.items[0].addons, [...initial.pendingLine.addons, ...chosen.addons]);
      assert.ok(after.aiDraft.agentProposal == null);
      await f.respond('sim');
      const duplicate = await f.read();
      assert.deepEqual(duplicate.aiDraft.items, after.aiDraft.items);
      assert.equal(creates, 0);
    });
  } finally {
    if (process.env.AUDIT_LANGUAGE_EVIDENCE) fs.writeFileSync(process.env.AUDIT_LANGUAGE_EVIDENCE, JSON.stringify({ realMongo: true, realMongooseSchemas: true, simulatedProvider: true, simulatedCheckoutBoundary: true, cases: evidence }, null, 2) + '\n');
    global.fetch = originalFetch;
    for (const key in env) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
    try { await connection.dropDatabase(); } finally { await connection.close(); }
  }
});
