import { coordinatesMap } from '../common/delivery-map';
import { SESSION_IDLE_MS } from './whatsapp-session';

export const locationQuestion='Pode me enviar a localização da entrega pelo WhatsApp? 📍 Toque em anexar (+ ou clipe), depois em Localização e em Enviar sua localização atual. Não precisa compartilhar em tempo real. Se não conseguir, diga “sem localização”.';
export const unavailableLocationText='[Localização não recebida]';
const unsupportedText='[Mensagem não textual: consulte o atendimento humano]';

/** Only persist validated fixed coordinates. Live markers are defensive: Meta may instead send an unsupported message. */
export function incomingLocation(message:any):{text:string;incomingKind?:'location_unavailable'|'unsupported'}|undefined {
 const location=message?.location;
 const explicitlyLive=message?.type==='live_location'||(message?.type==='location'&&(location?.live===true||location?.is_live===true||location?.type==='live'));
 if(explicitlyLive)return {text:unavailableLocationText,incomingKind:'location_unavailable'};
 if(message?.type==='location'){
  const map=coordinatesMap(location?.latitude,location?.longitude);
  return map?{text:map}:{text:unavailableLocationText,incomingKind:'location_unavailable'};
 }
 if(['unsupported','unknown'].includes(message?.type))return {text:unsupportedText,incomingKind:'unsupported'};
 return undefined;
}

export function awaitingFixedLocation(d:any,now=Date.now()):boolean {
 return !!d&&!d.pendingKey&&(!d.updatedAt||now-d.updatedAt<SESSION_IDLE_MS)&&d.stage==='location'&&d.fulfillment==='DELIVERY'&&Array.isArray(d.items)&&d.items.length>0&&!!(d.address?.street&&d.address?.number&&d.address?.neighborhood);
}
export function fixedLocationRecovery(canSkip:boolean):string {
 return 'Não consegui receber a localização. 📍 Envie sua localização atual (fixa): toque em anexar (+ ou clipe), em Localização e em Enviar sua localização atual. Não envie a localização em tempo real.'+(canSkip?' Se não conseguir, diga “sem localização” e seguimos com o endereço informado.':'');
}
export function locationRecoveryReply(message:{text?:string;incomingKind?:string},draft:any):string|undefined {
 const waiting=awaitingFixedLocation(draft);
 if(message.incomingKind==='location_unavailable')return fixedLocationRecovery(waiting);
 // Meta may not identify the unsupported media. Only interpret it as a possible location
 // when the checkout is explicitly waiting for a location; never claim that it was live.
 if(waiting&&(message.incomingKind==='unsupported'||(!message.incomingKind&&message.text===unsupportedText)))return fixedLocationRecovery(true);
 return undefined;
}
