// WhatsApp voice notes are Ogg/Opus. Validate locally before spending credits.
export const MAX_AUDIO_BYTES = 4 * 1024 * 1024;
export const MAX_AUDIO_SECONDS = 120;
export const AUDIO_MODEL = 'gpt-transcribe';
const safeCode=(v:unknown):string|undefined=>typeof v==='string'&&/^[a-zA-Z0-9_.-]{1,80}$/.test(v)&&!/^sk[-_]/i.test(v)?v:undefined;
export class VoiceError extends Error { constructor(public readonly code:string,public readonly providerCode?:string,public readonly param?:string,public readonly requestId?:string,public readonly reason?:string){super(code);} }
export function safeVoiceError(e:unknown):{code:string;providerCode?:string;param?:string;requestId?:string;reason?:string}{return e instanceof VoiceError?{code:e.code,providerCode:e.providerCode,param:e.param,requestId:e.requestId,reason:e.reason}:{code:e instanceof Error&&['TimeoutError','AbortError'].includes(e.name)?'audio_timeout':'transcription_unavailable'};}
const invalidOgg=(reason:string):never=>{throw new VoiceError('invalid_ogg',undefined,undefined,undefined,reason);};
// Keep provider failures distinguishable without logging credentials or raw provider text.
async function audioStage<T>(stage:string,work:()=>Promise<T>):Promise<T>{
 try{return await work();}catch(e){if(e instanceof VoiceError)throw e;const timeout=e instanceof Error&&['TimeoutError','AbortError'].includes(e.name);throw new VoiceError(`${stage}_${timeout?'timeout':'network'}`);}
}
async function providerError(res:Response,code:string){const data:any=await res.json().catch(()=>null);return new VoiceError(code,safeCode(data?.error?.code===undefined?undefined:String(data.error.code)),safeCode(data?.error?.param),safeCode(res.headers.get('x-request-id')||res.headers.get('x-fb-trace-id')));}

