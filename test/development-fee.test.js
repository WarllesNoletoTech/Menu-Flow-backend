const test = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const { DevelopmentFeeService } = require('../dist/development-fee/development-fee.service');

const FIRST_ADMIN = { id: '000000000000000000000001', name: 'Ana', role: 'SUPER_ADMIN' };
const SECOND_ADMIN = { id: '000000000000000000000002', name: 'Bruno', role: 'SUPER_ADMIN' };

function createService({ databaseError, admin = FIRST_ADMIN, restaurantSettings } = {}) {
  const records = [];
  let duplicateInserts = 0;

  function query(resolve) {
    let pageSize;
    const result = {
      sort: () => result,
      select: () => result,
      lean: () => result,
      limit: size => {
        pageSize = size;
        return result;
      },
      exec: async () => resolve(pageSize),
    };
    return result;
  }

  const revisions = {
    findOne: () => query(() => records.at(-1)),
    find: filter => query(size => records.filter(record => !filter._id || record._id < filter._id.$lt).reverse().slice(0, size)),
    create: async record => {
      if (databaseError) throw databaseError;
      if (records.some(existing => existing._id === record._id)) {
        duplicateInserts += 1;
        throw Object.assign(new Error('Duplicate revision'), { code: 11000 });
      }
      records.push(record);
    },
  };
  const auth = {
    profile: async id => id === SECOND_ADMIN.id ? SECOND_ADMIN : admin,
  };

  return { service: new DevelopmentFeeService(revisions, auth, restaurantSettings), records, duplicateInserts: () => duplicateInserts };
}

test('order eligibility uses tenant settings and an explicit server-side source', async () => {
  const restaurantId = new Types.ObjectId();
  let lookupCount = 0;
  let settings = null;
  const restaurantSettings = {
    findById(id) {
      assert.equal(id, restaurantId);
      lookupCount += 1;
      return {
        select() { return this; },
        lean() { return this; },
        async exec() { return settings; },
      };
    },
  };
  const { service } = createService({ restaurantSettings });

  for (const source of ['IFOOD', 'WAITER', 'TABLE', 'POS']) {
    assert.equal(await service.getOrderFeeCents(restaurantId, source), 0);
  }
  assert.equal(lookupCount, 0);
  assert.equal(await service.getOrderFeeCents(restaurantId, 'WEB'), 0);
  settings = { developmentFeeEnabled: false, developmentFeeMode: 'ALL_DIGITAL', aiEnabled: true };
  assert.equal(await service.getOrderFeeCents(restaurantId, 'AI'), 0);
  settings = { developmentFeeEnabled: true, developmentFeeMode: 'AI_ONLY' };
  assert.equal(await service.getOrderFeeCents(restaurantId, 'WEB'), 0);
  assert.equal(await service.getOrderFeeCents(restaurantId, 'AI'), 100);
  settings.developmentFeeMode = 'ALL_DIGITAL';
  await service.updateAmount(175, FIRST_ADMIN.id);
  assert.equal(await service.getOrderFeeCents(restaurantId, 'WEB'), 175);
  assert.equal(await service.getOrderFeeCents(restaurantId, 'AI'), 175);
});

test('the initial development fee is 100 cents without a synthetic administrator change', async () => {
  const { service, records } = createService();
  assert.equal(await service.getAmountCents(), 100);
  assert.deepEqual(await service.getSettings(), { amountCents: 100, history: [], nextBefore: null });
  assert.deepEqual(await service.updateAmount(100, FIRST_ADMIN.id), { amountCents: 100, history: [], nextBefore: null });
  assert.equal(records.length, 0);
});

test('changes store exact cents, the previous amount, date and administrator', async () => {
  const { service } = createService();
  await service.updateAmount(Number.MAX_SAFE_INTEGER, FIRST_ADMIN.id);
  await service.updateAmount(0, SECOND_ADMIN.id);
  const result = await service.updateAmount(0, SECOND_ADMIN.id);

  assert.equal(result.amountCents, 0);
  assert.equal(await service.getAmountCents(), 0);
  assert.equal(result.nextBefore, null);
  assert.deepEqual(result.history.map(({ changedAt, ...entry }) => {
    assert.ok(changedAt instanceof Date && !Number.isNaN(changedAt.valueOf()));
    return entry;
  }), [
    { revision: 2, previousAmountCents: Number.MAX_SAFE_INTEGER, amountCents: 0, administratorId: SECOND_ADMIN.id, administratorName: SECOND_ADMIN.name },
    { revision: 1, previousAmountCents: 100, amountCents: Number.MAX_SAFE_INTEGER, administratorId: FIRST_ADMIN.id, administratorName: FIRST_ADMIN.name },
  ]);
});

test('competing edits serialize their previous amounts and retries with the same value add one revision', async () => {
  const { service, duplicateInserts } = createService();
  await Promise.all([service.updateAmount(125, FIRST_ADMIN.id), service.updateAmount(150, SECOND_ADMIN.id)]);
  assert.equal(duplicateInserts(), 1);
  const { history } = await service.getSettings();
  assert.equal(history.length, 2);
  assert.equal(history[1].previousAmountCents, 100);
  assert.equal(history[0].previousAmountCents, history[1].amountCents);
  assert.deepEqual(new Set(history.map(entry => entry.amountCents)), new Set([125, 150]));

  await Promise.all([service.updateAmount(175, FIRST_ADMIN.id), service.updateAmount(175, SECOND_ADMIN.id)]);
  assert.equal(duplicateInserts(), 2);
  assert.equal((await service.getSettings()).history.length, 3);
});

test('history pagination preserves the current fee across cursor boundaries', async () => {
  const { service } = createService();
  for (let amount = 101; amount <= 127; amount += 1) {
    await service.updateAmount(amount, FIRST_ADMIN.id);
  }
  const firstPage = await service.getSettings();
  assert.equal(firstPage.amountCents, 127);
  assert.equal(firstPage.history.length, 25);
  assert.equal(firstPage.nextBefore, 3);

  await service.updateAmount(200, SECOND_ADMIN.id);
  const nextPage = await service.getSettings(firstPage.nextBefore);
  assert.equal(nextPage.amountCents, 200);
  assert.deepEqual(nextPage.history.map(entry => entry.revision), [2, 1]);
  assert.equal(nextPage.nextBefore, null);
});

test('invalid values and unauthorized administrators cannot persist a revision', async () => {
  const { service, records } = createService({ admin: { ...FIRST_ADMIN, role: 'RESTAURANT_ADMIN' } });
  for (const amount of [-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '100']) {
    await assert.rejects(service.updateAmount(amount, FIRST_ADMIN.id), { status: 400 });
  }
  await assert.rejects(service.updateAmount(150, FIRST_ADMIN.id), { status: 403 });
  assert.equal(records.length, 0);
});

test('an interrupted database write cannot change the fee separately from the history', async () => {
  const databaseError = new Error('Database unavailable');
  const { service } = createService({ databaseError });
  await assert.rejects(service.updateAmount(150, FIRST_ADMIN.id), databaseError);
  assert.deepEqual(await service.getSettings(), { amountCents: 100, history: [], nextBefore: null });
});
