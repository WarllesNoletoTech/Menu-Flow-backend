const test = require('node:test');
const assert = require('node:assert/strict');
const { BadRequestException } = require('@nestjs/common');
const { Types } = require('mongoose');
const { RestaurantsService } = require('../dist/restaurants/restaurants.service');

const week = () => Array.from({ length: 7 }, (_, dayOfWeek) => ({ dayOfWeek, isOpen: false, periods: [] }));
const query = (value) => ({ select() { return this; }, lean: async () => value });

function harness(existing = null, legacy = null) {
  const restaurantId = new Types.ObjectId().toHexString();
  const stored = existing;
  const calls = { creates: 0, saves: 0, audits: 0, legacyUpdates: 0 };
  const settings = {
    collection: {
      findOne: async () => legacy,
      updateOne: async () => { calls.legacyUpdates += 1; },
    },
    findOne: async () => stored,
    findById: async () => legacy ? document(legacy.openingHours || [], calls) : null,
    create: async ({ openingHours }) => { calls.creates += 1; return document(openingHours, calls); },
  };
  const restaurants = {
    exists: async ({ _id }) => _id.toString() === restaurantId,
    findById: () => query({ timezone: 'America/Sao_Paulo' }),
  };
  const service = new RestaurantsService(restaurants, settings, {}, { create: async () => { calls.audits += 1; } }, {}, {});
  return { service, restaurantId, calls };
}
function document(openingHours, calls) { return { openingHours, async save() { calls.saves += 1; } }; }

test('creates settings on the first merchant save and persists seven days', async () => {
  const { service, restaurantId, calls } = harness();
  const days = week(); days[2] = { dayOfWeek: 2, isOpen: true, periods: [{ openTime: '08:00', closeTime: '18:00' }] };
  const result = await service.updateBusinessHours(restaurantId, days, new Types.ObjectId().toHexString(), false);
  assert.equal(calls.creates, 1); assert.equal(calls.audits, 0); assert.equal(result.days.length, 7); assert.deepEqual(result.days[2], days[2]);
});

test('updates existing settings and supports all closed, multiple, and overnight periods', async () => {
  const calls = { saves: 0 }; const current = document([], calls); const { service, restaurantId } = harness(current);
  let days = week(); await service.updateBusinessHours(restaurantId, days, new Types.ObjectId().toHexString(), false); assert.equal(calls.saves, 1);
  days = week(); days[5] = { dayOfWeek: 5, isOpen: true, periods: [{ openTime: '11:00', closeTime: '14:00' }, { openTime: '18:00', closeTime: '02:00' }] };
  const result = await service.updateBusinessHours(restaurantId, days, new Types.ObjectId().toHexString(), false);
  assert.equal(calls.saves, 2); assert.equal(result.days[5].periods.length, 2);
});

test('converts a legacy string link instead of creating duplicate settings', async () => {
  const legacy = { _id: new Types.ObjectId(), openingHours: [] }; const { service, restaurantId, calls } = harness(null, legacy);
  await service.updateBusinessHours(restaurantId, week(), new Types.ObjectId().toHexString(), false);
  assert.equal(calls.legacyUpdates, 1); assert.equal(calls.creates, 0);
});

test('rejects overlapping periods as HTTP 400 before persistence', async () => {
  const { service, restaurantId, calls } = harness(); const days = week();
  days[1] = { dayOfWeek: 1, isOpen: true, periods: [{ openTime: '08:00', closeTime: '14:00' }, { openTime: '13:00', closeTime: '18:00' }] };
  await assert.rejects(service.updateBusinessHours(restaurantId, days, new Types.ObjectId().toHexString(), false), (error) => error instanceof BadRequestException && error.getStatus() === 400);
  assert.equal(calls.creates, 0);
});

test('SUPER_ADMIN uses the same persistence path and records the audit', async () => {
  const { service, restaurantId, calls } = harness();
  const result = await service.updateBusinessHours(restaurantId, week(), new Types.ObjectId().toHexString(), true);
  assert.equal(result.configured, true); assert.equal(calls.creates, 1); assert.equal(calls.audits, 1);
});

test('GET reads persisted hours through the canonical ObjectId link', async () => {
  const restaurantId = new Types.ObjectId();
  const days = week(); days[3] = { dayOfWeek: 3, isOpen: true, periods: [{ openTime: '08:00', closeTime: '23:00' }] };
  let settingsFilter;
  const restaurants = {
    exists: async ({ _id }) => _id instanceof Types.ObjectId && _id.equals(restaurantId),
    findById: (id) => {
      assert.equal(id instanceof Types.ObjectId && id.equals(restaurantId), true);
      return query({ name: 'Teste', timezone: 'America/Sao_Paulo' });
    },
  };
  const settings = { findOne: (filter) => { settingsFilter = filter; return query({ openingHours: days }); } };
  const service = new RestaurantsService(restaurants, settings, {}, {}, {}, {});

  const result = await service.businessHours(restaurantId.toHexString());

  assert.equal(settingsFilter.restaurantId instanceof Types.ObjectId, true);
  assert.equal(settingsFilter.restaurantId.equals(restaurantId), true);
  assert.equal(result.configured, true);
  assert.deepEqual(result.days[3], days[3]);
});

test('painel e Pedidos consultam a mesma agenda por ObjectId sem confundir a loja com outra', async () => {
  const { OrderReceptionController } = require('../dist/ifood-management/reception.controller');
  const id = new Types.ObjectId();
  const store = { _id: id, name: 'Loja', open: true, blocked: false, timezone: 'America/Sao_Paulo' };
  const days = week().map(day => ({ ...day, isOpen: true, periods: [
    { openTime: '00:00', closeTime: '12:00' }, { openTime: '12:00', closeTime: '00:00' },
  ] }));
  const stores = { exists: async () => true, findOne: () => query(store), findById: () => query(store) };
  const settings = { findOne: ({ restaurantId }) =>
    query(restaurantId instanceof Types.ObjectId && restaurantId.equals(id) ? { openingHours: days } : null) };
  const items = { find: () => ({ sort: () => query([]) }) };
  const restaurants = new RestaurantsService(stores, settings, {}, {}, items, items);
  restaurants.getDevelopmentSettings = async () => ({});
  const reception = new OrderReceptionController(stores, settings);
  const overview = await restaurants.ownerDetail(id.toString());
  const read = (restaurantId) => reception.read({ user: { role: 'RESTAURANT_ADMIN', restaurantId } });
  const orders = await read(id.toString());
  assert.equal(overview.establishment.openingStatus.status, 'OPEN');
  assert.equal(orders.hours, 'OPEN');
  assert.equal(orders.receiving, true);
  assert.equal((await read(new Types.ObjectId().toString())).hours, 'UNCONFIGURED');
});
