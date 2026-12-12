'use strict';
const assert = require('node:assert/strict');
const { before, after, describe, test } = require('node:test');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { createConnection } = require('mongoose');
const dist = process.env.MENUFLOW_AUDIT_DIST || path.resolve(__dirname, '../dist');
const common = require(path.join(dist, 'common/schemas'));
const schemas = require(path.join(dist, 'whatsapp/whatsapp.schemas'));
const { WhatsappService } = require(path.join(dist, 'whatsapp/whatsapp.service'));
const { encryptToken } = require(path.join(dist, 'whatsapp/whatsapp.logic'));
const uri = process.env.WHATSAPP_TEST_MONGODB_URI;

describe('manual attendance retries preserve operator intent and message identity', {
  skip: !uri || !/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri),
}, () => {
  let db, models;
  before(async () => {
    Object.assign(process.env, { WHATSAPP_APP_SECRET: 'isolated-audit', WHATSAPP_VERIFY_TOKEN: 'isolated-audit',
      WHATSAPP_ENCRYPTION_KEY: 'cd'.repeat(32), WHATSAPP_GRAPH_VERSION: 'v25.0',
      WHATSAPP_PUBLIC_MENU_URL: 'https://example.test' });
    db = await createConnection(uri, { dbName: 'mf_manual_audit_' + randomUUID().replaceAll('-', ''), serverSelectionTimeoutMS: 5000 }).asPromise();
    models = Object.fromEntries(['Restaurant', 'RestaurantSettings', 'Order'].map(name => [name, db.model(name, common[name + 'Schema'])]));
    for (const name of ['WhatsappConnection', 'WhatsappConversation', 'WhatsappMessage']) models[name] = db.model(name, schemas[name + 'Schema']);
    await Promise.all(Object.values(models).map(model => model.init()));
  });
  after(async () => { if (db) { try { await db.dropDatabase(); } finally { await db.close(); } } });

  async function fixture() {
    const now = new Date();
    const store = await models.Restaurant.create({ name: 'Synthetic operator store', slug: randomUUID(), open: true });
    const phoneNumberId = String(Date.now()) + String(Math.floor(Math.random() * 100000));
    await models.WhatsappConnection.create({ restaurantId: store._id, phoneNumberId, enabled: true, verifiedAt: now,
      encryptedToken: encryptToken('synthetic-token', process.env.WHATSAPP_ENCRYPTION_KEY) });
    const chats = await models.WhatsappConversation.create([0, 1].map(index => ({ restaurantId: store._id,
      phoneNumberId, customerPhone: '559400000000' + index, customerName: 'Synthetic person',
      human: false, optedOut: false, lastIncomingAt: now, sessionStartedAt: now })));
    const service = () => new WhatsappService(models.WhatsappConnection, models.WhatsappConversation,
      models.WhatsappMessage, models.Restaurant, models.RestaurantSettings, {}, models.Order);
    const first = service(), second = service();
    const rid = String(store._id), cid = String(chats[0]._id), cid2 = String(chats[1]._id), requestId = randomUUID();
    return { first, second, rid, cid, cid2, requestId,
      read: id => models.WhatsappConversation.findById(id || cid).select('+automationRevision').lean(),
      rows: () => models.WhatsappMessage.find({ restaurantId: store._id, direction: 'OUT' }).lean(),
    };
  }

  test('replaying an accepted manual request does not undo a later return to automatic attendance', async () => {
    const f = await fixture();
    await f.first.reply(f.rid, f.cid, 'Olá, vou ajudar.', f.requestId);
    await f.first.mode(f.rid, f.cid, false);
    const before = await f.read();
    assert.equal(before.human, false);
    await f.second.reply(f.rid, f.cid, 'Olá, vou ajudar.', f.requestId);
    const after = await f.read();
    assert.equal(after.human, false, 'A retry must not reapply the old takeover after the operator resumed automation');
    assert.equal(after.automationRevision, before.automationRevision);
    assert.equal((await f.rows()).length, 1);
  });

  test('reusing the key with another conversation returns conflict before altering that conversation', async () => {
    const f = await fixture();
    await f.first.reply(f.rid, f.cid, 'Resposta para A.', f.requestId);
    const before = await f.read(f.cid2);
    await assert.rejects(f.second.reply(f.rid, f.cid2, 'Resposta para B.', f.requestId), error => error.getStatus?.() === 409);
    const after = await f.read(f.cid2);
    assert.equal(after.human, before.human);
    assert.equal(after.automationRevision, before.automationRevision);
    assert.equal((await f.rows()).length, 1);
  });

  test('reusing the key with changed text returns conflict without silently discarding the new text', async () => {
    const f = await fixture();
    await f.first.reply(f.rid, f.cid, 'O pedido está em preparo.', f.requestId);
    await f.first.mode(f.rid, f.cid, false);
    const before = await f.read();
    await assert.rejects(f.second.reply(f.rid, f.cid, 'O pedido saiu para entrega.', f.requestId), error => error.getStatus?.() === 409);
    const after = await f.read();
    assert.equal(after.human, false);
    assert.equal(after.automationRevision, before.automationRevision);
    const rows = await f.rows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].text, 'O pedido está em preparo.');
  });

  test('concurrent duplicate manual requests create one output and apply takeover once', async () => {
    const f = await fixture();
    const before = await f.read();
    await Promise.all([f.first.reply(f.rid, f.cid, 'Uma resposta.', f.requestId),
      f.second.reply(f.rid, f.cid, 'Uma resposta.', f.requestId)]);
    const after = await f.read();
    assert.equal(after.human, true);
    assert.equal(after.automationRevision, (before.automationRevision || 0) + 1);
    assert.equal((await f.rows()).length, 1);
  });

  test('a genuinely new manual request can take over again after automation resumes', async () => {
    const f = await fixture();
    await f.first.reply(f.rid, f.cid, 'Primeira resposta.', f.requestId);
    await f.first.mode(f.rid, f.cid, false);
    await f.second.reply(f.rid, f.cid, 'Nova resposta.', randomUUID());
    assert.equal((await f.read()).human, true);
    assert.equal((await f.rows()).length, 2);
  });

  test('concurrent conflicting payloads commit only the winning message and its conversation takeover', async () => {
    const f = await fixture();
    const results = await Promise.allSettled([
      f.first.reply(f.rid, f.cid, 'Mensagem A.', f.requestId),
      f.second.reply(f.rid, f.cid2, 'Mensagem B.', f.requestId),
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const rejected = results.find(result => result.status === 'rejected');
    assert.equal(rejected.reason.getStatus?.(), 409);
    const rows = await f.rows();
    assert.equal(rows.length, 1);
    const winner = String(rows[0].conversationId);
    const loser = winner === f.cid ? f.cid2 : f.cid;
    assert.equal((await f.read(winner)).human, true);
    assert.equal((await f.read(loser)).human, false);
    assert.equal((await f.read(loser)).automationRevision || 0, 0);
  });

  test('an outbox persistence error cannot pause automation without recording the manual message', async () => {
    const f = await fixture();
    const before = await f.read();
    const model = models.WhatsappMessage;
    const originalCreate = model.create, originalUpdate = model.updateOne;
    const key = `manual:${f.rid}:${f.requestId}`;
    const fail = () => { throw new Error('Synthetic outbox write failure'); };
    model.create = function (docs, ...args) {
      if ((Array.isArray(docs) ? docs : [docs]).some(row => row?.key === key)) return fail();
      return originalCreate.call(this, docs, ...args);
    };
    model.updateOne = function (filter, ...args) {
      if (filter?.key === key) return fail();
      return originalUpdate.call(this, filter, ...args);
    };
    try {
      await assert.rejects(f.first.reply(f.rid, f.cid, 'Mensagem que precisa persistir.', f.requestId), /Synthetic outbox write failure/);
    } finally { model.create = originalCreate; model.updateOne = originalUpdate; }
    const after = await f.read();
    assert.equal(after.human, false);
    assert.equal(after.automationRevision, before.automationRevision);
    assert.equal((await f.rows()).length, 0);
    await f.second.reply(f.rid, f.cid, 'Mensagem que precisa persistir.', f.requestId);
    assert.equal((await f.rows()).length, 1);
    assert.equal((await f.read()).human, true);
  });

  test('a failed takeover rolls back the message inserted earlier in the same transaction', async () => {
    const f = await fixture();
    const model = models.WhatsappConversation, original = model.updateOne;
    model.updateOne = function (filter, update, ...args) {
      if (String(filter?._id) === f.cid && update?.$set?.human === true) throw new Error('Synthetic takeover write failure');
      return original.call(this, filter, update, ...args);
    };
    try {
      await assert.rejects(f.first.reply(f.rid, f.cid, 'Mensagem atômica.', f.requestId), /Synthetic takeover write failure/);
    } finally { model.updateOne = original; }
    assert.equal((await f.read()).human, false);
    assert.equal((await f.rows()).length, 0);
    await f.second.reply(f.rid, f.cid, 'Mensagem atômica.', f.requestId);
    assert.equal((await f.rows()).length, 1);
    assert.equal((await f.read()).automationRevision, 1);
  });

  test('360 two operators cannot assume, reply to or resume the same active session concurrently', async () => {
    const f = await fixture();
    const actors = ['a'.repeat(24), 'b'.repeat(24)];
    const results = await Promise.allSettled(actors.map((actor, i) =>
      (i ? f.second : f.first).mode(f.rid, f.cid, true, actor)));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    const winner = actors[results.findIndex(r => r.status === 'fulfilled')];
    const loser = actors.find(id => id !== winner);
    const conflict = e => e.getStatus?.() === 409;
    await assert.rejects(f.second.mode(f.rid, f.cid, false, loser), conflict);
    await assert.rejects(f.second.reply(f.rid, f.cid, 'Concorrente', randomUUID(), loser), conflict);
    assert.equal((await f.rows()).length, 0);
    await f.first.reply(f.rid, f.cid, 'Atendimento', f.requestId, winner);
    const history = await f.second.history(f.rid, f.cid, loser);
    assert.equal(history.canReply, false);
    assert.equal(history.assignedElsewhere, true);
    assert.equal(history.needsOperator, false);
    assert.equal((await f.first.history(f.rid, f.cid, winner)).needsOperator, false);
    assert.equal(history.conversation.operatorId, undefined);
    await f.first.mode(f.rid, f.cid, false, winner);
    assert.equal((await f.read()).human, false);
    await f.second.mode(f.rid, f.cid, true, loser);
    await models.WhatsappConversation.updateOne({_id:f.cid}, {$set:{operatorUntil:new Date(0)}});
    const expired = await f.first.history(f.rid, f.cid, winner);
    assert.equal(expired.conversation.human, true);
    assert.equal(expired.assignedElsewhere, false);
    assert.equal(expired.needsOperator, true);
    assert.equal(expired.conversation.operatorUntil, undefined);
    await f.first.mode(f.rid, f.cid, true, winner);
    assert.equal((await f.rows()).length, 1);
  });

  test('360 simultaneous first replies have one owner and one durable output', async () => {
    const f = await fixture();
    const results = await Promise.allSettled([f.first, f.second].map((svc,i) =>
      svc.reply(f.rid, f.cid, 'Atendente ' + i, randomUUID(), String(i + 1).repeat(24))));
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(results.find(r=>r.status==='rejected').reason.getStatus(),409);
    assert.equal((await f.rows()).length,1);
    assert.equal((await f.read()).human,true);
  });
});
