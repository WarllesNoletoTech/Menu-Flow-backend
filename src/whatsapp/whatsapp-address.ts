import { addressAnswer, nextAddressField, parseCheckoutAddress, checkoutCommand } from './whatsapp-ai.logic';
import { spokenDigits } from './whatsapp-choice';
import { incomingMap } from '../common/delivery-map';
export const addressQuestions={street:'Qual é a rua ou avenida da entrega? Pode mandar o endereço completo de uma vez.',number:'Qual é o número? Se não tiver, pode dizer “sem número”.',neighborhood:'Qual é o bairro da entrega?',zipCode:'Qual é o CEP da entrega?'};
export const locationQuestion='Agora, pode enviar a localização atual pelo WhatsApp (clipe → Localização) ou o link do Google Maps? Se não conseguir, diga “sem localização” para continuar.';
export const skipLocation=(text:string)=>/^(?:nao|nao tenho|nao sei|nao consigo|sem localizacao|sem mapa|pular|continuar|nao consigo enviar|nao quero enviar|nao obrigado|nao obrigada|nao tenho localizacao|nao sei mandar|nao sei enviar)$/.test(checkoutCommand(text));
const fold=(s:string)=>s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
/** Extract explicit fields, or consume a plain answer to the exact pending question. No fabricated CEP, city, or neighborhood. */
export function collectAddress(text:string,previous:Record<string,string>,city:string,state:string):{partial:Record<string,string>;address?:Record<string,string>;error?:string}{
 const partial={...previous};const field=nextAddressField(partial);const raw=text.trim();const map=incomingMap(raw);if(map)partial.mapUrl=map;
 const finish=()=>{const a=parseCheckoutAddress([partial.zipCode,partial.street,partial.number,partial.neighborhood,partial.complement||''].join('|'),city,state);return {partial,address:a?{...a,...(partial.reference?{reference:partial.reference}:{}),...(partial.mapUrl?{mapUrl:partial.mapUrl}:{})}:undefined};};
 const legacy=parseCheckoutAddress(raw.replace(/https?:\/\/[^\s<>]+/gi,'').trim(),city,state);if(legacy)return {partial:{...legacy,...(map?{mapUrl:map}:{})},address:{...legacy,...(map?{mapUrl:map}:{})}};
 if(raw.includes('|'))return {partial,error:'Não consegui identificar todos os campos. Pode mandar rua, número, bairro e CEP em texto normal.'};
 let s=raw.replace(/https?:\/\/[^\s<>]+/gi,'').replace(/^\s*(?:endere[çc]o|meu endere[çc]o)\s*:?\s*/i,'').trim();
 if(!s)return finish();
 if(field==='number'&&/^(?:s\/?n|sem n[uú]mero)$/i.test(s)){partial.number='s/n';return finish();}
 s=s.replace(/\bsem n[uú]mero\b/gi,'s/n');
 const civilSuffix=s.match(/[,;\n]\s*([\p{L}][\p{L} .'-]+)\s*-\s*([A-Za-z]{2})(?=\s*[,;\n]|$)/u);if(civilSuffix){if(fold(civilSuffix[1])!==fold(city)||fold(civilSuffix[2])!==fold(state))return {partial:previous,error:`A loja entrega somente em ${city} - ${state}. Informe um endereço nessa cidade.`};s=s.replace(civilSuffix[0],'');}
 const explicitCity=s.match(/\b(?:cidade|munic[ií]pio)\s*:?\s*([^,;\n]+)(?=[,;\n]|$)/i);const explicitState=s.match(/\b(?:uf|estado)\s*:?\s*([a-z]{2})(?=[,;\n\s]|$)/i);
 if((explicitCity&&fold(explicitCity[1])!==fold(city))||(explicitState&&fold(explicitState[1])!==fold(state)))return {partial:previous,error:`A loja entrega somente em ${city} - ${state}. Informe um endereço nessa cidade.`};
 if(explicitCity)s=s.replace(explicitCity[0],'');if(explicitState)s=s.replace(explicitState[0],'');
 const cep=s.match(/\b(?:cep\s*:?\s*)?(\d{5}-?\d{3})\b/i);if(cep){partial.zipCode=cep[1];s=s.replace(cep[0],'');}
 // Explicit labelled fields can occur in any order, including in voice transcripts.
 const label=/\b(bairro|n[uú]mero|n[º°]|nro\.?|complemento|refer[êe]ncia|ponto de refer[êe]ncia)\s*:?\s*/gi;
 const matches=[...s.matchAll(label)];let leading=matches.length?s.slice(0,matches[0].index):s;
 for(let i=0;i<matches.length;i++){const m=matches[i],end=matches[i+1]?.index??s.length;const v=s.slice(m.index!+m[0].length,end).replace(/^[,;\s]+|[,;\s.]+$/g,'');const k=fold(m[1]);const key=k==='bairro'?'neighborhood':k.startsWith('n')?'number':k==='complemento'?'complement':'reference';const value=v.replace(/^(?:é|e)\s+/i,'');const accepted=key==='reference'||key==='complement'?value.slice(0,160):addressAnswer(key,value);if(accepted)partial[key]=accepted;}
 let parts=leading.split(/[,;\n]+/).map(x=>x.trim()).filter(Boolean);
 if(parts.length&& (parts.length>1||/^(?:rua|r\.|avenida|av\.|travessa|alameda|rodovia)\s+/i.test(parts[0]))){const m=parts[0].match(/^(.+?)\s+(\d+[a-z]?|s\/n|sem n[uú]mero)$/i);if(m&&!/^(?:rua|r\.|avenida|av\.|travessa|alameda|rodovia)$/i.test(m[1])&&!addressAnswer('number',parts[1]||''))parts=[m[1],m[2],...parts.slice(1)];}
 if(parts.length>=2){const n=addressAnswer('number',parts[1]);if(n&&addressAnswer('street',parts[0])){partial.street=parts[0];partial.number=n;if(parts[2]&&(!matches.some(m=>fold(m[1])==='bairro'))&&fold(parts[2])!==fold(city)&&fold(parts[2])!==fold(state)){const b=addressAnswer('neighborhood',parts[2]);if(b)partial.neighborhood=b;}}}
 else if(parts.length===1){const value=parts[0].replace(/^(?:rua|avenida)\s*:\s*/i,'').replace(/^(?:é|e)\s+/i,'');const expected=field;if(expected&&!(expected==='zipCode'&&cep)&&!(matches.length&&partial[expected]!==previous[expected])){const digits=expected==='number'||expected==='zipCode'?spokenDigits(value):null;const accepted=addressAnswer(expected,digits||value);if(accepted)partial[expected]=accepted;}}
 // Coordinates must be reconfirmed after edits to an already recorded textual address.
 if(!map&&previous.mapUrl&&['street','number','neighborhood','zipCode'].some(k=>previous[k]&&partial[k]!==previous[k]))delete partial.mapUrl;
 return finish();
}
