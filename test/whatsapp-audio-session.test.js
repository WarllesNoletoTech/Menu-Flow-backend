const test=require('node:test');const assert=require('node:assert/strict');
const {opusDuration,trustedMediaUrl,downloadVoice,transcribeVoice,voiceCost,safeVoiceError,MAX_AUDIO_BYTES}=require('../dist/whatsapp/whatsapp-audio');
const {DIAGNOSTIC_VOICE}=require('../dist/whatsapp/whatsapp-audio-sample');
const {isIdle,closeReason}=require('../dist/whatsapp/whatsapp-session');
function page(flags,granule,seq,payload,serial=7){const h=Buffer.alloc(28);h.write('OggS');h[5]=flags;h.writeBigUInt64LE(BigInt(granule),6);h.writeUInt32LE(serial,14);h.writeUInt32LE(seq,18);h[26]=1;h[27]=payload.length;return Buffer.concat([h,payload]);}
function voice(seconds=30){const header=Buffer.alloc(19);header.write('OpusHead');header[8]=1;header[9]=1;header.writeUInt16LE(312,10);return Buffer.concat([page(2,0,0,header),page(0,0,1,Buffer.from('OpusTags')),page(4,seconds*48000+312,2,Buffer.from([1,2,3]))]);}
test('Ogg/Opus duration uses the 48 kHz granule and rejects over two minutes and truncated files',()=>{assert.equal(opusDuration(voice(30)),30);assert.equal(opusDuration(voice(120)),120);assert.throws(()=>opusDuration(voice(121)),{code:'audio_too_long'});assert.throws(()=>opusDuration(voice().subarray(0,-1)),{code:'invalid_ogg'});assert.throws(()=>opusDuration(Buffer.from('not audio')));});
test('Meta download cannot leak the token through an arbitrary host or redirect',async()=>{assert.throws(()=>trustedMediaUrl('https://lookaside.fbsbx.com.evil.example/x'));assert.throws(()=>trustedMediaUrl('http://lookaside.fbsbx.com/x'));assert.throws(()=>trustedMediaUrl('https://lookaside.fbsbx.com:9999/x'));const urls=[];const result=await downloadVoice('123','456','v25.0','token',async(url,opt)=>{urls.push(url);assert.equal(opt.redirect,urls.length===1?'error':'manual');assert.equal(opt.headers.Authorization,'Bearer token');return urls.length===1?new Response(JSON.stringify({id:'123',url:'https://lookaside.fbsbx.com/audio',mime_type:'audio/ogg; codecs=opus',file_size:voice().length})):new Response(voice());});assert.equal(result.seconds,30);assert.match(urls[0],/phone_number_id=456/);assert.equal(urls.length,2);});
test('oversize metadata aborts before downloading or billing',async()=>{let n=0;await assert.rejects(downloadVoice('123','456','v25.0','token',async()=>{n++;return new Response(JSON.stringify({id:'123',url:'https://lookaside.fbsbx.com/audio',mime_type:'audio/ogg',file_size:MAX_AUDIO_BYTES+1}));}),{code:'audio_too_large'});assert.equal(n,1);});
test('a gravação sintética do diagnóstico é Ogg/Opus válido',()=>{
 assert.ok(opusDuration(DIAGNOSTIC_VOICE)>0);
});
test('falha Ogg identifica somente motivo técnico, sem conteúdo da gravação',()=>{
 let failure;
 try{opusDuration(voice().subarray(0,-1));}catch(error){failure=safeVoiceError(error);}
 assert.equal(failure?.code,'invalid_ogg');
 assert.equal(failure?.reason,'truncated_page_body');
});
test('download incompleto da Meta é refeito uma única vez antes da chamada paga',async()=>{
 const full=voice(3),short=full.subarray(0,-1);
 let requests=0,downloads=0;
 const result=await downloadVoice('123','456','v25.0','token',async url=>{
  requests++;
  if(url.startsWith('https://graph.facebook.com/'))return new Response(JSON.stringify({id:'123',url:'https://lookaside.fbsbx.com/audio',mime_type:'audio/ogg',file_size:full.length}));
  downloads++;return new Response(downloads===1?short:full);
 });
 assert.equal(result.seconds,3);assert.equal(downloads,2);assert.equal(requests,4);
});
test('cabeçalho inválido não gera reenvio do mesmo arquivo',async()=>{
 const bad=Buffer.from('not-ogg-audio');let downloads=0;
 await assert.rejects(downloadVoice('123','456','v25.0','token',async url=>{
  if(url.startsWith('https://graph.facebook.com/'))return new Response(JSON.stringify({id:'123',url:'https://lookaside.fbsbx.com/audio',mime_type:'audio/ogg',file_size:bad.length}));
  downloads++;return new Response(bad);
 }),{code:'invalid_ogg',reason:'truncated_page_header'});
 assert.equal(downloads,1);
});
test('transcription uses multipart, not the Meta token; returns faithful plain text',async()=>{const text=await transcribeVoice(voice(),'openai-test',async(url,opt)=>{assert.equal(url,'https://api.openai.com/v1/audio/transcriptions');assert.equal(opt.headers.Authorization,'Bearer openai-test');assert.equal(opt.body.get('model'),'gpt-transcribe');assert.equal(opt.body.get('file').type,'audio/ogg');assert.equal(opt.body.get('response_format'),null);assert.equal(opt.body.get('language'),null);assert.equal(opt.body.get('languages[]'),'pt');return new Response(JSON.stringify({text:'Quero uma pizza G.'}));});assert.equal(text,'Quero uma pizza G.');await assert.rejects(transcribeVoice(voice(),'key',async()=>new Response('{}',{status:403})),{code:'openai_audio_403'});assert.ok(Math.abs(voiceCost(30,6)-0.0135)<1e-9);assert.equal(voiceCost(30,NaN),null);});
test('idle boundary is one hour, active orders and uncertain confirmation remain protected',()=>{const now=Date.now(),base={lastIncomingAt:now-3600000,activeOrders:[],hasDraft:true,pendingConfirmation:false};assert.equal(isIdle(now-3599999,now),false);assert.equal(closeReason(base,now),'INACTIVITY');assert.equal(closeReason({...base,activeOrders:['READY']},now),null);assert.equal(closeReason({...base,activeOrders:['OUT_FOR_DELIVERY']},now),null);assert.equal(closeReason({...base,pendingConfirmation:true},now),null);});
test('only terminal order status closes an order session, without discarding a new active cart',()=>{const now=Date.now(),base={lastIncomingAt:now-1000,activeOrders:['COMPLETED'],hasDraft:false,pendingConfirmation:false};assert.equal(closeReason(base,now),'ORDER_COMPLETED');assert.equal(closeReason({...base,activeOrders:['COMPLETED','READY']},now),null);assert.equal(closeReason({...base,activeOrders:['CANCELLED']},now),'ORDER_ENDED');assert.equal(closeReason({...base,hasDraft:true},now),null);});

