'use strict';
const assert = require('node:assert/strict');
const { before, after, describe, test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { createConnection, Types } = require('mongoose');
const common = require('../dist/common/schemas');
const schemas = require('../dist/whatsapp/whatsapp.schemas');
const { WhatsappService } = require('../dist/whatsapp/whatsapp.service');
const { WhatsappAiService } = require('../dist/whatsapp/whatsapp-ai.service');
const { encryptToken } = require('../dist/whatsapp/whatsapp.logic');

// Real queue, recovery, journal and MongoDB. Injected failures are deliberate;
// no production credentials, model requests or real WhatsApp sends are used.
const uri = process.env.WHATSAPP_TEST_MONGODB_URI;
describe('phase 1 interrupted checkout recovery on isolated MongoDB', { skip: !uri || !/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri) }, () => {
  let db, models;
  before(async () => {
    Object.assign(process.env, { WHATSAPP_APP_SECRET: 'local-test', WHATSAPP_VERIFY_TOKEN: 'local-test',
      WHATSAPP_ENCRYPTION_KEY: 'ab'.repeat(32), WHATSAPP_GRAPH_VERSION: 'v25.0',
      WHATSAPP_PUBLIC_MENU_URL: 'https://example.test', WHATSAPP_AI_BURST_MS: '0', WHATSAPP_AI_QUEUE_V2: 'true' });
    db = await createConnection(uri, { dbName: 'mf_phase1_recovery_' + randomUUID().replaceAll('-', ''), serverSelectionTimeoutMS: 5000 }).asPromise();
    models = Object.fromEntries(['Restaurant', 'RestaurantSettings', 'Order'].map(name => [name, db.model(name, common[name + 'Schema'])]));
    for (const name of ['WhatsappConnection', 'WhatsappConversation', 'WhatsappMessage']) models[name] = db.model(name, schemas[name + 'Schema']);
    await Promise.all(Object.values(models).map(model => model.init()));
  });
  after(async () => {
    if (!db) return;
    try { if (db.readyState === 1) await db.dropDatabase(); }
    finally { await db.close(); }
  });

  async function fixture(draft) {
    const { Restaurant, RestaurantSettings, Order, WhatsappConnection: Connections, WhatsappConversation: Chats, WhatsappMessage: Messages } = models;
    const now = new Date();
    const store = await Restaurant.create({ name: 'Loja de teste isolada', slug: randomUUID(), open: true });
    const phoneNumberId = String(Date.now()) + String(Math.floor(Math.random() * 100000));
    await RestaurantSettings.create({ restaurantId: store._id, deliveryEnabled: true, pickupEnabled: true });
    await Connections.create({ restaurantId: store._id, phoneNumberId, enabled: true, verifiedAt: now,
      encryptedToken: encryptToken('synthetic-token', process.env.WHATSAPP_ENCRYPTION_KEY) });
    const chat = await Chats.create({ restaurantId: store._id, phoneNumberId, customerPhone: '559499990001',
      customerName: 'Pessoa sintética', human: false, optedOut: false, lastIncomingAt: now,
      lastProcessedIncomingAt: new Date(+now - 1000), sessionStartedAt: new Date(+now - 60000), aiDraft: draft });
    let interpretations = 0, checkouts = 0;
    const ai = new WhatsappAiService({}, {}, {}, {}, {}, Order, Chats, Messages, {}, { create() { checkouts++; throw Error('Recovery must not create an order'); } });
    ai.enabled = async () => true;
    ai.linkedOrders = async () => [];
    ai.expectsNumber = async () => false;
    ai.expectsConfirmation = async () => false;
    ai.respond = async () => { interpretations++; throw Error('deliberately interrupted turn'); };
    const service = new WhatsappService(Connections, Chats, Messages, Restaurant, RestaurantSettings, ai, Order);
    const sent = [], logs = [];
    service.graph = async (route, token, body) => { sent.push(body); return { messages: [{ id: 'fake-' + sent.length }] }; };
    service.logger = { warn: value => logs.push(value), error: value => logs.push(value), log() {} };
    const input = await Messages.create({ restaurantId: store._id, conversationId: chat._id, key: 'in:' + randomUUID(),
      direction: 'IN', incomingKind: 'text', text: 'graciliano ramos aripuana', status: 'pending', sentAt: now });
    const scope = { restaurantId: store._id, conversationId: chat._id };
    return { ai, service, sent, logs, input, chat, store, scope, Chats, Messages, Order,
      calls: () => ({ interpretations, checkouts }),
      async due() { await Messages.updateOne({ _id: input._id }, { $set: { turnRetryAt: new Date(0) } }); },
      async currentDraft() { return (await Chats.findById(chat._id).select('+aiDraft').lean()).aiDraft; },
    };
  }
  const addressDraft = () => ({ items: [{ productId: String(new Types.ObjectId()), quantity: 1, addons: [] }],
    stage: 'address', fulfillment: 'DELIVERY', addressPartial: {}, updatedAt: Date.now() });

  for (const committed of [false, true]) test(`resumes persisted address field after interruption (write committed=${committed})`, async () => {
    const draft = addressDraft();
    const f = await fixture(draft);
    let interpretations = 0;
    f.ai.respond = async c => {
      interpretations++;
      c.aiTurnDiagnostics = { stage: 'address' };
      if (committed) await f.Chats.updateOne({ _id: f.chat._id }, { $set: { 'aiDraft.addressPartial.street': 'graciliano ramos' }, $inc: { aiStateRevision: 1 } });
      const failure = new Error('private text must not appear in logs');
      failure.name = committed ? 'MongoNetworkError' : 'privateCustomerValue';
      failure.code = committed ? 89 : 'privateTokenValue';
      throw failure;
    };
    await f.service.tick();
    const pending = await f.Messages.findById(f.input._id).select('+turnStartedAt +turnAttempts').lean();
    assert.equal(pending.error, 'Atendimento interrompido; recuperação pendente.');
    assert.equal(pending.status, 'pending');
    assert.equal(pending.turnAttempts, 1);
    assert.equal(f.sent.length, 0);
    const persisted = await f.currentDraft();
    await f.due();
    await f.service.tick();
    await f.service.tick();
    assert.equal(interpretations, 1, 'the interrupted input must never be replayed');
    assert.equal(f.calls().checkouts, 0);
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text.body, committed ? /n[uú]mero/iu : /qual [eé] a rua/iu);
    assert.doesNotMatch(f.sent[0].text.body, /Como prefere continuar/iu);
    assert.deepEqual(await f.currentDraft(), persisted, 'recovery must only read the committed cart');
    assert.equal(await f.Order.countDocuments({ restaurantId: f.store._id }), 0);
    assert.equal((await f.Messages.findById(f.input._id).lean()).status, 'received');
    const diagnostic = f.logs.find(value => value.includes('IA: falha interna'));
    assert.ok(diagnostic.includes('conversa=' + f.chat._id));
    assert.ok(diagnostic.includes('mensagem=' + f.input._id));
    assert.ok(diagnostic.includes('etapa=address'));
    assert.ok(diagnostic.includes('tipo=' + (committed ? 'MongoNetworkError' : 'unknown')));
    for (const privateValue of ['graciliano', '559499990001', 'private text', 'privateCustomerValue', 'privateTokenValue', f.input.key]) assert.ok(!diagnostic.includes(privateValue));
  });

  test('recovery is read-only for the remaining checkout stages and suppresses human/opt-out', async () => {
    const f = await fixture(addressDraft());
    const cases = [
      [{ stage: 'address', addressPartial: { street: 'Rua de teste', number: '10' } }, /bairro/iu],
      [{ stage: 'location' }, /localiza/iu], [{ stage: 'payment' }, /pagar/iu],
      [{ stage: 'change' }, /troco/iu], [{ stage: 'name' }, /nome/iu],
      [{ stage: 'fulfillment' }, /entrega ou retirada/iu],
    ];
    for (const [fields, expected] of cases) {
      await f.Chats.updateOne({ _id: f.chat._id }, { $set: { aiDraft: { ...addressDraft(), ...fields } } });
      const before = await f.currentDraft();
      const reply = await f.ai.recoverInterruptedOrder({ ...f.chat.toObject(), restaurantId: f.store._id }, f.input.key);
      assert.match(reply.text, expected);
      assert.equal(reply.source, 'FALLBACK');
      assert.deepEqual(await f.currentDraft(), before);
    }
    for (const control of ['human', 'optedOut']) {
      await f.Chats.updateOne({ _id: f.chat._id }, { $set: { human: false, optedOut: false, [control]: true } });
      assert.equal(await f.ai.recoverInterruptedOrder(f.chat, f.input.key), null);
    }
    assert.deepEqual(f.calls(), { interpretations: 0, checkouts: 0 });
    // Remove the synthetic input so later fixtures cannot process it.
    await f.Messages.updateOne({ _id: f.input._id }, { $set: { status: 'received' } });
  });

  test('pending checkout reconciliation acknowledges the existing order once without creating another', async () => {
    const f = await fixture(addressDraft());
    const key = 'wa-ai:' + f.chat._id + ':1234abcd';
    const draft = { ...addressDraft(), pendingKey: key, pendingPhase: 'SUBMITTING', pendingStartedAt: new Date(),
      stage: 'confirm', quote: { code: '1234abcd', expires: Date.now() + 60000, pricing: { totalCents: 1250 } } };
    await f.Chats.updateOne({ _id: f.chat._id }, { $set: { aiDraft: draft } });
    await f.Order.collection.insertOne({ restaurantId: f.store._id, phone: f.chat.customerPhone, checkoutSource: 'AI',
      idempotencyKey: key, orderNumber: 'TEST-' + randomUUID(), totalCents: 1250, status: 'PENDING' });
    await f.Messages.updateOne({ _id: f.input._id }, { $set: { turnStartedAt: new Date() } });
    await f.service.tick();
    await f.service.tick();
    assert.deepEqual(f.calls(), { interpretations: 0, checkouts: 0 });
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text.body, /Pedido #TEST-/);
    assert.equal(await f.Order.countDocuments({ restaurantId: f.store._id }), 1);
    assert.equal(await f.Messages.countDocuments({ ...f.scope, direction: 'OUT' }), 1);
  });

  test('STOP overtakes interrupted checkout recovery and prevents an automatic address prompt', async () => {
    const f = await fixture(addressDraft());
    await f.service.tick();
    await f.Messages.create({ ...f.scope, key: 'in:stop:' + randomUUID(), direction: 'IN', incomingKind: 'text',
      controlIntent: 'stop', text: 'parar', status: 'pending', sentAt: new Date() });
    await f.due();
    await f.service.tick();
    await f.service.tick();
    assert.equal(f.calls().interpretations, 1);
    assert.equal((await f.Chats.findById(f.chat._id).lean()).optedOut, true);
    assert.ok(f.sent.every(body => !/Qual é a rua|número do imóvel|Tive uma dificuldade/iu.test(body.text?.body || '')));
    assert.equal(await f.Messages.countDocuments({ ...f.scope, key: 'bot:' + f.input.key }), 0);
  });
});
