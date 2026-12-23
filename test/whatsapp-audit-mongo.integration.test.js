// Explicit gate: only a disposable MongoDB supplied for this audit is used.
// These tests are NOT replaced by mocks when MongoDB is unavailable.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const uri = process.env.WHATSAPP_AUDIT_TEST_MONGODB_URI;

test('IA360 MongoDB: unique inbox, atomic leases/revisions and retention migration', {
  skip: !uri && 'Set WHATSAPP_AUDIT_TEST_MONGODB_URI to a disposable MongoDB; no simulated pass.', timeout: 45000,
}, async t => {
  const mongoose = require('mongoose');
  const { WhatsappConnectionSchema, WhatsappConversationSchema, WhatsappMessageSchema } = require('../dist/whatsapp/whatsapp.schemas');
  const { aiTurnWriteFilter } = require('../dist/whatsapp/whatsapp-ai-turn-guard');
  const name = 'ia360_audit_test_' + randomUUID().replaceAll('-', '');
  const db = await mongoose.createConnection(uri, { dbName: name, serverSelectionTimeoutMS: 5000 }).asPromise();
  const connections = db.model('WhatsappConnection', WhatsappConnectionSchema);
  const conversations = db.model('WhatsappConversation', WhatsappConversationSchema);
  const messages = db.model('WhatsappMessage', WhatsappMessageSchema);
  try {
    await Promise.all([connections.init(), conversations.init(), messages.init()]);
    const rid = new mongoose.Types.ObjectId(), other = new mongoose.Types.ObjectId();
    const c = await conversations.create({ restaurantId: rid, phoneNumberId: '1234567', customerPhone: '5511999999999', aiTurnOwner: 'worker-a', aiTurnExpiresAt: new Date(Date.now() + 60000), aiStateRevision: 0, automationRevision: 0 });
    await t.test('20 duplicate deliveries produce exactly one persisted input', async () => {
      const row = { restaurantId: rid, conversationId: c._id, key: 'in:test:unique', direction: 'IN', text: 'quero um produto', status: 'pending' };
      const outcomes = await Promise.allSettled(Array.from({ length: 20 }, () => messages.create(row)));
      assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
      assert.ok(outcomes.filter(result => result.status === 'rejected').every(result => result.reason.code === 11000));
      assert.equal(await messages.countDocuments({ key: row.key }), 1);
    });
    await t.test('20 workers compete for one lease and a stale owner cannot release it', async () => {
      await connections.create({ restaurantId: rid, phoneNumberId: '1234567', verifiedAt: new Date() });
      const leases = await Promise.all(Array.from({ length: 20 }, (_, i) => connections.findOneAndUpdate({ restaurantId: rid, $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: new Date() } }] }, { $set: { leaseOwner: 'owner-' + i, leaseUntil: new Date(Date.now() + 60000) } }, { new: true }).select('+leaseOwner').lean()));
      assert.equal(leases.filter(Boolean).length, 1);
      assert.equal((await connections.updateOne({ restaurantId: rid, leaseOwner: 'stale-owner' }, { $unset: { leaseUntil: 1, leaseOwner: 1 } })).matchedCount, 0);
    });
    await t.test('revision CAS accepts one mutation and rejects stale/foreign/taken-over turns', async () => {
      const guard = { aiTurnOwner: 'worker-a', aiTurnExpiresAt: new Date(Date.now() + 60000), aiStateRevision: 0, automationRevision: 0 };
      const writes = await Promise.all(Array.from({ length: 20 }, (_, i) => conversations.updateOne({ _id: c._id, restaurantId: rid, ...aiTurnWriteFilter(guard, true) }, { $set: { aiDraft: { items: [], marker: i } }, $inc: { aiStateRevision: 1 } })));
      assert.equal(writes.reduce((sum, write) => sum + write.matchedCount, 0), 1);
      assert.equal((await conversations.updateOne({ _id: c._id, restaurantId: other, ...aiTurnWriteFilter({ ...guard, aiStateRevision: 1 }, true) }, { $unset: { aiDraft: 1 } })).matchedCount, 0);
      await conversations.updateOne({ _id: c._id }, { $inc: { automationRevision: 1 }, $set: { human: true } });
      assert.equal((await conversations.updateOne({ _id: c._id, restaurantId: rid, ...aiTurnWriteFilter({ ...guard, aiStateRevision: 1 }, true) }, { $unset: { aiDraft: 1 } })).matchedCount, 0);
    });
    await t.test('retention dry run leaves legacy TTL intact; apply preserves pending/unknown', async () => {
      await messages.collection.createIndex({ createdAt: 1 }, { name: 'createdAt_1', expireAfterSeconds: 2592000 });
      await messages.create([
        { restaurantId: rid, conversationId: c._id, key: 'out:test:sent', direction: 'OUT', text: 'enviada', status: 'sent' },
        { restaurantId: rid, conversationId: c._id, key: 'out:test:unknown', direction: 'OUT', text: 'conferir', status: 'unknown' },
      ]);
      const queryAt = uri.indexOf('?'), serverUri = queryAt < 0 ? uri : uri.slice(0, queryAt);
      const pathAt = serverUri.indexOf('/', serverUri.indexOf('://') + 3);
      const isolatedUri = (pathAt < 0 ? serverUri : serverUri.slice(0, pathAt)) + '/' + name + (queryAt < 0 ? '' : uri.slice(queryAt));
      const script = path.resolve(__dirname, '../dist/scripts/migrate-whatsapp-retention.js');
      const run = args => promisify(execFile)(process.execPath, [script, ...args], { env: { ...process.env, MONGODB_URI: isolatedUri }, timeout: 15000 });
      const dry = JSON.parse((await run([])).stdout); assert.equal(dry.mode, 'dry-run');
      assert.ok((await messages.collection.indexes()).some(index => index.name === 'createdAt_1'));
      const applied = JSON.parse((await run(['--apply'])).stdout); assert.equal(applied.mode, 'apply');
      const indexes = await messages.collection.indexes();
      assert.ok(!indexes.some(index => index.name === 'createdAt_1'));
      assert.equal(indexes.find(index => index.name === 'whatsapp_completed_retention').expireAfterSeconds, 0);
      assert.equal(await messages.countDocuments({ status: { $in: ['pending', 'unknown'] }, retentionExpiresAt: { $exists: true } }), 0);
      assert.equal(await messages.countDocuments({ status: 'sent', retentionExpiresAt: { $gt: new Date() } }), 1);
    });
    await t.test('delivery receipts preserve tenant isolation and clear uncertainty upon confirmation', async () => {
      const { WhatsappService } = require('../dist/whatsapp/whatsapp.service');
      const service = new WhatsappService(connections, conversations, messages, {}, {}, {});
      const address = { phoneNumberId: '1234568', customerPhone: c.customerPhone, restaurantId: other };
      const otherChat = await conversations.create(address);
      await connections.create({ restaurantId: other, phoneNumberId: address.phoneNumberId, wabaId: '900001', verifiedAt: new Date() });
      const metaId = 'synthetic-shared-receipt';
      const [inbound, outbound, elsewhere] = await messages.create([
        { restaurantId: other, conversationId: otherChat._id, key: 'in:receipt', direction: 'IN', text: 'pedido', metaId, status: 'pending' },
        { restaurantId: other, conversationId: otherChat._id, key: 'out:receipt', direction: 'OUT', text: 'resposta', metaId, status: 'unknown', error: 'Envio interrompido.' },
        { restaurantId: rid, conversationId: c._id, key: 'out:receipt-elsewhere', direction: 'OUT', text: 'outra loja', metaId, status: 'unknown' },
      ]);
      const receipt = (id, status) => service.receive({ object: 'whatsapp_business_account', entry: [{ id, changes: [{
        field: 'messages', value: { metadata: { phone_number_id: address.phoneNumberId }, statuses: [{ id: metaId, status }] },
      }] }] });
      await receipt('900002', 'read');
      assert.equal((await messages.findById(outbound._id)).status, 'unknown');
      await receipt('900001', 'delivered');
      await receipt('900001', 'read');
      await receipt('900001', 'sent');
      const delivered = await messages.findById(outbound._id).select('+retentionExpiresAt').lean();
      assert.equal(delivered.status, 'read');
      assert.equal(delivered.error, undefined);
      assert.ok(delivered.retentionExpiresAt > new Date());
      assert.equal((await messages.findById(inbound._id)).status, 'pending');
      assert.equal((await messages.findById(elsewhere._id)).status, 'unknown');
    });
  } finally { await db.dropDatabase(); await db.close(); }
});
