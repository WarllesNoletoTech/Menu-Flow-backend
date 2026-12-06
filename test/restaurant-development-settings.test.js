const test = require('node:test');
const assert = require('node:assert/strict');
const { model, Types } = require('mongoose');
const { DevelopmentFeeMode, RestaurantDevelopmentSettingsSchema } = require('../dist/restaurants/restaurant-development-settings.schema');
const { RestaurantsService } = require('../dist/restaurants/restaurants.service');

const restaurantId = new Types.ObjectId();
const id = restaurantId.toHexString();
const defaults = { developmentFeeEnabled: false, developmentFeeMode: 'ALL_DIGITAL', aiEnabled: false };

function query(value) {
  return { select() { return this; }, sort() { return this; }, lean() { return Promise.resolve(value); } };
}

function serviceWith({ operationalSettings = null, developmentSettings, getAmountCents = async () => 100, exists = true } = {}) {
  const restaurant = { _id: restaurantId, name: 'Loja', open: false, blocked: false };
  const restaurants = { exists: async () => exists, findById: () => query(restaurant) };
  const settings = { findOne: () => query(operationalSettings) };
  const emptyList = { find: () => query([]) };
  const development = developmentSettings ?? { findById: () => query(null) };
  return new RestaurantsService(restaurants, settings, emptyList, {}, emptyList, emptyList, {}, {}, {}, { getAmountCents }, development);
}

test('novo estabelecimento tem cobrança e IA desativadas e escopo digital padrão', () => {
  const Settings = model('DevelopmentRestaurantSettingsTest', RestaurantDevelopmentSettingsSchema);
  const settings = new Settings({ _id: restaurantId });
  assert.equal(settings._id.equals(restaurantId), true);
  assert.equal(settings.developmentFeeEnabled, false);
  assert.equal(settings.developmentFeeMode, DevelopmentFeeMode.ALL_DIGITAL);
  assert.equal(settings.aiEnabled, false);
  settings.developmentFeeMode = 'INVALID';
  assert.ok(settings.validateSync().errors.developmentFeeMode);
});

test('detalhes preservam configurações operacionais, usam defaults e consultam o valor global a cada leitura', async () => {
  let amount = 100;
  const settings = { deliveryEnabled: true, rappidexEnabled: true };
  const service = serviceWith({ operationalSettings: settings, getAmountCents: async () => amount });

  const owner = await service.ownerDetail(id);
  assert.deepEqual(owner.developmentSettings, { ...defaults, developmentFeeCents: 100 });
  assert.deepEqual(owner.settings, { deliveryEnabled: true });

  amount = 275;
  const admin = await service.adminDetail(id);
  assert.deepEqual(admin.developmentSettings, { ...defaults, developmentFeeCents: 275 });
  assert.deepEqual(admin.settings, settings);
});

test('configurações do estabelecimento usam o mesmo ObjectId mesmo sem configurações operacionais', async () => {
  const values = { developmentFeeEnabled: false, developmentFeeMode: 'AI_ONLY', aiEnabled: true };
  let saved = null;
  const developmentSettings = {
    findById(restaurant) {
      assert.ok(restaurant.equals(restaurantId));
      return query(saved);
    },
    async updateOne(filter, update, options) {
      assert.ok(filter._id.equals(restaurantId));
      assert.deepEqual(update, { $set: values });
      assert.deepEqual(options, { runValidators: true, upsert: true });
      saved = update.$set;
    },
  };
  const service = serviceWith({ developmentSettings });

  const result = await service.updateDevelopmentSettings(id, { ...values, developmentFeeCents: 9999 });
  assert.deepEqual(result, { ...values, developmentFeeCents: 100 });
  assert.equal(saved.developmentFeeCents, undefined);
  const detail = await service.ownerDetail(id);
  assert.equal(detail.settings, null);
  assert.deepEqual(detail.developmentSettings, result);
});

test('atualização exige um estabelecimento existente', async () => {
  const service = serviceWith({ exists: false });
  await assert.rejects(() => service.updateDevelopmentSettings(id, defaults), { status: 404 });
});
