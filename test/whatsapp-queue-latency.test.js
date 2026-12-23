'use strict';
// Real queue/journal/send guards; isolated in-memory persistence and simulated providers.
const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryModel } = require('../../scripts/ia360/memory-model.cjs');
const { WhatsappService } = require('../dist/whatsapp/whatsapp.service');
const { encryptToken } = require('../dist/whatsapp/whatsapp.logic');

Object.assign(process.env, { WHATSAPP_APP_SECRET: 'local-latency-test', WHATSAPP_VERIFY_TOKEN: 'local-latency-test',
  WHATSAPP_ENCRYPTION_KEY: '01'.repeat(32), WHATSAPP_GRAPH_VERSION: 'v25.0',
  WHATSAPP_PUBLIC_MENU_URL: 'https://example.test', WHATSAPP_AI_BURST_MS: '0',
  WHATSAPP_AI_QUEUE_V2: 'true', WHATSAPP_QUEUE_CONVERSATIONS: '4' });
const rid = 'a'.repeat(24), phoneNumberId = '123456789';
const oid = n => n.toString(16).padStart(24, '0');
const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function until(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'queue did not reach the expected checkpoint');
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}
function fixture(count = 1) {
  const now = new Date();
  const conversations = new MemoryModel('conversations', Array.from({ length: count }, (_, i) => ({
    _id: oid(i + 1), restaurantId: rid, phoneNumberId, customerPhone: '55949999' + String(i).padStart(5, '0'),
    customerName: 'Pessoa sintética', human: false, optedOut: false, lastIncomingAt: now,
    lastProcessedIncomingAt: new Date(+now - 1000), sessionStartedAt: new Date(+now - 60000),
  })));
  const connections = new MemoryModel('connections', [{ _id: oid(900), restaurantId: rid, phoneNumberId,
    enabled: true, verifiedAt: now, encryptedToken: encryptToken('synthetic-token', process.env.WHATSAPP_ENCRYPTION_KEY) }]);
  const messages = new MemoryModel('messages', [], { unique: [['key']], start: 1000 });
  const restaurants = new MemoryModel('restaurants', [{ _id: rid, name: 'Loja sintética', slug: 'local-latency', blocked: false, open: true }]);
  const settings = new MemoryModel('settings', [{ _id: oid(901), restaurantId: rid, openingHours: [], pickupEnabled: true, deliveryEnabled: true }]);
  const sent = [], calls = [];
  const ai = { enabled: async () => true, linkedOrders: async () => [], expectsNumber: async () => false,
    expectsConfirmation: async () => false, recoverInterruptedOrder: async () => null,
    respond: async (c, m) => { calls.push({ cid: String(c._id), key: m.key }); await c.aiAssertActive(); return { text: 'Resposta sintética.', source: 'AI' }; } };
  const makeService = () => {
    const service = new WhatsappService(connections, conversations, messages, restaurants, settings, ai);
    service.graph = async (_path, _token, body) => { sent.push(body); return { messages: [{ id: 'simulated-' + sent.length }] }; };
    service.nextSessionSweep = Date.now() + 60000;
    return service;
  };
  return { service: makeService(), makeService, conversations, connections, messages, ai, sent, calls,
    incoming(i = 0, extra = {}) { return messages.insert({ restaurantId: rid, conversationId: oid(i + 1),
      key: 'in:local:' + (messages.rows.length + 1), direction: 'IN', incomingKind: 'text',
      text: 'Quero consultar as opções.', status: 'pending', createdAt: new Date(), sentAt: now, ...extra }); },
  };
}

test('a new conversation and a follow-up reuse free lanes under the same tenant lease', async () => {
  const f = fixture(3), gate = deferred();
  f.incoming(0); f.incoming(1);
  const active = new Set(); let duplicate = false;
  f.ai.respond = async (c, m) => {
    const cid = String(c._id); if (active.has(cid)) duplicate = true; active.add(cid);
    f.calls.push({ cid, key: m.key });
    try { if (cid === oid(1)) await gate.promise; await c.aiAssertActive(); return { text: 'Resposta sintética.', source: 'AI' }; }
    finally { active.delete(cid); }
  };
  const work = f.service.tick();
  try {
    await until(() => f.sent.length === 1); await flush();
    const owner = f.connections.rows[0].leaseOwner;
    f.incoming(2); await f.service.tick(false);
    await until(() => f.sent.length === 2); await flush();
    f.incoming(1); await Promise.all([f.service.tick(false), f.makeService().tick(false)]);
    await until(() => f.sent.length === 3);
    assert.equal(f.connections.rows[0].leaseOwner, owner);
    assert.equal(f.calls.filter(row => row.cid === oid(2)).length, 2);
    assert.equal(f.messages.rows.find(row => row.conversationId === oid(1)).status, 'pending');
    assert.equal(duplicate, false);
  } finally { gate.resolve(); await work; }
  assert.equal(f.sent.length, 4);
  assert.equal(new Set(f.calls.map(row => row.key)).size, 4);
  assert.equal(f.connections.rows[0].leaseOwner, undefined);
});

