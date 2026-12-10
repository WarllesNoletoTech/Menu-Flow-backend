const test = require('node:test');
const assert = require('node:assert/strict');
const { ProviderLimiter, ProviderControlError, controlledResponsesRequest, retryAfterMilliseconds } = require('../dist/whatsapp/whatsapp-provider-control');
const { safeAiFailure } = require('../dist/whatsapp/whatsapp-ai.provider');
const { WhatsappMetrics } = require('../dist/whatsapp/whatsapp-observability');
const { modelCost, AI_MODELS } = require('../dist/whatsapp/whatsapp-ai-routing');

test('provider admission caps global/tenant work and rotates to a quiet tenant', async () => {
  const limiter = new ProviderLimiter(2, 1, 10), signal = new AbortController().signal;
  const first = await limiter.acquire('busy', signal), second = await limiter.acquire('other', signal);
  const order = [];
  const busy = limiter.acquire('busy', signal).then(release => { order.push('busy'); return release; });
  const quiet = limiter.acquire('quiet', signal).then(release => { order.push('quiet'); return release; });
  assert.deepEqual(limiter.snapshot(), { active: 2, pending: 2, activeTenants: 2, maximum: 2, perTenant: 1, maxPending: 10 });
  second(); const quietRelease = await quiet; assert.deepEqual(order, ['quiet']);
  first(); const busyRelease = await busy; assert.deepEqual(order, ['quiet', 'busy']);
  quietRelease(); busyRelease(); busyRelease();
  assert.equal(limiter.snapshot().active, 0); assert.equal(limiter.snapshot().activeTenants, 0);
});

test('provider queue overload and canceled waiters free capacity without executing work', async () => {
  const limiter = new ProviderLimiter(1, 1, 1), signal = new AbortController().signal, canceled = new AbortController();
  const release = await limiter.acquire('a', signal);
  const pending = limiter.acquire('b', canceled.signal);
  await assert.rejects(limiter.acquire('c', signal), { code: 'provider_overloaded' });
  canceled.abort(new DOMException('canceled', 'AbortError'));
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(limiter.snapshot().pending, 0);
  release(); const next = await limiter.acquire('c', signal); next(); assert.equal(limiter.snapshot().active, 0);
});

test('provider control honors Retry-After without hidden retries or leaking keys', async () => {
  let calls = 0;
  const fetcher = async () => { calls++; return new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded' } }), { status: 429, headers: { 'retry-after': '120' } }); };
  await controlledResponsesRequest('model', 'private-test-key', {}, fetcher, 1000, { tenantKey: 'a' });
  await assert.rejects(controlledResponsesRequest('model', 'private-test-key', {}, fetcher, 1000, { tenantKey: 'b' }), error => {
    assert.ok(error instanceof ProviderControlError); assert.ok(error.retryAfterMs > 110000);
    assert.deepEqual(safeAiFailure(error), { code: 'provider_cooldown' });
    assert.ok(!JSON.stringify(error).includes('private-test-key')); return true;
  });
  assert.equal(calls, 1);
  await controlledResponsesRequest('other-model', 'private-test-key', {}, fetcher, 1000, { tenantKey: 'b' }); assert.equal(calls, 2);
});

test('concurrent successful response cannot erase an active 429 cooldown', async () => {
  let unblock;
  const wait = new Promise(resolve => { unblock = resolve; }); let calls = 0;
  const fetcher = async () => { const call = ++calls; if (call === 1) { await wait; return Response.json({ status: 'completed' }); } return new Response('{}', { status: 429, headers: { 'retry-after': '60' } }); };
  const slowSuccess = controlledResponsesRequest('m', 'test-key', {}, fetcher, 1000, { tenantKey: 'a' });
  await new Promise(resolve => setImmediate(resolve));
  await controlledResponsesRequest('m', 'test-key', {}, fetcher, 1000, { tenantKey: 'b' });
  unblock(); await slowSuccess;
  await assert.rejects(controlledResponsesRequest('m', 'test-key', {}, fetcher, 1000), { code: 'provider_cooldown' }); assert.equal(calls, 2);
});

test('provider control releases the slot on network failure and obeys external cancellation', async () => {
  const { providerConcurrencySnapshot } = require('../dist/whatsapp/whatsapp-provider-control');
  const before = providerConcurrencySnapshot().active;
  await assert.rejects(controlledResponsesRequest('m', 'test-key', {}, async () => { throw new Error('network'); }, 1000), /network/);
  assert.equal(providerConcurrencySnapshot().active, before);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(controlledResponsesRequest('m', 'test-key', {}, async () => { assert.fail('must not send'); }, 1000, { signal: controller.signal }), { name: 'AbortError' });
});

test('Retry-After accepts seconds and HTTP dates, never clamps long valid delays', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  assert.equal(retryAfterMilliseconds('120'), 120000);
  assert.equal(retryAfterMilliseconds('0.5'), 500);
  assert.equal(retryAfterMilliseconds('Thu, 10 Dec 2026 12:02:00 GMT', now), 120000);
  for (const invalid of [null, '', '-1', 'unknown', 'Infinity']) assert.equal(retryAfterMilliseconds(invalid, now), undefined);
});

test('diagnostic samples are bounded and ignore invalid samples and arbitrary labels', () => {
  const metrics = new WhatsappMetrics(3);
  [1, 2, 3, 4, 5].forEach(value => metrics.observe('model', value));
  metrics.observe('model', NaN); metrics.observe('model', -1); metrics.observe('customer-phone', 10);
  metrics.increment('incoming', 2); metrics.increment('private text', 3);
  const snapshot = metrics.snapshot();
  assert.deepEqual(snapshot.timingsMs.model, { measured: 5, retained: 3, mean: 4, median: 4, p95: 5, p99: 5, max: 5 });
  assert.equal(snapshot.counters.incoming, 2); assert.ok(!JSON.stringify(snapshot).includes('private text'));
  assert.equal(Object.keys(snapshot.timingsMs).length, 1);
});

test('configured tariff overrides only that model and incomplete rates remain unknown', () => {
  const env = { WHATSAPP_AI_MODEL: AI_MODELS.luna, WHATSAPP_AI_INPUT_USD_PER_MILLION: '1', WHATSAPP_AI_OUTPUT_USD_PER_MILLION: '5', WHATSAPP_AI_USD_BRL: '5.5' };
  assert.ok(Math.abs(modelCost(AI_MODELS.luna, 2000, 200, env) - .0165) < 1e-10);
  assert.ok(Math.abs(modelCost(AI_MODELS.sol, 2000, 200, env) - .033) < 1e-10);
  assert.equal(modelCost(AI_MODELS.luna, 2000, 200, { ...env, WHATSAPP_AI_OUTPUT_USD_PER_MILLION: '' }), null);
  assert.equal(modelCost(AI_MODELS.luna, 2000, 200, { ...env, WHATSAPP_AI_INPUT_USD_PER_MILLION: '-1' }), null);
});
