const test=require('node:test');const assert=require('node:assert/strict');
const {WeeklyFeeService}=require('../dist/development-fee/weekly-fee.service');
const {feeWeek}=require('../dist/development-fee/weekly-fee.logic');
test('consulta semanal usa a mesma referência de tempo para filtro, prévia, resumo e status',async t=>{
 const before = new Date('2026-12-08T02:59:59.999Z');
 t.mock.timers.enable({apis:['Date'],now:before.getTime()});
 const w=feeWeek(before);const rows=[{start:w.start,end:w.end,due:w.due}];const aggregates=[];let filter;
 const query={select(){return this},sort(){return this},skip(){return this},limit(){return this},populate(){return this},async lean(){t.mock.timers.setTime(before.getTime()+1);return rows}};
 const service=new WeeklyFeeService({find(f){filter=f;return query},countDocuments:async()=>1,aggregate:async p=>{aggregates.push(p);return []}}, {countDocuments:async()=>0,aggregate:async p=>{aggregates.push(p);return []}}, {}, {findOne:()=>({select:()=>({lean:async()=>({})})})}, {getAmountCents:async()=>100});
 const result=await service.list(undefined,1,undefined,'OPEN');
 assert.equal(result.rows[0].status,'OPEN');assert.equal(filter.end.$gt.getTime(),before.getTime());
 assert.equal(aggregates[0][0].$match.week,w.week);
 assert.equal(aggregates[2][0].$match.completedAt.$lt.getTime(),w.end.getTime());
 assert.ok(JSON.stringify(aggregates[1]).includes(before.toISOString()));
});
