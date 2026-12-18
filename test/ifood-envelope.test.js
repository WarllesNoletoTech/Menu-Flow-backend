const test = require('node:test');
const assert = require('node:assert/strict');
const { BadRequestException } = require('@nestjs/common');
const { consumeEnvelope } = require('../dist/restaurants/ifood-envelope');

test('a failing member does not stop the members after it from being accepted', async () => {
  const seen = [];
  const accept = async (event) => {
    seen.push(event.id);
    if (event.id === 'bad') throw new BadRequestException();
  };
  await assert.rejects(consumeEnvelope([{ id: 'a' }, { id: 'bad' }, { id: 'c' }], accept), BadRequestException);
  assert.deepEqual(seen, ['a', 'bad', 'c']);
});

test('the first failure of the batch is the one reported', async () => {
  const first = new Error('first'), second = new Error('second');
  const accept = async (event) => { if (event.error) throw event.error; };
  await assert.rejects(consumeEnvelope({ events: [{ error: first }, { error: second }] }, accept), error => error === first);
});

test('a clean batch still returns nothing and a presence batch merges merchants', async () => {
  assert.equal(await consumeEnvelope([{ id: 'a' }, { id: 'b' }], async () => undefined), undefined);
  const merged = await consumeEnvelope({ events: [{ ids: ['m1'] }, { ids: ['m2', 'm1'] }] },
    async (event) => ({ merchantIds: event.ids }));
  assert.deepEqual(merged, { merchantIds: ['m1', 'm2'] });
});

test('empty or malformed envelopes are rejected and a single event passes straight through', async () => {
  await assert.rejects(consumeEnvelope([], async () => undefined), BadRequestException);
  await assert.rejects(consumeEnvelope({ events: 'x' }, async () => undefined), BadRequestException);
  assert.deepEqual(await consumeEnvelope({ id: 'single' }, async (event) => event), { id: 'single' });
});
