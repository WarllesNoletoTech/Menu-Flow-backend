// WhatsApp voice notes are Ogg/Opus. Validate locally before spending credits.
export const MAX_AUDIO_BYTES = 4 * 1024 * 1024;
export const MAX_AUDIO_SECONDS = 120;
export const AUDIO_MODEL = 'gpt-transcribe';
export class VoiceError extends Error { constructor(public readonly code:string){super(code);} }
export function opusDuration(bytes:Buffer):number {
 let offset=0,serial:number|undefined,preSkip:number|undefined,last=-1n,eos=false;
 while(offset<bytes.length){
  if(eos||offset+27>bytes.length||bytes.toString('ascii',offset,offset+4)!=='OggS'||bytes[offset+4]!==0)throw new VoiceError('invalid_ogg');
  const flags=bytes[offset+5],granule=bytes.readBigUInt64LE(offset+6),pageSerial=bytes.readUInt32LE(offset+14),segments=bytes[offset+26];
  const start=offset+27+segments;if(start>bytes.length)throw new VoiceError('invalid_ogg');
  let size=0;for(let i=offset+27;i<start;i++)size+=bytes[i];if(start+size>bytes.length)throw new VoiceError('invalid_ogg');
  if(serial===undefined){if(!(flags&2)||size<19||bytes.toString('ascii',start,start+8)!=='OpusHead')throw new VoiceError('unsupported_audio');serial=pageSerial;preSkip=bytes.readUInt16LE(start+10);}
  else if(serial!==pageSerial||(flags&2))throw new VoiceError('invalid_ogg');
  if(granule!==0xffffffffffffffffn){if(granule<last)throw new VoiceError('invalid_ogg');last=granule;}
  eos=!!(flags&4);offset=start+size;
 }
 if(!eos||preSkip===undefined||last<=BigInt(preSkip))throw new VoiceError('invalid_ogg');
 const seconds=Number(last-BigInt(preSkip))/48000;
 if(!Number.isFinite(seconds)||seconds>MAX_AUDIO_SECONDS)throw new VoiceError('audio_too_long');return seconds;
}
export function trustedMediaUrl(value:unknown):string {
 let u:URL;try{u=new URL(String(value));}catch{throw new VoiceError('invalid_media_url');}
 if(u.protocol!=='https:'||u.username||u.password||u.port||!['lookaside.fbsbx.com','lookaside.facebook.com'].includes(u.hostname))throw new VoiceError('invalid_media_url');return u.href;
}
export async function downloadVoice(mediaId:string,phoneNumberId:string,version:string,token:string,fetcher:typeof fetch=fetch){
 if(!/^\d{1,40}$/.test(mediaId)||!/^\d{1,40}$/.test(phoneNumberId)||!/^v\d+\.0$/.test(version))throw new VoiceError('invalid_media_id');
 const headers={Authorization:`Bearer ${token}`};
 const meta=await fetcher(`https://graph.facebook.com/${version}/${mediaId}?phone_number_id=${phoneNumberId}`,{headers,redirect:'error',signal:AbortSignal.timeout(8000)});
 if(!meta.ok)throw new VoiceError(`meta_media_${meta.status}`);
 const data:any=await meta.json();if(String(data.id)!==mediaId||!/^audio\/ogg(?:;|$)/i.test(String(data.mime_type||'')))throw new VoiceError('unsupported_audio');
 if(Number(data.file_size)>MAX_AUDIO_BYTES)throw new VoiceError('audio_too_large');
 const response=await fetcher(trustedMediaUrl(data.url),{headers,redirect:'error',signal:AbortSignal.timeout(8000)});
 if(!response.ok||!response.body)throw new VoiceError(`meta_download_${response.status}`);
 if(Number(response.headers.get('content-length'))>MAX_AUDIO_BYTES){await response.body.cancel();throw new VoiceError('audio_too_large');}
 const chunks:Buffer[]=[];let length=0;const reader=response.body.getReader();
 try{while(true){const {done,value}=await reader.read();if(done)break;length+=value.byteLength;if(length>MAX_AUDIO_BYTES){await reader.cancel();throw new VoiceError('audio_too_large');}chunks.push(Buffer.from(value));}}finally{reader.releaseLock();}
 const bytes=Buffer.concat(chunks);return {bytes,seconds:opusDuration(bytes)};
}
export async function transcribeVoice(bytes:Buffer,key:string,fetcher:typeof fetch=fetch){
 const form=new FormData();form.set('model',AUDIO_MODEL);form.set('file',new Blob([Uint8Array.from(bytes)],{type:'audio/ogg'}),'voice.ogg');form.set('response_format','json');form.set('prompt','Português brasileiro. Transcreva fielmente nomes de produtos, tamanhos, quantidades, valores e endereços. Não invente palavras.');
 const res=await fetcher('https://api.openai.com/v1/audio/transcriptions',{method:'POST',headers:{Authorization:`Bearer ${key}`},body:form,redirect:'error',signal:AbortSignal.timeout(18000)});
 if(!res.ok)throw new VoiceError(`openai_audio_${res.status}`);const data:any=await res.json();const text=typeof data.text==='string'?data.text.trim():'';
 if(!text||text.length>4000)throw new VoiceError('invalid_transcript');return text;
}
export function voiceCost(seconds:number,usdBrl:number):number|null{return Number.isFinite(usdBrl)&&usdBrl>0?seconds/60*0.0045*usdBrl:null;}
