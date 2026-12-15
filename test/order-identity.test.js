const test = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const { BadRequestException } = require('@nestjs/common');
const { OrdersService } = require('../dist/orders/orders.service');

function serviceWithOrderModel(orders) {
  return new OrdersService(orders, {}, {}, {}, {}, {}, {}, {}, {}, {});
}

test('restaurant and customer listings query canonical ObjectIds', async () => {
  const restaurantId = new Types.ObjectId().toHexString();
  const customerId = new Types.ObjectId().toHexString();
  const filters = [];
  const orders = {
    find(filter) {
      filters.push(filter);
      const query = { select: fields => {assert.match(fields,/\+deliveryCode/);assert.doesNotMatch(fields,/idempotencyKey|phone|password|Fingerprint/);return query}, sort: () => query, limit: () => query, populate: () => query, lean: async () => [] };
      return query;
    },
  };
  const service = serviceWithOrderModel(orders);

  await service.list(restaurantId);
  assert.ok(filters.length > 0);
  for (const filter of filters) {
    assert.ok(filter.restaurantId instanceof Types.ObjectId);
    assert.equal(filter.restaurantId.toHexString(), restaurantId);
  }
  filters.length = 0;
  await service.forCustomer(customerId);
  assert.ok(filters.length > 0);
  for (const filter of filters) {
    assert.ok(filter.customerId instanceof Types.ObjectId);
    assert.equal(filter.customerId.toHexString(), customerId);
  }
});

test('listing rejects malformed tenant and account identifiers before querying', async () => {
  const service = serviceWithOrderModel({ find: () => assert.fail('database must not be queried') });
  await assert.rejects(() => service.list('invalid'), BadRequestException);
  assert.throws(() => service.forCustomer('invalid'), BadRequestException);
});
