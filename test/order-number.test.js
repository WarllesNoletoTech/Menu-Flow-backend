const test = require('node:test');
const assert = require('node:assert/strict');
const { nextOrderNumber } = require('../dist/orders/order-number');

test('new order numbers are padded, atomic and do not wrap after 9999', async () => {
  let sequence = 0;
  const counter = { findOneAndUpdate: async (filter, update, options) => {
    assert.deepEqual(filter, { _id: 'orders' });
    assert.deepEqual(update, { $inc: { sequence: 1 } });
    assert.deepEqual(options, { upsert: true, returnDocument: 'after', includeResultMetadata: false });
    return { sequence: ++sequence };
  } };
  assert.equal(await nextOrderNumber(counter), 'Menu-0001');
  const values = await Promise.all(Array.from({ length: 100 }, () => nextOrderNumber(counter)));
  assert.equal(new Set(values).size, 100);
  assert.equal(values.at(-1), 'Menu-0101');
  sequence = 9998;
  assert.equal(await nextOrderNumber(counter), 'Menu-9999');
  assert.equal(await nextOrderNumber(counter), 'Menu-10000');
});
test('retry only duplicate-key race during first counter creation', async () => {
  let calls = 0;
  const counter = { findOneAndUpdate: async () => { if (++calls === 1) throw Object.assign(new Error('duplicate'), { code: 11000 }); return { sequence: 2 }; } };
  assert.equal(await nextOrderNumber(counter), 'Menu-0002');
  assert.equal(calls, 2);
  await assert.rejects(nextOrderNumber({ findOneAndUpdate: async () => { throw new Error('db offline'); } }), /db offline/);
});
test('invalid counter result is not accepted', async () => {
  for (const row of [null, { sequence: -1 }, { sequence: 1.5 }, { sequence: NaN }]) {
    await assert.rejects(nextOrderNumber({ findOneAndUpdate: async () => row }), /Contador de pedidos inválido/);
  }
});
