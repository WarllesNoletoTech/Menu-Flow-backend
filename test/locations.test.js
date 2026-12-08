const test = require('node:test');
const assert = require('node:assert/strict');
const { LocationsService, parseCities } = require('../dist/locations/locations.service');
const { validatedLocation, validatedLocationEdit } = require('../dist/locations/location-validation');
const { normalizeBrazilianWhatsApp } = require('../dist/orders/order-whatsapp');
const { normalizeReportWhatsapp } = require('../dist/users/report-whatsapp');
const row = { id: 3550308, nome: 'São Paulo' };
const response = (payload, status=200) => new Response(JSON.stringify(payload), { status });
function mockFetch(t, implementation) { const original = global.fetch; global.fetch = implementation; t.after(() => { global.fetch = original; }); }

test('27 UFs and all 144 cities of Pará available without network', async t => {
  mockFetch(t, async () => assert.fail('Unexpected external request'));
  const service = new LocationsService();
  const states = await service.states();
  assert.equal(states.length,27); assert.equal(new Set(states.map(s=>s.id)).size,27);
  const cities = await service.cities(' pa ');
  assert.equal(cities.length,144); assert.equal(new Set(cities.map(c=>c.id)).size,144);
  assert.deepEqual(cities.find(c=>c.name==='Redenção'),{id:1506138,name:'Redenção'});
  assert.ok(cities.some(c=>c.name==='Conceição do Araguaia'));
  assert.ok(cities.some(c=>c.name==='Santa Maria das Barreiras'));
  assert.ok(cities.every(c=>String(c.id).startsWith('15')));
  assert.deepEqual(await validatedLocation(service,'PA','redencao'),{state:'PA',city:'Redenção'});
});
test('numeric IBGE UF with cache and concurrent requests coalesced', async t => {
  let calls = 0;
  mockFetch(t, async (url, options) => { calls++; assert.match(url,/estados\/35\/municipios/); assert.ok(options.signal); return response([row]); });
  const service = new LocationsService();
  const result = await Promise.all([service.cities('SP'), service.cities('sp'), service.cities('SP')]);
  assert.equal(calls,1); assert.deepEqual(result[0],[{id:3550308,name:'São Paulo'}]);
  await service.cities('SP'); assert.equal(calls,1);
});
test('fallback to BrasilAPI on HTTP error or malformed primary result', async t => {
  for (const failure of [response({},503),response([]),response([{id:1506138,nome:'Redenção'}])]) {
    let calls=0; const original=global.fetch;
    global.fetch=async url=> { calls++; if(url.includes('ibge.gov.br'))return failure; assert.match(url,/brasilapi\.com\.br\/api\/ibge\/municipios\/v1\/SP/);return response([{codigo_ibge:'3550308',nome:'São Paulo'}]); };
    try { assert.deepEqual(await new LocationsService().cities('SP'),[{id:3550308,name:'São Paulo'}]);assert.equal(calls,2); } finally {global.fetch=original;}
  }
});
test('malformed data does not become a successful empty list; retry recovers', async t => {
  let available=false;
  mockFetch(t,async url => available && url.includes('ibge.gov.br') ? response([row]) : response([]));
  const service=new LocationsService();
  await assert.rejects(service.cities('SP'),/Não foi possível consultar/);
  available=true; assert.equal((await service.cities('SP'))[0].name,'São Paulo');
});
test('stale valid cache survives provider failure with a short retry cooldown', async t => {
  let available=true, now=1000, calls=0;
  const originalNow=Date.now; Date.now=()=>now; t.after(()=>{Date.now=originalNow;});
  mockFetch(t,async () => {calls++; return available?response([row]):response([],503);});
  const service=new LocationsService(); const first=await service.cities('SP');
  now+=24*60*60*1000+1; available=false;
  assert.deepEqual(await service.cities('SP'),first);assert.equal(calls,3);
  assert.deepEqual(await service.cities('SP'),first);assert.equal(calls,3);
});
test('unknown states and foreign municipality codes rejected', async () => {
  await assert.rejects(new LocationsService().cities('XX'),/inválido/);
  assert.throws(()=>parseCities([{id:1506138,nome:'Redenção'}],35,'ibge'),/Invalid municipality/);
  assert.throws(()=>parseCities([{id:3550308,nome:'São Paulo'},{id:3550308,nome:'Outra cidade'}],35,'ibge'),/Conflicting/);
});
test('editing another field never revalidates or erases an unchanged saved location', async () => {
  const fail = {cities:async()=>assert.fail('Should not require external location lookup')};
  assert.deepEqual(await validatedLocationEdit(fail,{state:'PA',city:'Redenção'},{state:'PA',city:'Redenção'}),{});
  assert.deepEqual(await validatedLocationEdit(fail,{state:'PA',city:'Redenção'},{}),{});
});
test('changing UF or city validates pair and preserves canonical spelling',async()=>{
  const service=new LocationsService();
  assert.deepEqual(await validatedLocationEdit(service,{state:'SP',city:'São Paulo'},{state:'PA',city:'redencao'}),{state:'PA',city:'Redenção'});
  await assert.rejects(validatedLocationEdit(service,{state:'SP',city:'São Paulo'},{state:'PA'}),/Selecione a cidade/);
  await assert.rejects(validatedLocationEdit(service,{state:'PA',city:'Redenção'},{city:'São Paulo'}),/não pertence/);
  await assert.rejects(validatedLocationEdit(service,{state:'PA',city:'Redenção'},{city:''}),/obrigatórios/);
  await assert.rejects(validatedLocationEdit(service,{state:'PA',city:'Redenção'},{city:null}),/obrigatórios/);
});
test('phone with DDD 55 accepted for orders and reports, country prefix not duplicated',()=>{
  for(const normalize of [normalizeBrazilianWhatsApp,normalizeReportWhatsapp]) {
    assert.equal(normalize('(55) 99999-9999'),'5555999999999');
    assert.equal(normalize('+55 (55) 99999-9999'),'5555999999999');
    assert.equal(normalize('(55) 3333-4444'),'555533334444');
    assert.equal(normalize(''),undefined);
  }
});