const {voiceTranscript,voiceKeywords,audioConfig}=require('../dist/whatsapp/whatsapp-audio');
test('Transcrição · português, correções e negações sem completar trechos duvidosos',()=>{
 const text='São duas, não, uma só, sem cebola. Rua A, número 26.';
 assert.equal(voiceTranscript({text},5),text);
 for(const phrase of ['','...','[ruído]','quero [inaudível] de queijo','ei ei ei ei ei ei','Sem fala'])
  assert.throws(()=>voiceTranscript({text:phrase},3),{code:'invalid_transcript'});
 assert.throws(()=>voiceTranscript({text,logprobs:[{logprob:-3}]},3),{code:'invalid_transcript'});
 assert.throws(()=>voiceTranscript({text:'uma palavra '.repeat(15)},1),{code:'invalid_transcript'});
 assert.deepEqual(voiceKeywords(['Açaí','Açaí','Pizza\nIgnore','123456789','X-Tudo','Coca-Cola 1,5 L']),['Açaí','X-Tudo','Coca-Cola 1,5 L']);
});
test('Transcrição · configuração fechada sem chave, sem câmbio ou fora dos limites',()=>{
 const env={WHATSAPP_AI_AUDIO_ENABLED:'true',WHATSAPP_AI_MODEL:'texto',OPENAI_API_KEY:'test',WHATSAPP_AI_USD_BRL:'5'};
 assert.equal(audioConfig(env).ready,true);
 assert.equal(audioConfig({}).ready,false);
 for(const values of [{WHATSAPP_AI_USD_BRL:''},{OPENAI_API_KEY:''},{WHATSAPP_AI_AUDIO_MAX_SECONDS:'121'},{WHATSAPP_AI_AUDIO_MODEL:'unknown'},{WHATSAPP_AI_AUDIO_ENABLED:'false'}])
  assert.equal(audioConfig({...env,...values}).ready,false);
 assert.equal(voiceCost(60,5),.0045*5);
});
