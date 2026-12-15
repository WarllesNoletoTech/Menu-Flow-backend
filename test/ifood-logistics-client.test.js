const {test}=require('node:test');
const assert=require('node:assert/strict');
const {IfoodLogisticsClient,LogisticsHttpError}=require('../dist/restaurants/ifood-logistics-client');
const id='9c964c28-c833-44bb-9457-9b9accca3a6c';
const response=(body,status=200,headers={})=>new Response(body==null?null:JSON.stringify(body),{status,headers});
test('independent OAuth, refresh on 401, all six official endpoints and code payload',async t=>{
  const prior=global.fetch,env={...process.env};
  process.env.IFOOD_CLIENT_ID='pdv-id';process.env.IFOOD_CLIENT_SECRET='pdv-secret';
  process.env.IFOOD_LOGISTICS_CLIENT_ID='log-id';process.env.IFOOD_LOGISTICS_CLIENT_SECRET='log-secret';
  t.after(()=>{global.fetch=prior;for(const k of ['IFOOD_CLIENT_ID','IFOOD_CLIENT_SECRET','IFOOD_LOGISTICS_CLIENT_ID','IFOOD_LOGISTICS_CLIENT_SECRET']){
    if(env[k]===undefined)delete process.env[k];else process.env[k]=env[k];}});
  const calls=[];let tokens=0,first=true;
  global.fetch=async (url,init)=>{
    calls.push({url,init});
    if(url.endsWith('/oauth/token')){
      assert.equal(init.body.get('clientId'),'log-id');assert.equal(init.body.get('clientSecret'),'log-secret');
      return response({accessToken:'token-'+(++tokens),expiresIn:3600});
    }
    if(first){first=false;return response(null,401);}
    assert.equal(init.headers.Authorization,'Bearer token-2');
    if(url.endsWith('/verifyDeliveryCode')){
      assert.deepEqual(JSON.parse(init.body),{code:'1234'});
      return response({orderId:id,status:'VERIFIED'});
    }
    if(init.method==='GET')return response({id});
    return response(null,202);
  };
  const client=new IfoodLogisticsClient();
  assert.deepEqual(await client.details(id),{id});
  for(const a of ['assignDriver','goingToOrigin','arrivedAtOrigin','dispatch','arrivedAtDestination']){
    const payload=a==='assignDriver'?{workerName:'Teste',workerPhone:'11999999999',workerVehicleType:'MOTORCYCLE'}:undefined;
    const res=await client.action(id,a,payload);assert.equal(res.status,202);
    assert.ok(calls.at(-1).url.endsWith('/logistics/v1.0/orders/'+id+'/'+a));
  }
  assert.equal((await client.action(id,'verifyDeliveryCode',{code:'1234'})).body.status,'VERIFIED');
  assert.equal(tokens,2);
});
test('429 honors Retry-After instead of issuing another command',async t=>{
  const prior=global.fetch,env={...process.env};let calls=0;
  process.env.IFOOD_LOGISTICS_CLIENT_ID='id';process.env.IFOOD_LOGISTICS_CLIENT_SECRET='secret';
  t.after(()=>{global.fetch=prior;for(const k of ['IFOOD_LOGISTICS_CLIENT_ID','IFOOD_LOGISTICS_CLIENT_SECRET']){
    if(env[k]===undefined)delete process.env[k];else process.env[k]=env[k];}});
  global.fetch=async url=>{calls++;return url.endsWith('/oauth/token')?response({accessToken:'token',expiresIn:3600}):response(null,429,{'retry-after':'120'});};
  const client=new IfoodLogisticsClient();
  await assert.rejects(client.action(id,'dispatch'),e=>e instanceof LogisticsHttpError&&e.status===429&&e.retryMs===120000);
  await assert.rejects(client.action(id,'dispatch'),e=>e instanceof LogisticsHttpError&&e.status===429);
  assert.equal(calls,2);
});

