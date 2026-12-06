const test = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const { BillingService } = require('../dist/billing/billing.service');

const chain = (value) => ({ populate() { return this; }, sort() { return this; }, select() { return this; }, lean: async () => value });

function serviceWith({ report, status } = {}) {
  const filters = [];
  const reports = {
    find(query) {
      filters.push(query);
      return chain(report ? [report] : []);
    },
    findById: async () => status ? { _id: new Types.ObjectId(), restaurantId: new Types.ObjectId(), reportNumber: 'MF-R2609-001', totalCents: 17700, status } : null,
  };
  const users = { find: () => chain([]) };
  const service = new BillingService({}, {}, reports, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, users);
  return { service, filters };
}

test('admin e lojista recebem exatamente o mesmo reportId, com escopo ObjectId', async () => {
  const restaurantId = new Types.ObjectId();
  const reportId = new Types.ObjectId();
  const report = { _id: reportId, restaurantId, reportNumber: 'MF-R2609-001' };
  const { service, filters } = serviceWith({ report });
  const admin = await service.listReports({ restaurantId: restaurantId.toHexString() });
  const merchant = await service.listReports({ restaurantId: new Types.ObjectId().toHexString() }, restaurantId.toHexString());
  assert.equal(admin[0]._id, reportId);
  assert.equal(merchant[0]._id, reportId);
  assert.equal(filters.length, 2);
  for (const filter of filters) {
    assert.ok(filter.restaurantId instanceof Types.ObjectId && filter.restaurantId.equals(restaurantId));
  }
});

test('relatório pago não pode ser excluído', async () => {
  const { service } = serviceWith({ status: 'PAID' });
  await assert.rejects(
    () => service.deleteReport(new Types.ObjectId().toHexString(), new Types.ObjectId().toHexString()),
    { status: 409, message: 'Relatórios pagos não podem ser excluídos.' },
  );
});
