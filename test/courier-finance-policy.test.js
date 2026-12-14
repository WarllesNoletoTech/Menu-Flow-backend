const {test}=require('node:test');
const assert=require('node:assert/strict');
const {settlementSnapshot,matchesSnapshot,MAX_SETTLEMENT_ENTRIES}=require('../dist/couriers/finance-policy');
const scope={restaurantId:'restaurant',driver:'driver',start:'2026-12-01',end:'2026-12-07'};
const row=(id,amount,type='RIDE')=>({_id:id,amount,type,at:new Date('2026-12-03T17:30:00Z')});
const entries=[row('a',700),row('b',700),row('c',4000,'DAILY')];
test('sums daily and ride ledger entries in integer cents, once each',()=>{
  const p=settlementSnapshot(scope,entries);
  assert.equal(p.count,3);assert.equal(p.amount,5400);
  assert.match(p.fingerprint,/^[a-f0-9]{64}$/);
});
test('fingerprint is stable regardless of ordering',()=>{
  assert.deepEqual(settlementSnapshot(scope,entries),settlementSnapshot(scope,[...entries].reverse()));
});
test('fingerprint changes when any ledger identity, amount, date or type changes',()=>{
  const original=settlementSnapshot(scope,entries);
  for(const replacement of [row('d',700),row('a',701),row('a',700,'DAILY'),{...row('a',700),at:new Date('2026-12-04T10:00:00Z')}])
    assert.equal(matchesSnapshot(original,settlementSnapshot(scope,[replacement,...entries.slice(1)])),false);
});
test('fingerprint is scoped to restaurant, driver and exact selected period',()=>{
  const original=settlementSnapshot(scope,entries);
  for(const patch of [{restaurantId:'other'},{driver:'other'},{start:'2026-11-30'},{end:'2026-12-08'}])
    assert.equal(matchesSnapshot(original,settlementSnapshot({...scope,...patch},entries)),false);
});
test('new, removed or previously paid rows invalidate a stale confirmation',()=>{
  const original=settlementSnapshot(scope,entries);
  assert.equal(matchesSnapshot(original,settlementSnapshot(scope,entries.slice(1))),false);
  assert.equal(matchesSnapshot(original,settlementSnapshot(scope,[...entries,row('d',700)])),false);
  assert.equal(matchesSnapshot(original,{...original,amount:5399}),false);
  assert.equal(matchesSnapshot(original,{...original,count:2}),false);
  assert.equal(matchesSnapshot(original,original),true);
});
test('rejects duplicate ledger ids, negative, fractional and unsafe amounts',()=>{
  for(const rows of [[...entries,entries[0]],[row('a',-1)],[row('a',1.5)],[row('a',Number.MAX_SAFE_INTEGER+1)],
    [row('a',Number.MAX_SAFE_INTEGER),row('b',1)],[row('a',NaN)]])
    assert.throws(()=>settlementSnapshot(scope,rows),/INVALID/);
});
test('empty preview and full settlement across multiple visible pages',()=>{
  assert.equal(settlementSnapshot(scope,[]).count,0);
  const many=Array.from({length:125},(_,i)=>row(String(i),700));
  assert.equal(settlementSnapshot(scope,many).amount,87500);
  assert.equal(settlementSnapshot(scope,many).count,125);
  assert.throws(()=>settlementSnapshot(scope,Array.from({length:MAX_SETTLEMENT_ENTRIES+1},(_,i)=>row(String(i),1))),/LIMIT/);
});
