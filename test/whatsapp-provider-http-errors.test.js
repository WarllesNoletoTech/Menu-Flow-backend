const test = require('node:test');
const assert = require('node:assert/strict');
const { controlledResponsesRequest, ProviderControlError, providerConcurrencySnapshot } = require('../dist/whatsapp/whatsapp-provider-control');

function errorTransport(status, mode = 'pending') {
  let calls = 0;
  const fetcher = async (_url, options) => {
    calls++;
    if (calls > 1) return Response.json({ status: 'completed' });
    const stream = new ReadableStream({ start(controller) {
      if (mode === 'broken') controller.error(new Error('synthetic_body_interrupted'));
      else if (options.signal.aborted) controller.error(options.signal.reason);
      else options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true });
    } });
    return new Response(stream, { status, headers: { 'retry-after': '120' } });
  };
  return { fetcher, get calls() { return calls; } };
}

test('429 headers persist cooldown even when the body times out; the next request makes no HTTP attempt', async () => {
  const transport = errorTransport(429), stored = [];
  const pauses = { blockedUntil: async () => 0, extend: async (bucket, until) => { stored.push({ bucket, until }); } };
  const keepAlive = setInterval(() => {}, 1000);
  const before = Date.now();
  try {
    await assert.rejects(controlledResponsesRequest('audit-429', 'synthetic-key', {}, transport.fetcher, 30, { tenantKey: 'a', pauses }), { name: 'TimeoutError' });
    assert.equal(stored.length, 1);
    assert.ok(stored[0].until >= before + 120000);
    await assert.rejects(controlledResponsesRequest('audit-429', 'synthetic-key', {}, transport.fetcher, 300, { tenantKey: 'b' }), error => error instanceof ProviderControlError && error.code === 'provider_cooldown' && error.retryAfterMs > 0);
    assert.equal(transport.calls, 1);
    assert.equal(providerConcurrencySnapshot().active, 0);
    assert.equal(providerConcurrencySnapshot().pending, 0);
  } finally { clearInterval(keepAlive); }
});

test('caller cancellation after 503 headers preserves the observed cooldown and releases capacity', async () => {
  const transport = errorTransport(503), caller = new AbortController();
  const reason = new Error('synthetic_turn_superseded');
  const pauses = { blockedUntil: async () => 0, extend: async () => { caller.abort(reason); } };
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await assert.rejects(controlledResponsesRequest('audit-503', 'synthetic-key', {}, transport.fetcher, 300, { tenantKey: 'a', pauses, signal: caller.signal }), error => error === reason);
    await assert.rejects(controlledResponsesRequest('audit-503', 'synthetic-key', {}, transport.fetcher, 300, { tenantKey: 'b' }), { code: 'provider_cooldown' });
    assert.equal(transport.calls, 1);
    assert.equal(providerConcurrencySnapshot().active, 0);
  } finally { clearInterval(keepAlive); }
});

test('a broken 429 JSON body retains status and cooldown without an automatic retry', async () => {
  const transport = errorTransport(429, 'broken');
  const result = await controlledResponsesRequest('audit-broken', 'synthetic-key', {}, transport.fetcher, 300, { tenantKey: 'a' });
  assert.equal(result.response.status, 429);
  assert.equal(result.data, null);
  await assert.rejects(controlledResponsesRequest('audit-broken', 'synthetic-key', {}, transport.fetcher, 300, { tenantKey: 'a' }), { code: 'provider_cooldown' });
  assert.equal(transport.calls, 1);
});
