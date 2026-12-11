import { addressAnswer, nextAddressField, parseCheckoutAddress, checkoutCommand } from './whatsapp-ai.logic';
import { spokenDigits } from './whatsapp-choice';
import { incomingMap } from '../common/delivery-map';
export const addressQuestions={street:'Qual é a rua da entrega?',number:'Qual é o número da casa? Se não tiver, pode dizer “sem número”.',neighborhood:'Qual é o bairro?'};
export { locationQuestion } from './whatsapp-location';
export const skipLocation=(text:string)=>/^(?:nao|nao tenho|nao sei|nao consigo|sem localizacao|sem mapa|pular|continuar|nao consigo enviar(?: a localizacao)?|nao quero enviar(?: a localizacao)?|nao obrigado|nao obrigada|nao tenho localizacao|nao sei mandar|nao sei enviar|nao consigo mandar(?: a localizacao)?|nao sei mandar localizacao|nao sei enviar localizacao|pode continuar|segue sem localizacao|pode seguir sem localizacao|pode continuar sem localizacao|nao consigo (?:mandar|enviar) (?:a |minha )?localizacao|so (?:o )?endereco|apenas (?:o )?endereco|pode (?:seguir|continuar) (?:so |apenas )?com (?:o )?endereco)$/.test(checkoutCommand(text));
const fold=(s:string)=>s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
const streetPrefix=/^(?:rua|r\.|avenida|av\.?|travessa|tv\.|alameda|rodovia|estrada)\s+/i;
const label=/\b(bairro|n[uú]mero|n[º°]|nro\.?|complemento|ponto de refer[êe]ncia|refer[êe]ncia)\s*:?\s*/gi;
const referencePrefix=/^(?:perto d[aeo]|ao lado d[aeo]|em frente|atr[aá]s d[aeo]|pr[oó]ximo|esquina|casa (?:azul|verde|branca|amarela|vermelha)|port[aã]o|bloco|apto|apartamento)\b/i;
export const explicitAddressFragment=(text:string)=>streetPrefix.test(text.trim())||/^(?:endere[çc]o|bairro|n[uú]mero|n[º°]|complemento|refer[êe]ncia|ponto de refer[êe]ncia|cep)\b/i.test(text.trim())||referencePrefix.test(text.trim());
/** Collect only supplied values; CEP is optional. Explicit fields can arrive in any order. */
export function collectAddress(text:string,previous:Record<string,string>,city:string,state:string,knownNeighborhoods:readonly string[]=[]):{partial:Record<string,string>;address?:Record<string,string>;error?:string}{
 const partial={...previous};const raw=text.trim();const map=incomingMap(raw);if(map)partial.mapUrl=map;
 const finish=()=>{
  // Reconfirm coordinates only if an already known street, number or neighborhood changes.
  if(!map&&previous.mapUrl&&['street','number','neighborhood'].some(k=>previous[k]&&partial[k]!==previous[k]))delete partial.mapUrl;
  const a=parseCheckoutAddress([partial.zipCode||'',partial.street,partial.number,partial.neighborhood,partial.complement||''].join('|'),city,state);
  return {partial,address:a?{...a,...(partial.reference?{reference:partial.reference}:{}),...(partial.mapUrl?{mapUrl:partial.mapUrl}:{})}:undefined};
 };
 const legacy=parseCheckoutAddress(raw.replace(/https?:\/\/[^\s<>]+/gi,'').trim(),city,state);if(legacy){Object.assign(partial,legacy);return finish();}
 if(raw.includes('|'))return {partial,error:'Não consegui entender esse trecho do endereço.'};
 let s=raw.replace(/https?:\/\/[^\s<>]+/gi,'').replace(/^\s*(?:meu endere[çc]o|endere[çc]o)\s*:?\s*/i,'').replace(/^\s*(?:fica na|fica no|moro na|moro no|é na|e na|é no|e no)\s+/i,'').trim();
 if(!s)return finish();
 // A checkout question, uncertainty or acknowledgement is not an address.
 const intent=checkoutCommand(s);
 if(/^(?:nao sei|nao lembro|nao tenho certeza|vou ver|vou mandar|ja mando|pera(?: ai)?|aguarde|um momento|qual (?:o |a )?|quanto |como |onde |por que |cad[eê] |me diz |me fala )/.test(intent)||/\?$/.test(s))return finish();
 s=s.replace(/\b(?:sem n[uú]mero|n[aã]o (?:tem|tenho) n[uú]mero|n[aã]o tem numera[çc][aã]o)\b/gi,'s/n').replace(/\bsem n[º°](?=\s|$|[,;])/gi,'s/n');
 const civilSuffix=s.match(/[,;\n]\s*([\p{L}][\p{L} .'-]+)\s*-\s*([A-Za-z]{2})(?=\s*[,;\n]|$)/u);if(civilSuffix){if(fold(civilSuffix[1])!==fold(city)||fold(civilSuffix[2])!==fold(state))return {partial:previous,error:`A loja entrega somente em ${city} - ${state}. Informe um endereço nessa cidade.`};s=s.replace(civilSuffix[0],'');}
 const explicitCity=s.match(/\b(?:cidade|munic[ií]pio)\s*:?\s*([^,;\n]+)(?=[,;\n]|$)/i);const explicitState=s.match(/\b(?:uf|estado)\s*:?\s*([a-z]{2})(?=[,;\n\s]|$)/i);
 if((explicitCity&&fold(explicitCity[1])!==fold(city))||(explicitState&&fold(explicitState[1])!==fold(state)))return {partial:previous,error:`A loja entrega somente em ${city} - ${state}. Informe um endereço nessa cidade.`};
 if(explicitCity)s=s.replace(explicitCity[0],'');if(explicitState)s=s.replace(explicitState[0],'');
 const cep=s.match(/\b(?:cep\s*:?\s*)?(\d{5}-?\d{3})\b/i);if(cep){partial.zipCode=cep[1];s=s.replace(cep[0],'');}
 const clean=(v:string)=>v.replace(/^[,;\s]+|[,;\s.]+$/g,'').replace(/^(?:é|e)\s+/i,'').trim();
 const put=(key:string,value:string)=>{const v=clean(value);if(!v)return false;const accepted=key==='reference'||key==='complement'?v.slice(0,160):addressAnswer(key,key==='number'?(spokenDigits(v)||v):v);if(!accepted)return false;partial[key]=accepted;return true;};
 // Segment explicit labels and leave any preceding unlabelled fields for contextual processing.
 const matches=[...s.matchAll(label)];const leading=matches.length?s.slice(0,matches[0].index):s;
 const remainder:string[]=[];
 for(let i=0;i<matches.length;i++){
  const m=matches[i],end=matches[i+1]?.index??s.length;const k=fold(m[1]);const key=k==='bairro'?'neighborhood':k.startsWith('n')?'number':k==='complemento'?'complement':'reference';
  const values=s.slice(m.index!+m[0].length,end).split(/[,;\n]+/).map(clean).filter(Boolean);
  if(key==='number'&&values[0]){const n=values[0].match(/^(\d+[a-z]?|s\/n)(?:\s+(.+))?$/i);if(n){put(key,n[1]);if(n[2])remainder.push(n[2]);}else put(key,values[0]);}
  else if(values[0])put(key,values[0]);
  remainder.push(...values.slice(1));
 }
 let parts=[...leading.split(/[,;\n]+/).map(clean).filter(Boolean),...remainder];
 // Only split an unlabelled suffix when it matches a registered, active neighborhood.
 // Preserve street names such as "Rua Jardim Ipiranga" when no street body remains.
 // While the street is still missing, also accept an unprefixed name with at
 // least two supplied name words before a registered neighborhood suffix.
 const collectingStreet=!partial.street&&nextAddressField(partial)==='street';
 if(parts.length&&(streetPrefix.test(parts[0])||collectingStreet&&!referencePrefix.test(parts[0]))&&!matches.some(m=>fold(m[1])==='bairro')){
  const words=parts[0].split(/\s+/);const suffixes=knownNeighborhoods.map(name=>({name,words:fold(name).split(/\s+/)})).filter(z=>z.words.length&&z.words.length<words.length).sort((a,b)=>b.words.length-a.words.length);
  const found=suffixes.find(z=>fold(words.slice(-z.words.length).join(' '))===z.words.join(' '));
  if(found){const street=words.slice(0,-found.words.length).join(' ');const namedStreet=streetPrefix.test(parts[0])?streetPrefix.test(street):collectingStreet&&(street.match(/\p{L}[\p{L}'’.-]*/gu)||[]).length>=2&&!!addressAnswer('street',street);if(namedStreet&&(!partial.neighborhood||fold(partial.neighborhood)===fold(found.name))&&put('neighborhood',found.name))parts[0]=street;}
 }
 // A number followed by a neighborhood can be given in one reply without punctuation.
 if(partial.street&&parts.length){const m=parts[0].match(/^(\d+[a-z]?|s\/n)\s+([\p{L}].+)$/iu);if(m&&!partial.neighborhood)parts=[m[1],m[2],...parts.slice(1)];}
 // Recognize an explicitly named street followed by a number and neighborhood; avoid numbered street names.
 if(parts.length===1&&streetPrefix.test(parts[0])){const m=parts[0].match(/^((?:rua|r\.|avenida|av\.?|travessa|tv\.|alameda|rodovia|estrada)\s+[\p{L}][\p{L} .'-]*?)\s+(\d+[a-z]?|s\/n)\s+([\p{L}].+)$/iu);if(m&&!/^(?:de|do|da|dos|das)\b/i.test(m[3]))parts=[m[1],m[2],m[3]];}
 // Detect street + house number, but not a street called “Rua 7”.
 if(parts.length){const m=parts[0].match(/^(.+?)\s+(\d+[a-z]?|s\/n)$/i);if(m&&!/^(?:rua|r\.|avenida|av\.?|travessa|tv\.|alameda|rodovia|estrada)$/i.test(m[1])&&!addressAnswer('number',parts[1]||'')&&(streetPrefix.test(parts[0])||!partial.street)&&!referencePrefix.test(parts[0]))parts=[m[1],m[2],...parts.slice(1)];}
 for(const value of parts){
  if(fold(value)===fold(city)||fold(value)===fold(state))continue;
  if(referencePrefix.test(value)){put(/^(?:casa |port[aã]o|bloco|apto|apartamento)/i.test(value)?'complement':'reference',value);continue;}
  if(streetPrefix.test(value)){put('street',value);continue;}
  const digits=spokenDigits(value);if(digits&&/^\d{8}$/.test(digits)){partial.zipCode=digits;continue;}
  if(put('number',value))continue;
  const expected=nextAddressField(partial);
  if(expected==='street'){put('street',value);continue;}
  // With a known street, a nonnumeric fragment can supply the neighborhood even before the number.
  if(!partial.neighborhood){put('neighborhood',value);continue;}
  // Never overwrite known fields from an unlabelled, ambiguous fragment.
 }
 return finish();
}
