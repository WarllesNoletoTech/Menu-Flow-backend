const test = require('node:test');
const assert = require('node:assert/strict');
const { testSenderIds, testRecipientAlternative, isExplicitRecipientRejection, sendWithTestRecipientFallback } = require('../dist/whatsapp/whatsapp.recipient');
const sender = '123456', original = '559481234567', alternate = '5594981234567';
const allowed = `${sender}:${alternate}`;
const rejected = new Error('131030');
const otherError = new Error('timeout');
const isRejected = error => error === rejected;
const run = async (outcomes, config = testSenderIds(undefined, allowed), phone = original, phoneId = sender) => {
  const calls = []; let retries = 0;
  const promise = sendWithTestRecipientFallback(phoneId, phone, config, async recipient => {
    calls.push(recipient); const result = outcomes[calls.length - 1];
    if (result instanceof Error) throw result; return result;
  }, isRejected, () => { retries++; });
  return { promise, calls, get retries() { return retries; } };
};
test('legacy configuration opts in the sender once, for all valid test recipients', () => {
  const ids = testSenderIds(undefined, allowed);
  assert.deepEqual([...ids], [sender]);
  assert.equal(testRecipientAlternative(sender, original, ids), alternate);
  assert.equal(testRecipientAlternative(sender, '551187654321', ids), '5511987654321');
  assert.equal(testRecipientAlternative('999', original, ids), undefined);
});
test('new setting supports multiple test senders and overrides the legacy setting', () => {
  const ids = testSenderIds(' 777, 888,777,invalid, ', allowed);
  assert.deepEqual([...ids], ['777','888']);
  for (const id of ['777','888']) assert.equal(testRecipientAlternative(id, original, ids), alternate);
  assert.equal(testRecipientAlternative(sender, original, ids), undefined);
});
test('empty new setting disables fallback; malformed legacy entries do not opt in senders', () => {
  for (const config of ['', 'invalid', ' ']) assert.equal(testSenderIds(config, allowed).size, 0);
  for (const config of [undefined, '', `999:garbage`, `${sender}: ${alternate}`, `${sender}:${original}`, `abc:${alternate}`]) assert.equal(testSenderIds(undefined, config).size, 0);
});
test('no fallback for already normalized, landline, foreign or malformed identifiers', () => {
  const ids = testSenderIds(sender, undefined);
  for (const phone of [alternate, '551132345678', '14155552671', '+559481234567', '550081234567', '5594']) assert.equal(testRecipientAlternative(sender, phone, ids), undefined);
});
test('only explicit Meta 131030 with a 4xx response qualifies', () => {
  assert.equal(isExplicitRecipientRejection(400, 131030), true);
  assert.equal(isExplicitRecipientRejection(400, '131030'), true);
  for (const [status, code] of [[500,131030],[200,131030],[400,131031],[401,190],[400,undefined],[400,400]]) assert.equal(isExplicitRecipientRejection(status, code), false);
});
test('original recipient is always tried first and success is not retried', async () => {
  const result = await run([{messages:[{id:'one'}]}]);
  assert.deepEqual(await result.promise, {messages:[{id:'one'}]}); assert.deepEqual(result.calls,[original]); assert.equal(result.retries,0);
});
test('explicit 131030 retries once using authorized alternative and returns its response', async () => {
  const result = await run([rejected,{messages:[{id:'two'}]}]);
  assert.deepEqual(await result.promise,{messages:[{id:'two'}]}); assert.deepEqual(result.calls,[original,alternate]); assert.equal(result.retries,1);
});
test('no retry for unconfigured test sender or production sender', async () => {
  for (const [config,id] of [[new Set(),sender],[testSenderIds(undefined,allowed),'999']]) {
    const result = await run([rejected],config,original,id); await assert.rejects(result.promise,e=>e===rejected); assert.deepEqual(result.calls,[original]); assert.equal(result.retries,0);
  }
});
test('timeout or unrelated failure never triggers alternative', async () => {
  const result = await run([otherError]); await assert.rejects(result.promise,e=>e===otherError); assert.deepEqual(result.calls,[original]); assert.equal(result.retries,0);
});
test('a second rejection or ambiguous send is propagated without a third attempt', async () => {
  for (const error of [rejected,otherError]) {
    const result = await run([rejected,error]); await assert.rejects(result.promise,e=>e===error); assert.deepEqual(result.calls,[original,alternate]); assert.equal(result.retries,1);
  }
});

test('second recipient works without modifying the legacy configuration', async () => {
  const second = '551187654321', expected = '5511987654321';
  const result = await run([rejected,{messages:[{id:'second'}]}],testSenderIds(undefined,allowed),second);
  assert.deepEqual(await result.promise,{messages:[{id:'second'}]});
  assert.deepEqual(result.calls,[second,expected]); assert.equal(result.retries,1);
});
test('non-mobile and already normalized recipients propagate rejection without alternate', async () => {
  for (const phone of [alternate, '551132345678', '14155552671']) {
    const result = await run([rejected],testSenderIds(sender,undefined),phone);
    await assert.rejects(result.promise,e=>e===rejected); assert.deepEqual(result.calls,[phone]); assert.equal(result.retries,0);
  }
});
