const {test}=require('node:test');
const assert=require('node:assert/strict');
const {trialDriverFields,trialDriverEligibility}=require('../dist/restaurants/ifood-logistics-driver');
const valid={name:'Motoboy Teste',active:true,phone:'11987654321',courier:{whatsapp:'(11) 98765-4321'}};
test('explicit inclusive projection includes hidden profile and active status',()=>{
  for(const key of ['name','phone','courier','courierJobs','active'])assert.equal(trialDriverFields[key],1);
  assert.equal(trialDriverFields.passwordHash,undefined);
});
test('active registered driver with formatted valid telephone is eligible',()=>{
  assert.deepEqual(trialDriverEligibility(valid),{available:true,phone:'11987654321'});
});
test('valid primary phone is accepted if optional WhatsApp is invalid or missing',()=>{
  for(const whatsapp of ['',undefined,'123']){
    assert.deepEqual(trialDriverEligibility({...valid,courier:{whatsapp}}),{available:true,phone:'11987654321'});
  }
});
test('inactive, incomplete, unnamed, invalid or busy drivers get an explicit reason',()=>{
  for(const driver of [null,{...valid,active:false},{...valid,courier:undefined},{...valid,name:' '},
    {...valid,phone:'1',courier:{whatsapp:'2'}},{...valid,courierJobs:['job']}]) {
    const result=trialDriverEligibility(driver);assert.equal(result.available,false);assert.ok(result.reason);
  }
});
