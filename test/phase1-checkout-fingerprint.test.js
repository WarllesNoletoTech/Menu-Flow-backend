const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Types } = require('mongoose');
const { OrdersService } = require('../dist/orders/orders.service');
const { checkoutFingerprint } = require('../dist/orders/checkout-fingerprint');

const rid = new Types.ObjectId();
const pid = new Types.ObjectId();
const cid = new Types.ObjectId();
const gid = new Types.ObjectId();
const aid = new Types.ObjectId();
const legacyInput = {
  customerName: 'Cliente de teste', phone: '5594999999999',
  fulfillment: 'PICKUP', paymentMethod: 'PIX',
  items: [{ productId: String(pid), quantity: 1, addonNames: ['Bacon'] }],
};
const withoutAddons = { ...legacyInput, items: [{ ...legacyInput.items[0], addons: [] }] };

test('legacy addon names and an explicit empty selection have different pricing and cannot share a checkout receipt', async () => {
  const service = Object.create(OrdersService.prototype);
  const product = {
    _id: pid, categoryId: cid, name: 'Hambúrguer', price: 20,
    addonGroups: [{ _id: gid, name: 'Adicionais', required: false, min: 0, max: 1,
      addons: [{ _id: aid, name: 'Bacon', price: 3, priceCents: 300 }] }],
  };
  service.products = { find: () => ({ lean: async () => [product] }) };
  service.categories = { find: () => ({ select() { return this; }, lean: async () => [{ _id: cid }] }) };

  const selected = await service.priceItemsForRestaurant(rid, legacyInput.items);
  const empty = await service.priceItemsForRestaurant(rid, withoutAddons.items);
  assert.equal(selected[0].addons.length, 1);
  assert.equal(selected[0].addons[0].name, 'Bacon');
  assert.equal(selected[0].addons[0].priceCents, 300);
  assert.equal(empty[0].addons.length, 0);

  for (const source of ['WEB', 'AI']) {
    const receipt = { phone: legacyInput.phone, checkoutSource: source,
      checkoutRequestFingerprint: checkoutFingerprint(legacyInput, source) };
    service.assertCheckoutRetry(receipt, legacyInput, source);
    assert.throws(() => service.assertCheckoutRetry(receipt, withoutAddons, source),
      error => error.getStatus() === 409 && error.getResponse().code === 'CHECKOUT_KEY_CONFLICT');
  }
});

test('null and missing addon selections remain equivalent to the legacy fallback', () => {
  const nullAddons = { ...legacyInput, items: [{ ...legacyInput.items[0], addons: null }] };
  assert.equal(checkoutFingerprint(legacyInput, 'WEB'), checkoutFingerprint(nullAddons, 'WEB'));
  assert.notEqual(checkoutFingerprint(nullAddons, 'WEB'), checkoutFingerprint(withoutAddons, 'WEB'));
});
