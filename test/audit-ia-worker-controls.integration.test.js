'use strict';
const assert = require('node:assert/strict');
const { before, after, describe, test } = require('node:test');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { createConnection, Types } = require('mongoose');
const dist = process.env.MENUFLOW_AUDIT_DIST || path.resolve(__dirname, '../dist');
const common = require(path.join(dist, 'common/schemas'));
const schemas = require(path.join(dist, 'whatsapp/whatsapp.schemas'));
const { WhatsappService } = require(path.join(dist, 'whatsapp/whatsapp.service'));
const { encryptToken } = require(path.join(dist, 'whatsapp/whatsapp.logic'));
const uri = process.env.WHATSAPP_TEST_MONGODB_URI;
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

// The real worker, transactions and journals use disposable MongoDB. All providers are simulated.
describe('attendance controls and recovery preserve later operator decisions', {
  skip: !uri || !/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri),
}, () => {
  let db, models;
  before(async () => {
    Object.assign(process.env, { WHATSAPP_APP_SECRET: 'isolated-audit', WHATSAPP_VERIFY_TOKEN: 'isolated-audit',
      WHATSAPP_ENCRYPTION_KEY: 'cd'.repeat(32), WHATSAPP_GRAPH_VERSION: 'v25.0',
      WHATSAPP_PUBLIC_MENU_URL: 'https://example.test', WHATSAPP_AI_BURST_MS: '0', WHATSAPP_AI_QUEUE_V2: 'true' });
    db = await createConnection(uri, { dbName: 'mf_worker_controls_' + randomUUID().replaceAll('-', ''), serverSelectionTimeoutMS: 5000 }).asPromise();
    models = Object.fromEntries(['Restaurant', 'RestaurantSettings', 'Order'].map(name => [name, db.model(name, common[name + 'Schema'])]));
    for (const name of ['WhatsappConnection', 'WhatsappConversation', 'WhatsappMessage']) models[name] = db.model(name, schemas[name + 'Schema']);
    await Promise.all(Object.values(models).map(model => model.init()));
  });
  after(async () => { if (db) { try { await db.dropDatabase(); } finally { await db.close(); } } });
  async function fixture(messageModel = models.WhatsappMessage) {
    const { Restaurant, RestaurantSettings, Order, WhatsappConnection: Connections, WhatsappConversation: Chats, WhatsappMessage: Messages } = models;
    const now = new Date(), store = await Restaurant.create({ name: 'Synthetic operator store', slug: randomUUID(), open: true });
    const phoneNumberId = String(Date.now()) + String(Math.floor(Math.random() * 100000));
    await RestaurantSettings.create({ restaurantId: store._id, deliveryEnabled: true, pickupEnabled: true, openingHours: [] });
    await Connections.create({ restaurantId: store._id, phoneNumberId, enabled: true, verifiedAt: now,
      encryptedToken: encryptToken('synthetic-token', process.env.WHATSAPP_ENCRYPTION_KEY) });
    const draft = { items: [{ productId: String(new Types.ObjectId()), quantity: 1, addons: [] }], stage: 'address',
      fulfillment: 'DELIVERY', addressPartial: { street: 'Rua sintética' } };
    const chat = await Chats.create({ restaurantId: store._id, phoneNumberId, customerPhone: '5594000000000',
      human: false, optedOut: false, lastIncomingAt: now, lastProcessedIncomingAt: new Date(+now - 1000),
      sessionStartedAt: new Date(+now - 60000), aiDraft: draft });
    const sent = [], calls = [];
    const ai = { enabled: async () => true, linkedOrders: async () => [], expectsNumber: async () => false,
      expectsConfirmation: async () => false, recoverInterruptedOrder: async () => { calls.push('recover'); return null; },
      respond: async () => { calls.push('respond'); return { text: 'Resposta sintética.', source: 'AI' }; } };
    const service = () => {
      const s = new WhatsappService(Connections, Chats, messageModel, Restaurant, RestaurantSettings, ai, Order);
      s.nextSessionSweep = Date.now() + 60000;
      s.graph = async (_route, _token, body) => { sent.push(body); return { messages: [{ id: 'synthetic-' + sent.length }] }; };
      return s;
    };
    const scope = { restaurantId: store._id, conversationId: chat._id };
    return { first: service(), second: service(), rid: String(store._id), cid: String(chat._id), scope, draft, sent, calls, ai,
      Connections, Chats, Messages,
      input: extra => Messages.create({ ...scope, key: 'in:' + randomUUID(), direction: 'IN', incomingKind: 'text',
        text: 'quero falar com um atendente', controlIntent: 'handoff', status: 'pending', sentAt: now, ...extra }),
      current: () => Chats.findById(chat._id).select('+automationRevision +aiDraft +aiTurnOwner').lean(),
      async cleanup() { await Messages.deleteMany(scope); },
    };
  }

  test('two workers recover an explicit handoff without an outbound journal once and without invoking AI', async () => {
    const f = await fixture();
    const input = await f.input({ turnStartedAt: new Date() });
    try {
      await Promise.all([f.first.tick(), f.second.tick()]);
      await Promise.all([f.first.tick(), f.second.tick()]);
      const live = await f.current();
      assert.equal(live.human, true); assert.ok(live.handoffRequestedAt);
      assert.deepEqual(live.aiDraft, f.draft);
      assert.deepEqual(f.calls, []);
      const rows = await f.Messages.find({ ...f.scope, direction: 'OUT' }).lean();
      assert.equal(rows.length, 1); assert.equal(rows[0].controlReply, 'handoff'); assert.equal(rows[0].status, 'sent');
      assert.equal(f.sent.length, 1); assert.match(f.sent[0].text.body, /equipe/iu);
      assert.equal((await f.Messages.findById(input._id).lean()).status, 'received');
    } finally { await f.cleanup(); }
  });

  test('legacy interrupted handoff cannot undo an operator resume after its arrival', async () => {
    const f = await fixture();
    await f.input({ turnStartedAt: new Date(Date.now() - 1000), createdAt: new Date(Date.now() - 1000) });
    await f.second.mode(f.rid, f.cid, false);
    const revision = (await f.current()).automationRevision;
    try {
      await Promise.all([f.first.tick(), f.second.tick()]);
      const live = await f.current();
      assert.equal(live.human, false); assert.equal(live.handoffRequestedAt, undefined);
      assert.equal(live.automationRevision, revision); assert.equal(f.sent.length, 0); assert.deepEqual(f.calls, []);
      assert.deepEqual(live.aiDraft, f.draft);
    } finally { await f.cleanup(); }
  });

  for (const recovery of [false, true]) test(`operator resume during handoff journal is preserved (recovery=${recovery})`, async () => {
    const entered = deferred(), release = deferred(); let gated = false;
    const Messages = models.WhatsappMessage;
    const messageModel = new Proxy(Messages, { get(target, key) {
      if (key === 'updateOne') return async (query, update, options) => {
        const result = await target.updateOne(query, update, options);
        const journal = recovery ? update.$setOnInsert : update.$set?.turnReply;
        if (!gated && journal?.controlReply === 'handoff') { gated = true; entered.resolve(); await release.promise; }
        return result;
      };
      const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
    } });
    const f = await fixture(messageModel);
    await f.input(recovery ? { turnStartedAt: new Date() } : {});
    const work = f.first.tick();
    try {
      const timeout = setTimeout(() => entered.resolve('timeout'), 5000); timeout.unref();
      try { await entered.promise; assert.equal(gated, true, 'the journal barrier must be reached'); }
      finally { clearTimeout(timeout); }
      await f.second.mode(f.rid, f.cid, false);
      release.resolve(); await work;
      const live = await f.current();
      assert.equal(live.human, false); assert.equal(live.handoffRequestedAt, undefined); assert.equal(live.automationRevision, 1);
      assert.deepEqual(live.aiDraft, f.draft); assert.equal(f.sent.length, 0); assert.deepEqual(f.calls, []);
      assert.equal((await f.Messages.findOne({ ...f.scope, direction: 'OUT' }).lean()).status, 'cancelled');
    } finally { release.resolve(); await work; await f.cleanup(); }
  });

  test('a manual response bypasses an obsolete automatic outbound backoff, with two workers and no duplicate send', async () => {
    const f = await fixture();
    const obsolete = await f.Messages.create({ ...f.scope, key: 'bot:old:' + randomUUID(), direction: 'OUT',
      text: 'Resposta automática anterior.', source: 'AI', sourceAutomationRevision: 0, status: 'pending',
      createdAt: new Date(Date.now() - 1000), turnRetryAt: new Date(Date.now() + 60000) });
    try {
      await f.first.reply(f.rid, f.cid, 'Resposta do atendente.', randomUUID());
      await Promise.all([f.first.tick(), f.second.tick()]);
      assert.deepEqual(f.sent.map(row => row.text.body), ['Resposta do atendente.']);
      assert.equal((await f.Messages.findOne({ ...f.scope, source: 'MANUAL' }).lean()).status, 'sent');
      await f.Messages.updateOne({ _id: obsolete._id }, { $set: { turnRetryAt: new Date(0) } });
      await Promise.all([f.first.tick(), f.second.tick()]);
      assert.equal((await f.Messages.findById(obsolete._id).lean()).status, 'cancelled');
      assert.equal(f.sent.length, 1); assert.deepEqual(f.calls, []);
    } finally { await f.cleanup(); }
  });

  test('manual priority preserves its own FIFO/backoff and STOP still cancels manual delivery', async () => {
    const f = await fixture();
    try {
      await f.first.reply(f.rid, f.cid, 'Primeira resposta.', randomUUID());
      const first = await f.Messages.findOne({ ...f.scope, source: 'MANUAL' }).lean();
      await f.Messages.updateOne({ _id: first._id }, { $set: { turnRetryAt: new Date(Date.now() + 60000) } });
      await f.first.reply(f.rid, f.cid, 'Segunda resposta.', randomUUID());
      await Promise.all([f.first.tick(), f.second.tick()]);
      assert.equal(f.sent.length, 0);
      await f.input({ text: 'parar', controlIntent: 'stop' });
      await Promise.all([f.first.tick(), f.second.tick()]);
      assert.equal((await f.current()).optedOut, true);
      assert.ok(f.sent.every(row => !/Primeira resposta|Segunda resposta/u.test(row.text?.body || '')));
      assert.deepEqual(f.calls, []);
    } finally { await f.cleanup(); }
  });

  for (const race of ['none', 'resume', 'replacement-owner']) test(`exhausted recovery fences the handoff and journal (race=${race})`, async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    await f.Chats.updateOne({ _id: f.cid }, { $set: { automationRevision: 7, automationResumedAt: new Date(Date.now() - 60000) } });
    const input = await f.input({ text: 'Mensagem comum interrompida.', controlIntent: undefined,
      turnStartedAt: new Date(), turnAttempts: 5 });
    f.ai.recoverInterruptedOrder = async () => { entered.resolve(); await release.promise; throw new Error('Synthetic final recovery failure'); };
    const work = f.first.tick();
    try {
      const timeout = setTimeout(() => entered.resolve('timeout'), 5000); timeout.unref();
      try { await entered.promise; } finally { clearTimeout(timeout); }
      if (race === 'resume') await f.second.mode(f.rid, f.cid, false);
      if (race === 'replacement-owner') {
        await f.Connections.updateOne({ restaurantId: f.scope.restaurantId }, { $set: { leaseOwner: 'replacement-owner', leaseUntil: new Date(Date.now() + 60000) } });
        await f.Chats.updateOne({ _id: f.cid }, { $set: { aiTurnOwner: 'replacement-turn', aiTurnExpiresAt: new Date(Date.now() + 60000) } });
      }
      release.resolve(); await work;
      const live = await f.current(), row = await f.Messages.findById(input._id).select('+turnAttempts').lean();
      assert.deepEqual(live.aiDraft, f.draft); assert.equal(f.sent.length, 0);
      if (race === 'none') {
        assert.equal(live.human, true); assert.ok(live.handoffRequestedAt); assert.equal(live.automationRevision, 8);
        assert.equal(row.status, 'failed'); assert.equal(row.turnAttempts, 6);
      } else {
        assert.equal(live.human, false); assert.equal(live.handoffRequestedAt, undefined);
        assert.equal(live.automationRevision, race === 'resume' ? 8 : 7);
        if (race === 'replacement-owner') {
          assert.equal(row.status, 'pending'); assert.equal(row.turnAttempts, 5); assert.equal(live.aiTurnOwner, 'replacement-turn');
        }
      }
    } finally { release.resolve(); await work; await f.cleanup(); }
  });
});
