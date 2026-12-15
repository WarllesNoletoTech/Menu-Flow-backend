const test=require('node:test');
const assert=require('node:assert/strict');
const {employeeAccess,grants,homeFor,positions}=require('../dist/auth/employee-access');
test('role landing and defaults respect entitlements and an explicit empty set',()=>{
 for(const p of positions){
  const perms=grants(p,undefined,true);
  assert.deepEqual(employeeAccess({employeePosition:p,permissionVersion:1,permissions:[]}),[]);
  const route=homeFor('EMPLOYEE',p,perms);
  assert.equal(route,({COURIER:'/entregador',ATTENDANT:'/funcionario/pedidos',STOCK:'/funcionario/estoque',
    OTHER:'/funcionario',MANAGER:'/funcionario'})[p]??'/funcionario/mesas');
 }
 assert.deepEqual(grants('KITCHEN',undefined,false),[]);
 assert.throws(()=>grants('KITCHEN',['TABLES_VIEW'],false));
 for(const key of ['SUPER_ADMIN','LOGISTICS_MODE','PLAN','OTHER'])assert.throws(()=>grants('MANAGER',[key],true));
 assert.deepEqual(grants('COURIER',['ORDERS_VIEW'],true),[]);
 assert.ok(!employeeAccess({employeePosition:'WAITER',permissions:['STOCK_MOVE']}).includes('STOCK_MOVE'));
});
