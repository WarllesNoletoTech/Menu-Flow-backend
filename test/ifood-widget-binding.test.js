const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const schemas = fs.readFileSync(path.join(root, 'src/common/schemas.ts'), 'utf8');
const controller = fs.readFileSync(path.join(root, 'src/restaurants/restaurants.controller.ts'), 'utf8');
const service = fs.readFileSync(path.join(root, 'src/restaurants/restaurants.service.ts'), 'utf8');

test('iFood widget merchant binding has database-level uniqueness', () => {
  assert.match(schemas, /RestaurantSchema\.index\(\s*\{ ifoodWidgetMerchantId: 1 \}/);
  assert.match(schemas, /unique: true, partialFilterExpression:/);
});
test('only super admins can manage iFood widget bindings', () => {
  const get = controller.match(/@Get\('integrations\/ifood-widget'\)[^\n]+/);
  const patch = controller.match(/@Patch\(':restaurantId\/integrations\/ifood-widget'\)[^\n]+/);
  assert.match(get?.[0] || '', /Roles\(Role\.SUPER_ADMIN\)/);
  assert.match(patch?.[0] || '', /Roles\(Role\.SUPER_ADMIN\)/);
});
test('tenant widget registration requires UUID and rejects duplicates', () => {
  assert.match(service, /async updateIfoodWidgetIntegration\(/);
  assert.match(service, /enabled && !normalized/);
  assert.match(service, /code\?: number \}\)\.code === 11000/);
  assert.match(controller, /class IfoodWidgetIntegrationDto/);
});
test('widget binding is separate from checkout and Rappidex', () => {
  assert.match(schemas, /ifoodWidgetEnabled/);
  assert.match(schemas, /rappidexSyncRequested/);
  assert.match(schemas, /checkoutSource/);
});
