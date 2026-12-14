const { test } = require('node:test');
const assert = require('node:assert/strict');
const { decodeMerchantStatus } = require('../dist/restaurants/ifood-merchant-status');
test('merchant status preserves channel availability and excludes arbitrary payload', () => {
  assert.deepEqual(decodeMerchantStatus([{ operation: 'DELIVERY', salesChannel: 'IFOOD', available: true, state: 'OK', secret: 'never' }]),
    [{ operation: 'DELIVERY', salesChannel: 'IFOOD', available: true, state: 'OK', validations: [] }]);
  assert.equal(decodeMerchantStatus([{ operation: 'DELIVERY', salesChannel: 'IFOOD', available: false, state: 'CLOSED' }])[0].available, false);
});
test('unknown or incomplete status never becomes open', () => {
  for (const input of [null, [], {}, [{ available: true }], [{ operation: 'DELIVERY', salesChannel: 'IFOOD', available: true, state: 'UNKNOWN' }]]) {
    assert.equal(decodeMerchantStatus(input), null);
  }
});
