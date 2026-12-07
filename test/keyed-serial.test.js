const test = require('node:test');
const assert = require('node:assert/strict');
const { KeyedSerial } = require('../dist/common/keyed-serial');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('competing admissions for one tenant never exceed its cap in one process', async () => {
  const gate = new KeyedSerial(); let used = 0;
  const results = await Promise.all(Array.from({length: 30}, () => gate.run('store-A', async () => {
    const count = used; await delay(1);
    if (count >= 3) return false;
    used++; return true;
  })));
  assert.equal(used, 3); assert.equal(results.filter(Boolean).length, 3);
});
test('separate tenants proceed independently', async () => {
  const gate = new KeyedSerial(); let release;
  const wait = new Promise(resolve => { release = resolve; });
  const a = gate.run('A', () => wait);
  try { assert.equal(await gate.run('B', async () => 42), 42); }
  finally { release(); await a; }
});
test('an exception releases the admission queue', async () => {
  const gate = new KeyedSerial();
  const a = gate.run('A', async () => { throw Error('db unavailable'); });
  const b = gate.run('A', async () => 'next');
  await assert.rejects(a, /db unavailable/); assert.equal(await b, 'next');
  assert.equal(await gate.run('A', async () => 'later'), 'later');
});