export function opusDuration(bytes:Buffer):number {
 let offset=0,serial:number|undefined,preSkip:number|undefined,last=-1n,eos=false;
 while(offset<bytes.length){
  if(eos)invalidOgg('bytes_after_eos');
  if(offset+27>bytes.length)invalidOgg('truncated_page_header');
  if(bytes.toString('ascii',offset,offset+4)!=='OggS')invalidOgg('invalid_capture');
  if(bytes[offset+4]!==0)invalidOgg('invalid_version');
  const flags=bytes[offset+5],granule=bytes.readBigUInt64LE(offset+6),pageSerial=bytes.readUInt32LE(offset+14),segments=bytes[offset+26];
  const start=offset+27+segments;if(start>bytes.length)invalidOgg('truncated_segment_table');
  let size=0;for(let i=offset+27;i<start;i++)size+=bytes[i];
  if(start+size>bytes.length)invalidOgg('truncated_page_body');
  if(serial===undefined){
   if(!(flags&2)||size<19||bytes.toString('ascii',start,start+8)!=='OpusHead')throw new VoiceError('unsupported_audio');
   serial=pageSerial;preSkip=bytes.readUInt16LE(start+10);
  }else if(serial!==pageSerial||(flags&2))invalidOgg('unexpected_stream');
  if(granule!==0xffffffffffffffffn){
   if(granule<last)invalidOgg('granule_regression');
   last=granule;
  }
  eos=!!(flags&4);offset=start+size;
 }
 if(!eos)invalidOgg('missing_eos');
 if(preSkip===undefined||last<=BigInt(preSkip))return invalidOgg('invalid_duration');
 const seconds=Number(last-BigInt(preSkip))/48000;
 if(!Number.isFinite(seconds)||seconds>MAX_AUDIO_SECONDS)throw new VoiceError('audio_too_long');
 return seconds;
}
export function trustedMediaUrl(value:unknown):string {
 let u:URL;try{u=new URL(String(value));}catch{throw new VoiceError('invalid_media_url');}
 if(u.protocol!=='https:'||u.username||u.password||u.port||!['lookaside.fbsbx.com','lookaside.facebook.com'].includes(u.hostname))throw new VoiceError('invalid_media_url');return u.href;
}
async function downloadVoiceOnce(mediaId:string,phoneNumberId:string,version:string,token:string,fetcher:typeof fetch,deadline:AbortSignal){
 if(!/^\d{1,40}$/.test(mediaId)||!/^\d{1,40}$/.test(phoneNumberId)||!/^v\d+\.0$/.test(version))throw new VoiceError('invalid_media_id');
 const headers={Authorization:`Bearer ${token}`};
 const meta=await audioStage('meta_media',()=>fetcher(`https://graph.facebook.com/${version}/${mediaId}?phone_number_id=${phoneNumberId}`,{headers,redirect:'error',signal:AbortSignal.any([deadline,AbortSignal.timeout(8000)])}));
 if(!meta.ok)throw await providerError(meta,`meta_media_${meta.status}`);
 const data:any=await meta.json().catch(()=>{throw new VoiceError('meta_media_invalid_response');});if(String(data?.id)!==mediaId||!/^audio\/(?:ogg|opus)(?:\s*;|$)/i.test(String(data.mime_type||'')))throw new VoiceError('unsupported_audio');
 if(Number(data.file_size)>MAX_AUDIO_BYTES)throw new VoiceError('audio_too_large');
 let url=trustedMediaUrl(data.url);let response:Response;
 // Allow redirects only to the same explicitly trusted Meta media hosts, never forward credentials elsewhere.
 for(let hop=0;;hop++){
  response=await audioStage('meta_download',()=>fetcher(url,{headers,redirect:'manual',signal:AbortSignal.any([deadline,AbortSignal.timeout(10000)])}));
  if(![301,302,303,307,308].includes(response.status))break;
  if(hop>=1||!response.headers.get('location'))throw new VoiceError('invalid_media_redirect');
  url=trustedMediaUrl(new URL(response.headers.get('location')!,url).href);await response.body?.cancel();
 }
 if(!response.ok||!response.body)throw await providerError(response,`meta_download_${response.status}`);
 if(Number(response.headers.get('content-length'))>MAX_AUDIO_BYTES){await response.body.cancel();throw new VoiceError('audio_too_large');}
 const chunks:Buffer[]=[];let length=0;const reader=response.body.getReader();
 try{while(true){const {done,value}=await audioStage('meta_download',()=>reader.read());if(done)break;length+=value.byteLength;if(length>MAX_AUDIO_BYTES){await reader.cancel();throw new VoiceError('audio_too_large');}chunks.push(Buffer.from(value));}}finally{reader.releaseLock();}
 const bytes=Buffer.concat(chunks);
 const declaredSize=Number(data.file_size);
 if(Number.isSafeInteger(declaredSize)&&declaredSize>0&&bytes.length!==declaredSize)invalidOgg('media_size_mismatch');
 return {bytes,seconds:opusDuration(bytes)};
}
export async function downloadVoice(mediaId:string,phoneNumberId:string,version:string,token:string,fetcher:typeof fetch=fetch){
 const deadline=AbortSignal.timeout(40000);
 try{return await downloadVoiceOnce(mediaId,phoneNumberId,version,token,fetcher,deadline);}
 catch(e){const failure=safeVoiceError(e);const code=failure.code;
  // A Meta media copy may be incomplete momentarily. Re-fetch once before any paid transcription.
  // Never retry unsupported formats, structurally invalid pages, or a paid OpenAI request.
  const incomplete=code==='invalid_ogg'&&['media_size_mismatch','truncated_page_header','truncated_segment_table','truncated_page_body','missing_eos'].includes(failure.reason||'');
  const retryable=incomplete||/^meta_(?:media|download)_(?:429|5\d\d)$/.test(code)||code==='meta_download_404'||code==='audio_timeout'||/^meta_(?:media|download)_(?:network|timeout)$/.test(code)||e instanceof TypeError;
  if(!retryable||deadline.aborted)throw e;
  return downloadVoiceOnce(mediaId,phoneNumberId,version,token,fetcher,deadline);
 }
}
const minuteRates = {'gpt-transcribe':0.0045,'gpt-4o-mini-transcribe':0.003} as const;
export type VoiceModel = keyof typeof minuteRates;
export function audioConfig(env=process.env) {
 const model=env.WHATSAPP_AI_AUDIO_MODEL?.trim()||AUDIO_MODEL;
 const maxSeconds=Number(env.WHATSAPP_AI_AUDIO_MAX_SECONDS?.trim()||MAX_AUDIO_SECONDS);
 const usdBrl=Number(env.WHATSAPP_AI_USD_BRL);
 const code=env.WHATSAPP_AI_AUDIO_ENABLED!=='true'?'audio_text_only':
  !env.OPENAI_API_KEY?.trim()||!env.WHATSAPP_AI_MODEL?.trim()?'missing_ai':
  !Object.hasOwn(minuteRates,model)?'invalid_model':
  !Number.isSafeInteger(maxSeconds)||maxSeconds<1||maxSeconds>MAX_AUDIO_SECONDS?'invalid_duration':
  !Number.isFinite(usdBrl)||usdBrl<=0?'missing_exchange':undefined;
 return {model:Object.hasOwn(minuteRates,model)?model as VoiceModel:AUDIO_MODEL,maxSeconds,usdBrl,code,ready:!code};
}
export function voiceCost(seconds:number,usdBrl:number,model:VoiceModel=AUDIO_MODEL):number|null{
 if(!Number.isFinite(usdBrl)||usdBrl<=0||!Number.isFinite(seconds)||seconds<=0||!Object.hasOwn(minuteRates,model))return null;
 return seconds/60*minuteRates[model]*usdBrl;
}

