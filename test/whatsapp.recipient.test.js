const test = require('node:test');
const assert = require('node:assert/strict');
const { testRecipientAlternative, isExplicitRecipientRejection, sendWithTestRecipientFallback } = require('../dist/whatsapp/whatsapp.recipient');
const sender = '123456', original = '559481234567', alternate = '5594981234567';
const allowed = `${sender}:${alternate}`;
const rejected = new Error('131030');
const otherError = new Error('timeout');
const isRejected = error => error === rejected;
const run = async (outcomes, config = allowed, phone = original, phoneId = sender) => {
  const calls = []; let retries = 0;
  const promise = sendWithTestRecipientFallback(phoneId, phone, config, async recipient => {
    calls.push(recipient); const result = outcomes[calls.length - 1];
    if (result instanceof Error) throw result; return result;
  }, isRejected, () => { retries++; });
  return { promise, calls, get retries() { return retries; } };
};
test('only explicitly configured sender and ninth-digit test recipient match', () => {
  assert.equal(testRecipientAlternative(sender, original, allowed), alternate);
  assert.equal(testRecipientAlternative(sender, original, `999:${alternate}, ${allowed}`), alternate);
  for (const config of [undefined, '', `999:${alternate}`, `${sender}:5594999999999`, `${sender}: ${alternate}`]) assert.equal(testRecipientAlternative(sender, original, config), undefined);
  for (const phone of [alternate, '551132345678', '14155552671', '+559481234567', '550081234567']) assert.equal(testRecipientAlternative(sender, phone, allowed), undefined);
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
test('no retry for unconfigured recipient or a different sender', async () => {
  for (const [config,id] of [['',sender],[allowed,'999']]) {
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
