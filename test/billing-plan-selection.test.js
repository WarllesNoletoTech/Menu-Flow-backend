const test = require('node:test');
const assert = require('node:assert/strict');
const { effectiveRevenuePlan, isRevenuePlan } = require('../dist/billing/billing-plan-selection');
const plan = (name, amount, active=true) => ({name,active,tiers:[{minRevenueCents:0,maxRevenueCents:null,amountCents:amount}]});
const old = plan('Padrão anterior',4990), current = plan('Padrão atual',7990);
test('loja com vínculo automático antigo acompanha o padrão vigente',()=>assert.equal(effectiveRevenuePlan({billingPlanId:old},current),current));
test('loja sem vínculo usa o padrão',()=>assert.equal(effectiveRevenuePlan({},current),current));
test('modelo padrão explícito acompanha mudanças',()=>assert.equal(effectiveRevenuePlan({billingPlanMode:'DEFAULT',billingPlanId:old},current),current));
test('acordo específico explícito permanece',()=>assert.equal(effectiveRevenuePlan({billingPlanMode:'CUSTOM',billingPlanId:old},current),old));
test('modelo específico desativado usa padrão ativo',()=>assert.equal(effectiveRevenuePlan({billingPlanMode:'CUSTOM',billingPlanId:plan('Inativo',1,false)},current),current));
test('modelo específico ausente ou legado usa padrão',()=>{assert.equal(effectiveRevenuePlan({billingPlanMode:'CUSTOM'},current),current);assert.equal(effectiveRevenuePlan({billingPlanMode:'CUSTOM',billingPlanId:{tiers:[{minOrders:0,amountCents:5}]}},current),current)});
test('mensalidade gratuita é válida e valores inválidos são rejeitados',()=>{assert.equal(isRevenuePlan(plan('Grátis',0)),true);assert.equal(isRevenuePlan(plan('Inválido',-1)),false);assert.equal(isRevenuePlan({tiers:[{minRevenueCents:0,amountCents:5}]}),false)});
test('rejeita faixas antigas com lacuna, sobreposição ou limite final finito',()=>{
 const tier=(min,max)=>({minRevenueCents:min,maxRevenueCents:max,amountCents:100});
 for(const tiers of [[tier(1,null)],[tier(0,100),tier(102,null)],[tier(0,100),tier(100,null)],[tier(0,100)],[tier(0,null),tier(101,null)]]) assert.equal(isRevenuePlan({tiers}),false);
 assert.equal(isRevenuePlan({tiers:[tier(101,null),tier(0,100)]}),true);
});
