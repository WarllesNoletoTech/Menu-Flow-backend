const test = require('node:test');
const assert = require('node:assert/strict');
const { WhatsappDiagnosticsService, WhatsappDiagnosticsController } = require('../dist/whatsapp/whatsapp-diagnostics');

test('operational diagnostics coalesces concurrent Mongo reads and bounds each query', async () => {
  let aggregates = 0, counts = 0;
  const messages = { aggregate(pipeline) { aggregates++; return { option: async options => {
    assert.equal(options.maxTimeMS, 1500); await new Promise(resolve => setTimeout(resolve, 5));
    if (pipeline.some(stage => stage.$count)) return [{ count: 2 }];
    return [{ _id: { direction: 'IN', status: 'pending' }, count: 5, oldestAt: new Date(Date.now() - 1000) }];
  } }; } };
  const connections = { countDocuments(filter) { counts++; assert.ok(filter.leaseUntil.$gt instanceof Date); return { maxTimeMS: async value => { assert.equal(value, 1500); return 1; } }; } };
  const service = new WhatsappDiagnosticsService(messages, connections);
  const results = await Promise.all(Array.from({ length: 20 }, () => service.snapshot()));
  assert.equal(aggregates, 2); assert.equal(counts, 1);
  await service.snapshot(); assert.equal(aggregates, 2);
  for (const result of results) {
    assert.equal(result.queue.available, true); assert.equal(result.queue.tenantsWithPendingMessages, 2);
    assert.equal(result.queue.activeTenantLeases, 1); assert.equal(result.queue.states[0].count, 5);
    assert.ok(result.queue.states[0].oldestAgeMs >= 900);
    assert.equal(result.scope, 'process_since_start');
  }
});

test('database failure produces an explicit unavailable snapshot without leaking diagnostics', async () => {
  const service = new WhatsappDiagnosticsService({ aggregate: () => ({ option: async () => { throw new Error('mongodb://private:user@host customer-phone'); } }) }, { countDocuments: () => ({ maxTimeMS: async () => 0 }) });
  const result = await service.snapshot();
  assert.equal(result.queue.available, false); assert.equal(result.queue.reason, 'queue_snapshot_unavailable');
  assert.doesNotMatch(JSON.stringify(result), /private:user|customer-phone/);
});

test('diagnostics HTTP endpoint rejects anonymous and merchant access with real JWT/role guards', async () => {
  const { Test } = require('@nestjs/testing');
  const { JwtModule, JwtService } = require('@nestjs/jwt');
  const { getModelToken } = require('@nestjs/mongoose');
  const { Restaurant, User } = require('../dist/common/schemas');
  const adminId = '111111111111111111111111', merchantId = '222222222222222222222222', restaurantId = '333333333333333333333333';
  let snapshots = 0;
  const users = { findOne: filter => ({ select: () => ({ lean: async () => filter._id === adminId ? {} : filter._id === merchantId ? { restaurantId } : null }) }) };
  const module = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: 'diagnostics-local-test-only' })],
    controllers: [WhatsappDiagnosticsController],
    providers: [
      { provide: WhatsappDiagnosticsService, useValue: { snapshot: async () => { snapshots++; return { scope: 'process_since_start', queue: { available: true } }; } } },
      { provide: getModelToken(User.name), useValue: users },
      { provide: getModelToken(Restaurant.name), useValue: { exists: async filter => filter._id === restaurantId } },
    ],
  }).compile();
  const app = module.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  try {
    const url = (await app.getUrl()) + '/whatsapp/admin/ai-operations';
    const jwt = app.get(JwtService);
    assert.equal((await fetch(url)).status, 401);
    const merchant = jwt.sign({ sub: merchantId, role: 'RESTAURANT_ADMIN', restaurantId });
    assert.equal((await fetch(url, { headers: { Authorization: 'Bearer ' + merchant } })).status, 403);
    const admin = jwt.sign({ sub: adminId, role: 'SUPER_ADMIN' });
    const response = await fetch(url, { headers: { Authorization: 'Bearer ' + admin } });
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store, private');
    assert.equal((await response.json()).queue.available, true); assert.equal(snapshots, 1);
  } finally { await app.close(); }
});