// Only short, literal terms from the merchant's active catalog. No customer
// name, address, chat history, free-form observations or prices in the prompt.
export function voiceKeywords(names:string[]):string[]{
 const terms=names.map(s=>s.trim()).filter(s=>s.length>=3&&s.length<=52&&
  /^[\p{L}\p{M}\d '’&+().,/-]+$/u.test(s)&&!/\d{6,}/.test(s));
 return [...new Set(terms)].slice(0,16);
}
const voicePrompt='Mensagem de voz em português do Brasil para uma loja. Preserve nomes, quantidades, tamanhos, sabores, números de endereço, negações e correções. Em trechos sem fala compreensível, use [inaudível].';
export function voiceTranscript(data:{text?:unknown;logprobs?:unknown}|null,seconds?:number){
 const text=typeof data?.text==='string'?data.text.trim():'';
 const folded=text.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
 if(!text||text.length>4000||!/[a-z0-9]/.test(folded)||text.includes(voicePrompt)||
   /\b(?:inaudivel|ininteligivel|incompreensivel|som ambiente|sem fala|legendas pela comunidade)\b|\[(?:musica|silencio|ruido|barulho|aplausos|noise|inaudible)\]/.test(folded)||
   /\b([a-z]{2,})(?:[\s,.!]+\1\b){5,}/.test(folded)||
   (seconds!==undefined&&text.split(/\s+/).length>8+seconds*7))
  throw new VoiceError('invalid_transcript');
 if(Array.isArray(data?.logprobs)){
  const scores=data.logprobs.map(x=>x?.logprob).filter(Number.isFinite);
  if(scores.length && scores.reduce((a,b)=>a+b,0)/scores.length < -1)throw new VoiceError('invalid_transcript');
 }
 return text;
}
export async function transcribeVoice(bytes:Buffer,key:string,fetcher:typeof fetch=fetch,
 options:{model?:VoiceModel;keywords?:string[];seconds?:number}={}){
 const form=new FormData();
 const model=options.model??AUDIO_MODEL;
 form.set('model',model);
 if(model===AUDIO_MODEL){
  form.set('languages[]','pt');
  for(const term of voiceKeywords(options.keywords||[]))form.append('keywords[]',term);
 }else{
  form.set('language','pt');
  form.set('response_format','json');
  form.append('include[]','logprobs');
 }
 form.set('file',new Blob([Uint8Array.from(bytes)],{type:'audio/ogg'}),'voice.ogg');
 form.set('prompt',voicePrompt);
 const res=await audioStage('openai_audio',()=>fetcher('https://api.openai.com/v1/audio/transcriptions',{method:'POST',headers:{Authorization:'Bearer '+key},body:form,redirect:'error',signal:AbortSignal.timeout(30000)}));
 if(!res.ok)throw await providerError(res,'openai_audio_'+res.status);
 const data=await res.json().catch(()=>{throw new VoiceError('openai_audio_invalid_response');});
 return voiceTranscript(data,options.seconds);
}
