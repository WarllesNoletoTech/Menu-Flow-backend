const { test } = require('node:test');
const assert = require('node:assert/strict');
const { OptionalIndexReadiness } = require('../dist/common/optional-index-readiness');

test('startup starts optional index creation without waiting for MongoDB', async () => {
  let finish, calls = 0;
  const gate = new OptionalIndexReadiness(() => {
    calls++; return new Promise(resolve => { finish = resolve; });
  }, () => {});
  assert.equal(gate.start(), undefined);
  gate.start();
  assert.equal(await gate.wait(10), false);
  assert.equal(calls, 1);
  assert.equal(gate.ready, false);
  finish();
  assert.equal(await gate.wait(), true);
  assert.equal(gate.ready, true);
});
test('failed index creation fails closed and retries only after cooldown', async () => {
  let calls = 0, clock = 0, failures = 0;
  const gate = new OptionalIndexReadiness(async () => {
    if (++calls === 1) throw new Error('index failed');
  }, () => { failures++; }, 100, () => clock);
  assert.equal(await gate.wait(), false);
  assert.equal(gate.ready, false);
  assert.equal(await gate.wait(), false);
  assert.equal(calls, 1);
  assert.equal(failures, 1);
  clock = 100;
  assert.equal(await gate.wait(), true);
  assert.equal(calls, 2);
});
test('concurrent callers share a successful initialization', async () => {
  let calls = 0;
  const gate = new OptionalIndexReadiness(async () => { calls++; }, () => {});
  assert.deepEqual(await Promise.all([gate.wait(), gate.wait(), gate.wait()]), [true, true, true]);
  assert.equal(calls, 1);
});