test('the 65th ready conversation replies while the original slow conversation is still active', async () => {
  const f = fixture(65), gate = deferred(); for (let i = 0; i < 65; i++) f.incoming(i);
  let active = 0, peak = 0;
  f.ai.respond = async (c, m) => {
    f.calls.push({ cid: String(c._id), key: m.key }); active++; peak = Math.max(peak, active);
    try { if (String(c._id) === oid(1)) await gate.promise; await c.aiAssertActive(); return { text: 'Resposta sintética.', source: 'AI' }; }
    finally { active--; }
  };
  const work = f.service.tick();
  try {
    await until(() => f.sent.length === 64);
    assert.equal(f.messages.rows.find(row => row.conversationId === oid(65) && row.direction === 'IN').status, 'received');
    assert.equal(f.messages.rows.find(row => row.conversationId === oid(1)).status, 'pending');
    assert.equal(peak, 4);
  } finally { gate.resolve(); await work; }
  assert.equal(f.sent.length, 65);
  assert.equal(new Set(f.calls.map(row => row.key)).size, 65);
});

test('new arrivals cannot extend the original cohort after it closes; active supplemental work settles before lease release', async () => {
  const f = fixture(4), original = deferred(), supplemental = deferred();
  f.incoming(0); f.incoming(1);
  f.ai.respond = async (c, m) => {
    const cid = String(c._id); f.calls.push({ cid, key: m.key });
    if (cid === oid(1)) await original.promise;
    if (cid === oid(3)) await supplemental.promise;
    await c.aiAssertActive(); return { text: 'Resposta sintética.', source: 'AI' };
  };
  const work = f.service.tick();
  try {
    await until(() => f.sent.length === 1); await flush();
    f.incoming(2); await f.service.tick(false);
    await until(() => f.calls.some(row => row.cid === oid(3)));
    const owner = f.connections.rows[0].leaseOwner;
    original.resolve();
    await until(() => f.service.activeTenantRefills.size === 0);
    f.incoming(3);
    for (let i = 0; i < 3; i++) await f.service.tick(false);
    await flush();
    assert.equal(f.calls.some(row => row.cid === oid(4)), false);
    assert.equal(f.connections.rows[0].leaseOwner, owner, 'the supplemental turn still owns the tenant lease');
  } finally { original.resolve(); supplemental.resolve(); await work; }
  assert.equal(f.connections.rows[0].leaseOwner, undefined);
  await f.service.tick();
  assert.equal(f.sent.length, 4);
});

test('no-progress heads finish the cohort and do not keep the tenant lease alive', async () => {
  const f = fixture(3); for (let i = 0; i < 3; i++) f.incoming(i);
  const visited = [];
  f.service.processConversation = async (_connection, cid) => { visited.push(String(cid)); return false; };
  await f.service.tick();
  assert.equal(visited.length, 3);
  assert.equal(f.service.activeTenantRefills.size, 0);
  assert.equal(f.connections.rows[0].leaseOwner, undefined);
});

test('a freed tenant slot leaves active conversations alone until an arrival or a periodic tick', async () => {
  const f = fixture();
  let refills = 0;
  f.service.activeTenantRefills.set(rid, () => { refills++; });
  await f.service.tick(false, false);
  assert.equal(refills, 0);
  await f.service.tick(false);
  assert.equal(refills, 1);
});

test('inbox processing repairs a missing timestamp and skips the repair on normal delivery', async () => {
  const f = fixture(2);
  const stale = f.incoming(0);
  f.incoming(1);
  delete f.conversations.rows[0].lastIncomingAt;
  const repair = f.conversations.findOneAndUpdate.bind(f.conversations);
  const repaired = [];
  f.conversations.findOneAndUpdate = (filter, update, options) => {
    if (update.$max?.lastIncomingAt) repaired.push(String(filter._id));
    return repair(filter, update, options);
  };

  await f.service.tick();

  assert.deepEqual(repaired, [oid(1)]);
  assert.equal(+f.conversations.rows[0].lastIncomingAt, +stale.sentAt);
  assert.equal(f.sent.length, 2);
});