test('Logistics event polling filters the configured merchants and excludes store heartbeat',async t=>{
  const prior=global.fetch,env={...process.env};
  process.env.IFOOD_LOGISTICS_CLIENT_ID='id';process.env.IFOOD_LOGISTICS_CLIENT_SECRET='secret';
  t.after(()=>{global.fetch=prior;for(const k of ['IFOOD_LOGISTICS_CLIENT_ID','IFOOD_LOGISTICS_CLIENT_SECRET']){
    if(env[k]===undefined)delete process.env[k];else process.env[k]=env[k];}});
  const merchant='9c964c28-c833-44bb-9457-9b9accca3a6c';
  const event={id,merchantId:merchant,fullCode:'CONFIRMED'};
  const calls=[];
  global.fetch=async (url,init)=>{
    calls.push({url,init});
    if(url.endsWith('/oauth/token'))return response({accessToken:'token',expiresIn:3600});
    if(url.includes('events:polling')){
      assert.equal(new URL(url).searchParams.get('excludeHeartbeat'),'true');
      assert.equal(init.headers['x-polling-merchants'],merchant);
      assert.equal(init.headers.Authorization,'Bearer token');
      return response([event]);
    }
    assert.ok(url.endsWith('/events/acknowledgment'));
    assert.deepEqual(JSON.parse(init.body),[{id}]);
    return response(null,202);
  };
  const client=new IfoodLogisticsClient();
  assert.deepEqual(await client.poll([]),[]);
  assert.equal(calls.length,0);
  assert.deepEqual(await client.poll([merchant]),[event]);
  await client.acknowledge([id]);
  assert.equal(calls.length,3);
});

test('rejects overlapping PDV and Logistics app or signature credentials',t=>{
  const {logisticsConfigured}=require('../dist/restaurants/ifood-logistics-trial-policy');
  const env={IFOOD_PDV_ENABLED:'true',IFOOD_CLIENT_ID:'pdv',IFOOD_CLIENT_SECRET:'secret-a',IFOOD_WEBHOOK_SECRET:'key-a',
    IFOOD_LOGISTICS_ENABLED:'true',IFOOD_LOGISTICS_CLIENT_ID:'logistics',IFOOD_LOGISTICS_CLIENT_SECRET:'secret-b'};
  const restore=Object.keys(env).map(k=>[k,process.env[k]]);
  t.after(()=>{for(const [k,v] of restore)if(v===undefined)delete process.env[k];else process.env[k]=v;});
  Object.assign(process.env,env);
  assert.equal(logisticsConfigured(),true);
  for(const secret of ['key-a','secret-a']){
    process.env.IFOOD_LOGISTICS_CLIENT_SECRET=secret;
    assert.equal(logisticsConfigured(),false);
  }
  Object.assign(process.env,env,{IFOOD_LOGISTICS_CLIENT_ID:'pdv'});
  assert.equal(logisticsConfigured(),false);
});

test('delivery code errors distinguish explicit invalid codes from already verified and unrelated 422',async t=>{
  const env={IFOOD_LOGISTICS_CLIENT_ID:'id',IFOOD_LOGISTICS_CLIENT_SECRET:'secret'};
  const restore=Object.keys(env).map(k=>[k,process.env[k]]);
  Object.assign(process.env,env);
  t.after(()=>{for(const [k,v] of restore)if(v===undefined)delete process.env[k];else process.env[k]=v;});
  const replies=[
    [{message:'Invalid delivery code'},400,true,false],
    [{message:'Verification failed - code does not match'},422,true,false],
    [{message:'Code has already been verified'},422,false,true],
    [{message:'Order in invalid state'},422,false,false],
  ];
  let index=0;
  t.mock.method(global,'fetch',async url=>{
    if(url.endsWith('/oauth/token'))return response({accessToken:'token',expiresIn:3600});
    const [body,status]=replies[index++];
    return response(body,status);
  });
  const client=new IfoodLogisticsClient();
  for(const [,status,invalid,already] of replies)
    await assert.rejects(client.action(id,'verifyDeliveryCode',{code:'1234'}),e=>e instanceof LogisticsHttpError&&
      e.status===status&&e.invalidCode===invalid&&e.alreadyVerified===already);
  assert.equal(index,replies.length);
});
