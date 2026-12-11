const test = require('node:test');
const assert = require('node:assert/strict');
const { ProviderLimiter, controlledResponsesRequest, providerConcurrencySnapshot } = require('../dist/whatsapp/whatsapp-provider-control');

const signal = () => new AbortController().signal;

test('two busy tenants cannot alternate ahead of a quiet third tenant', async () => {
  const limiter = new ProviderLimiter(2, 2, 96);
  const a = await limiter.acquire('A', signal());
  const b = await limiter.acquire('B', signal());
  const order = [], requests = [];
  for (const tenant of ['A', 'B']) {
    for (let index = 0; index < 8; index++) {
      requests.push(limiter.acquire(tenant, signal()).then(release => {
        order.push(`${tenant}${index}`);
        release();
      }));
    }
  }
  requests.push(limiter.acquire('QUIET', signal()).then(release => {
    order.push('QUIET');
    release();
  }));
  a(); b();
  await Promise.all(requests);
  assert.deepEqual(order.slice(0, 3), ['A0', 'B0', 'QUIET']);
  for (const tenant of ['A', 'B']) {
    assert.deepEqual(order.filter(value => value.startsWith(tenant)), Array.from({ length: 8 }, (_, index) => `${tenant}${index}`));
  }
  assert.equal(limiter.snapshot().active, 0);
  assert.equal(limiter.snapshot().pending, 0);
});

test('all eligible tenants receive a turn while older tenant requests remain FIFO', async () => {
  const limiter = new ProviderLimiter(1, 1, 32);
  const hold = await limiter.acquire('holder', signal());
  const order = [], requests = [];
  for (const tenant of ['A', 'B', 'C', 'D']) {
    for (let index = 0; index < 3; index++) {
      requests.push(limiter.acquire(tenant, signal()).then(release => {
        order.push(`${tenant}${index}`);
        release();
      }));
    }
  }
  hold();
  await Promise.all(requests);
  assert.deepEqual(order, ['A0', 'B0', 'C0', 'D0', 'A1', 'B1', 'C1', 'D1', 'A2', 'B2', 'C2', 'D2']);
});

test('aborting a tenant last waiter frees its queue place and cannot strand another tenant', async () => {
  const limiter = new ProviderLimiter(2, 1, 1);
  const hold = await limiter.acquire('busy', signal());
  const controller = new AbortController();
  const canceled = assert.rejects(limiter.acquire('busy', controller.signal), { name: 'AbortError' });
  controller.abort();
  await canceled;
  const queued = limiter.acquire('busy', signal());
  const quiet = await limiter.acquire('quiet', signal());
  assert.equal(limiter.snapshot().active, 2);
  assert.equal(limiter.snapshot().pending, 1);
  quiet(); hold();
  const resumed = await queued;
  resumed();
  assert.equal(limiter.snapshot().active, 0);
  assert.equal(limiter.snapshot().pending, 0);
});

test('canceling the first request keeps a tenant remaining requests in FIFO order', async () => {
  const limiter = new ProviderLimiter(1, 1, 8);
  const hold = await limiter.acquire('holder', signal());
  const aborted = new AbortController();
  const canceled = assert.rejects(limiter.acquire('A', aborted.signal), { name: 'AbortError' });
  const order = [];
  const a1 = limiter.acquire('A', signal()).then(release => { order.push('A1'); release(); });
  const a2 = limiter.acquire('A', signal()).then(release => { order.push('A2'); release(); });
  const b = limiter.acquire('B', signal()).then(release => { order.push('B'); release(); });
  aborted.abort();
  await canceled;
  hold();
  await Promise.all([a1, a2, b]);
  assert.deepEqual(order, ['A1', 'B', 'A2']);
  assert.equal(limiter.snapshot().activeTenants, 0);
});


test('an already-cancelled caller never enters admission or consumes queue capacity', () => {
  const limiter = new ProviderLimiter(1, 1, 1);
  const controller = new AbortController();
  controller.abort();
  assert.throws(() => limiter.acquire('cancelled', controller.signal), { name: 'AbortError' });
  assert.equal(limiter.snapshot().active, 0);
  assert.equal(limiter.snapshot().pending, 0);
});

test('cancellation immediately after admission releases the slot before any HTTP attempt', async () => {
  const controller = new AbortController();
  const before = providerConcurrencySnapshot();
  let calls = 0;
  const request = controlledResponsesRequest('fairness-test-model', 'not-a-real-key', {}, async () => {
    calls++;
    return Response.json({ status: 'completed' });
  }, 1000, { tenantKey: 'cancelled-after-admission', signal: controller.signal });
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  assert.equal(calls, 0);
  assert.equal(providerConcurrencySnapshot().active, before.active);
  assert.equal(providerConcurrencySnapshot().pending, before.pending);
});