test('plain text is fenced once at send time and a takeover after the claim stops delivery', async () => {
  const f = fixture();
  f.incoming();
  const canSend = f.service.canSend.bind(f.service);
  let checks = 0;
  f.service.canSend = (...args) => { checks++; return canSend(...args); };
  const update = f.messages.updateOne.bind(f.messages);
  f.messages.updateOne = async (filter, change, options) => {
    const result = await update(filter, change, options);
    if (result.modifiedCount && change.$set?.status === 'sending') {
      await f.conversations.updateOne({ _id: oid(1), restaurantId: rid },
        { $set: { human: true }, $inc: { automationRevision: 1 } });
    }
    return result;
  };

  await f.service.tick();

  assert.equal(checks, 1);
  assert.equal(f.sent.length, 0);
  assert.equal(f.messages.rows.find(row => row.direction === 'OUT').status, 'cancelled');
});

test('a simple reply sent as the only pending message skips the empty conversation query', async () => {
  const f = fixture();
  f.incoming();
  const aggregate = f.messages.aggregate.bind(f.messages);
  let reads = 0;
  f.messages.aggregate = pipeline => {
    if (pipeline.some(stage => stage.$facet)) reads++;
    return aggregate(pipeline);
  };

  await f.service.tick();

  assert.equal(f.sent.length, 1);
  assert.equal(reads, 2);
  assert.ok(f.messages.rows.every(row => ['sent', 'received'].includes(row.status)));
});

test('manual takeover replies ahead of an interrupted input with future retry, without replaying AI', async () => {
  const f = fixture();
  const input = f.incoming(0, { turnStartedAt: new Date(), turnRetryAt: new Date(Date.now() + 60000),
    error: 'Erro interno ao processar mensagem. Contate o administrador.' });
  await f.service.reply(rid, oid(1), 'Olá, sou o atendente.', 'local-manual');
  await f.service.tick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].text.body, 'Olá, sou o atendente.');
  assert.equal(f.calls.length, 0);
  assert.equal(f.conversations.rows[0].human, true);
  assert.equal(f.messages.rows.find(row => row._id === input._id).status, 'pending');
  assert.equal(f.messages.rows.find(row => row.source === 'MANUAL').status, 'sent');
});

test('manual FIFO still obeys the first manual reply own retry after takeover', async () => {
  const f = fixture(); f.incoming(0, { turnStartedAt: new Date(), turnRetryAt: new Date(Date.now() + 60000) });
  await f.service.reply(rid, oid(1), 'Primeira resposta.', 'first');
  const first = f.messages.rows.find(row => row.source === 'MANUAL');
  first.turnRetryAt = new Date(Date.now() + 60000);
  await f.service.reply(rid, oid(1), 'Segunda resposta.', 'second');
  await f.service.tick(); assert.equal(f.sent.length, 0);
  first.turnRetryAt = new Date(0);
  await f.service.tick();
  assert.deepEqual(f.sent.map(row => row.text.body), ['Primeira resposta.', 'Segunda resposta.']);
  assert.equal(f.calls.length, 0);
});

for (const control of ['stop', 'handoff']) test(`${control} stays ahead of manual replies during interrupted input retry`, async () => {
  const f = fixture(); f.incoming(0, { turnStartedAt: new Date(), turnRetryAt: new Date(Date.now() + 60000) });
  await f.service.reply(rid, oid(1), 'Resposta do atendente.', 'manual-with-control');
  const request = f.incoming(0, { controlIntent: control, text: control === 'stop' ? 'parar' : 'quero falar com um atendente' });
  const graph = f.service.graph;
  f.service.graph = async (...args) => {
    if (args[2].text?.body === 'Resposta do atendente.')
      assert.equal(f.messages.rows.find(row => row._id === request._id).status, 'received', 'handle the control before the manual send');
    return graph(...args);
  };
  await f.service.tick();
  assert.equal(f.calls.length, 0);
  assert.equal(f.messages.rows.find(row => row._id === request._id).status, 'received');
  if (control === 'stop') {
    assert.equal(f.conversations.rows[0].optedOut, true);
    assert.ok(!f.sent.some(row => row.text?.body === 'Resposta do atendente.'));
  } else {
    assert.equal(f.conversations.rows[0].human, true);
    assert.ok(f.sent.some(row => row.text?.body === 'Resposta do atendente.'));
  }
});
