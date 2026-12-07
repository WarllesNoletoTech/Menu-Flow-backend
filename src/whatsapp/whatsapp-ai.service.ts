import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { randomBytes, createHash } from 'crypto';
import { Category, DeliveryZone, Order, Payment, Product, Restaurant } from '../common/schemas';
import { RestaurantDevelopmentSettings } from '../restaurants/restaurant-development-settings.schema';
import { OrdersService, CheckoutInput, CheckoutItem } from '../orders/orders.service';
import { WhatsappConversation, WhatsappMessage } from './whatsapp.schemas';
import { WhatsappAiUsage } from './whatsapp-ai.schema';
import { aiMoney, aiWords, catalogPattern, isCatalogBrowse, parseAiItems, redactAI, estimatedAiCost, aiLimit, AiProduct, checkoutCommand, parseCheckoutAddress, aiOid, affirmative, naturalName, categoryMatch, splitCategoryCorrection, nextAddressField, addressAnswer, variantKey, shortVariantReply, productVariant, variantOptions, hasVariantChoices, variantSearchTerm, isProductQuestion, expandCatalogAliases, catalogRelevance } from './whatsapp-ai.logic';
import { AUDIO_MODEL, downloadVoice, transcribeVoice, voiceCost, VoiceError } from './whatsapp-audio';
import { SESSION_IDLE_MS } from './whatsapp-session';
import { requestIntent, AiRequestError, safeAiFailure } from './whatsapp-ai.provider';
import { botReply, isFixedBotCommand, isGreeting, isMenuRequest, greetingReply, menuHint, publicMenuBase } from './whatsapp.logic';

type Draft={items:CheckoutItem[];candidateIds?:string[];pendingRequest?:string;pendingQuestion?:string;pendingVariant?:string;stage?:'name'|'address'|'payment'|'change'|'fulfillment'|'confirm'|'choice';addressPartial?:Record<string,string>;customerName?:string;updatedAt?:number;fulfillment?:'DELIVERY'|'PICKUP';address?:Record<string,string>;paymentMethod?:string;needsChange?:boolean;changeForCents?:number;quote?:{code:string;pricing:{developmentFeeCents:number;totalCents:number};fingerprint:string;expires:number};pendingKey?:string;orderNumber?:string};
const dateKey=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Belem',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
// Match the current OrdersService checkout pricing rule exactly.
const price=(p:any)=>p.promotionalPriceCents??Math.round((p.promotionalPrice??p.price??0)*100);
const paymentLabel:Record<string,string>={PIX:'Pix',CASH:'Dinheiro',CREDIT_CARD:'Cartão de crédito',DEBIT_CARD:'Cartão de débito'};
const statusLabel:Record<string,string>={PENDING:'Aguardando aceite',ACCEPTED:'Aceito',PREPARING:'Em preparo',READY:'Pronto',OUT_FOR_DELIVERY:'Saiu para entrega',COMPLETED:'Concluído',CANCELLED:'Cancelado',REJECTED:'Recusado'};
@Injectable()
export class WhatsappAiService implements OnModuleInit {
 private readonly logger = new Logger(WhatsappAiService.name);
 constructor(@InjectModel(RestaurantDevelopmentSettings.name) private settings:Model<RestaurantDevelopmentSettings>,@InjectModel(Product.name) private products:Model<Product>,@InjectModel(Category.name) private categories:Model<Category>,@InjectModel(Payment.name) private payments:Model<Payment>,@InjectModel(DeliveryZone.name) private zones:Model<DeliveryZone>,@InjectModel(Order.name) private orders:Model<Order>,@InjectModel(WhatsappConversation.name) private conversations:Model<WhatsappConversation>,@InjectModel(WhatsappMessage.name) private messages:Model<WhatsappMessage>,@InjectModel(WhatsappAiUsage.name) private usage:Model<WhatsappAiUsage>,private checkout:OrdersService){}
 async onModuleInit(){await this.usage.init();}
 async enabled(rid:Types.ObjectId){return Boolean((await this.settings.findById(rid).select('aiEnabled').lean())?.aiEnabled);}
 ready(){return !!process.env.OPENAI_API_KEY?.trim()&&!!process.env.WHATSAPP_AI_MODEL?.trim();}
 orderPilot(){return process.env.WHATSAPP_AI_ORDER_PILOT==='true';}
 async expectsNumber(c:any){if(!this.orderPilot()||!await this.enabled(c.restaurantId))return false;const current=await this.conversations.findOne({_id:c._id,restaurantId:c.restaurantId}).select('+aiDraft').lean();const d=current?.aiDraft as unknown as Draft|undefined;return !!d&&!d.pendingKey&&!!d.items?.length&&(!d.updatedAt||Date.now()-d.updatedAt<SESSION_IDLE_MS)&&(d.stage==='change'||(d.stage==='address'&&nextAddressField(d.addressPartial)==='number'));}
 private async save(c:any,draft:Draft|null,confirmedKey?:string){const filter={_id:c._id,restaurantId:c.restaurantId,human:{$ne:true},optedOut:{$ne:true}};if(draft)await this.conversations.updateOne({...filter,'aiDraft.pendingKey':{$exists:false}},{$set:{aiDraft:{...draft,updatedAt:Date.now()}}});else await this.conversations.updateOne({...filter,'aiDraft.pendingKey':confirmedKey||{$exists:false}},{$unset:{aiDraft:1}});}
 async linkedOrders(c:any){
  // Older deployments already used a tenant-scoped idempotency key with the conversation ID.
  const prefix=`wa-ai:${String(c._id)}:`;
  const rawKeys: unknown[] = Array.isArray(c.activeOrderKeys) ? c.activeOrderKeys : [];
  const keys: string[] = rawKeys.filter((k): k is string => typeof k === 'string' && k.startsWith(prefix));
  if(keys.length){const orders=await this.orders.find({restaurantId:c.restaurantId,checkoutSource:'AI',idempotencyKey:{$in:keys}}).select('idempotencyKey status').lean();return keys.map(k=>orders.find(o=>o.idempotencyKey===k)?.status||'UNKNOWN');}
  if(c.sessionClosedAt||c.sessionCheckedAt)return [];
  // One-time discovery of in-flight legacy AI orders (not old completed purchases).
  const orders=await this.orders.find({restaurantId:c.restaurantId,checkoutSource:'AI',idempotencyKey:{$regex:`^${prefix}`},status:{$nin:['COMPLETED','CANCELLED','REJECTED']}}).select('idempotencyKey status').limit(100).lean();
  const found=orders.map(o=>o.idempotencyKey).filter((k):k is string=>!!k);
  if(found.length)await this.conversations.updateOne({_id:c._id,restaurantId:c.restaurantId},{$addToSet:{activeOrderKeys:{$each:found}}},{timestamps:false});
  return orders.map(o=>o.status);
 }
 async track(c:any){const row=await this.orders.findOne({restaurantId:c.restaurantId,phone:c.customerPhone}).sort({_id:-1}).select('orderNumber status').lean();return row?`Encontrei seu pedido! 😊 #${row.orderNumber} — ${statusLabel[row.status]||'Consulte a loja'}.`:'Não encontrei um pedido associado a este número nesta loja. Confira o link de acompanhamento do pedido ou peça um atendente.';}
 private async catalog(rid:Types.ObjectId,text:string,old:CheckoutItem[]=[],candidateIds:string[]=[]):Promise<AiProduct[]>{
  const cats=await this.categories.find({restaurantId:rid,active:true,archivedAt:{$exists:false}}).select('_id name').lean();const ids=[...new Set(old.map(i=>i.productId))];const correction=splitCategoryCorrection(text);const matching=catalogPattern([...new Set([...aiWords(correction.positive),...aiWords(expandCatalogAliases(correction.positive))])].slice(0,20));const scoped=cats.filter(x=>categoryMatch(correction.positive,x.name)&&!categoryMatch(correction.negative,x.name));
  const filter:any={restaurantId:rid,available:true,archivedAt:{$exists:false},categoryId:{$in:cats.map(x=>x._id)}};
  const fields='categoryId name description price priceCents promotionalPrice promotionalPriceCents addonGroups';
  const browse=isCatalogBrowse(text);
  // Keep existing cart products first, even when the query matches many products.
  const existing=ids.length?await this.products.find({...filter,_id:{$in:ids}}).select(fields).sort({_id:1}).limit(20).lean():[];
  const matches=matching?[{name:matching},{description:matching},{categoryId:{$in:cats.filter(x=>matching.test(x.name)).map(x=>x._id)}}]:[];
  const remaining=Math.max(0,20-existing.length);
  const found=remaining&&(browse||matches.length||scoped.length)?await this.products.find({...filter,_id:{$nin:ids},...(scoped.length?{categoryId:{$in:scoped.map(x=>x._id)}}:browse?{}:{$or:matches})}).select(fields).sort({featured:-1,order:1,_id:1}).limit(remaining).lean():[];
  const used=[...ids,...found.map(p=>String(p._id))];
  const candidates=candidateIds.filter(aiOid).filter(id=>!used.includes(id)).slice(0,20);
  const context=!scoped.length&&remaining>found.length&&candidates.length?await this.products.find({...filter,_id:{$in:candidates}}).select(fields).sort({_id:1}).limit(remaining-found.length).lean():[];
  const docs=[...existing,...found,...context];
  return docs.map(p=>({id:String(p._id),name:p.name.slice(0,100),category:cats.find(x=>String(x._id)===String(p.categoryId))?.name||'',description:(p.description||'').slice(0,160),priceCents:price(p),groups:(p.addonGroups||[]).slice(0,10).map(g=>({id:String(g._id),name:g.name.slice(0,80),min:g.required?Math.max(1,g.min||0):g.min||0,max:g.max??1,mode:g.pricingMode,addons:g.addons.slice(0,30).map(a=>({id:String(a._id),name:a.name.slice(0,80),priceCents:a.priceCents??Math.round(a.price*100)}))}))}));
 }
 async transcribe(c:any,message:any,connection:any,token:string){
  if(!this.ready()||!await this.enabled(c.restaurantId))throw new VoiceError('audio_disabled');
  const day=dateKey(),month=day.slice(0,7),rid=c.restaurantId,key=`audio:${message.key}`;
  const [daily,monthly,perChat]=await Promise.all([this.usage.countDocuments({restaurantId:rid,day}),this.usage.countDocuments({restaurantId:rid,month}),this.usage.countDocuments({restaurantId:rid,conversationId:c._id,day})]);
  if(daily>=aiLimit(process.env.WHATSAPP_AI_DAILY_CALLS,200,10000)||monthly>=aiLimit(process.env.WHATSAPP_AI_MONTHLY_CALLS,3000,200000)||perChat>=aiLimit(process.env.WHATSAPP_AI_CONVERSATION_CALLS,20,100))throw new VoiceError('audio_quota');
  const {bytes,seconds}=await downloadVoice(message.mediaId,connection.phoneNumberId,process.env.WHATSAPP_GRAPH_VERSION!,token);
  // Reserve before a paid request. An uncertain/crashed request is not automatically repeated.
  await this.usage.create({restaurantId:rid,conversationId:c._id,key,day,month,model:AUDIO_MODEL,kind:'AUDIO',audioSeconds:seconds});
  try{
   const text=await transcribeVoice(bytes,process.env.OPENAI_API_KEY!.trim());
   await this.usage.updateOne({key},{$set:{status:'OK',estimatedCostBrl:voiceCost(seconds,Number(process.env.WHATSAPP_AI_USD_BRL))}});
   return {text,seconds};
  }catch(e){await this.usage.updateOne({key},{$set:{status:'UNCONFIRMED'}});throw e;}
 }
 private async infer(c:any,message:any,products:AiProduct[],old:CheckoutItem[],draft:Draft,selectedVariant?:string):Promise<any|null>{
  const model=process.env.WHATSAPP_AI_MODEL?.trim();if(!this.ready()||!model){this.logger.warn('IA: configuração ausente');return null;}const day=dateKey(),month=day.slice(0,7);const rid=c.restaurantId;
  const [daily,monthly,perChat]=await Promise.all([this.usage.countDocuments({restaurantId:rid,day}),this.usage.countDocuments({restaurantId:rid,month}),this.usage.countDocuments({restaurantId:rid,conversationId:c._id,day})]);
  if(daily>=aiLimit(process.env.WHATSAPP_AI_DAILY_CALLS,200,10000)||monthly>=aiLimit(process.env.WHATSAPP_AI_MONTHLY_CALLS,3000,200000)||perChat>=aiLimit(process.env.WHATSAPP_AI_CONVERSATION_CALLS,20,100)){this.logger.warn(`IA: limite de chamadas atingido loja=${rid}`);return null;}
  try{await this.usage.create({restaurantId:rid,conversationId:c._id,key:message.key,day,month,model});}catch(e:any){if(e.code===11000){this.logger.warn(`IA: reserva duplicada loja=${rid}`);return null;}throw e;}
  try{
   const data={request:redactAI(message.text),selectedVariant:selectedVariant?variantSearchTerm(selectedVariant):undefined,recent:draft.pendingRequest?[draft.pendingRequest]:[],lastQuestion:draft.pendingQuestion||'',candidateIds:draft.candidateIds||[],products:[...products],currentCart:old.map(x=>({productId:x.productId,quantity:x.quantity,addons:x.addons||[],observation:x.observation||''}))};
   // Bound the context without dropping any cart product. Never truncate an add-on list mid-item.
   const cartIds=new Set(old.map(x=>x.productId));
   let encoded=JSON.stringify(data);
   while(encoded.length>36000){let index=data.products.length-1;while(index>=0&&cartIds.has(data.products[index].id))index--;if(index<0)break;data.products.splice(index,1);encoded=JSON.stringify(data);}
   if(encoded.length>36000)throw new AiRequestError('context_limit');
   const result=await requestIntent(model,process.env.OPENAI_API_KEY!.trim(),encoded);
   const i=result.inputTokens,o=result.outputTokens;
   const cost=estimatedAiCost(i,o,Number(process.env.WHATSAPP_AI_INPUT_USD_PER_MILLION),Number(process.env.WHATSAPP_AI_OUTPUT_USD_PER_MILLION),Number(process.env.WHATSAPP_AI_USD_BRL));
   await this.usage.updateOne({key:message.key},{$set:{status:'OK',inputTokens:i,outputTokens:o,estimatedCostBrl:cost}});
   return result.intent;
  }catch(e){const failure=safeAiFailure(e);this.logger.warn(`IA: ${JSON.stringify(failure)} loja=${rid}`);await this.usage.updateOne({key:message.key},{$set:{status:'UNCONFIRMED'}});return null;}
 }
 async diagnose(){
  const model=process.env.WHATSAPP_AI_MODEL?.trim()||'';const started=Date.now();
  if(!this.ready())return {ok:false,structuredResponse:false,model,elapsedMs:0,code:'configuration_missing'};
  // A specific price question removes the ambiguity between MENU and SEARCH.
  const expectedProductId='000000000000000000000001';
  try{
   const result=await requestIntent(model,process.env.OPENAI_API_KEY!.trim(),JSON.stringify({request:'Quanto custa o Hambúrguer teste?',recent:[],products:[{id:expectedProductId,name:'Hambúrguer teste',description:'',priceCents:1500,groups:[]},{id:'000000000000000000000002',name:'Suco teste',description:'',priceCents:700,groups:[]}],currentCart:[]}));
   const received=result.intent;
   const productMatched=received.productIds.length===1&&received.productIds[0]===expectedProductId;
   const ok=received.intent==='SEARCH'&&productMatched&&received.items.length===0;
   const detail={ok,structuredResponse:true,model,elapsedMs:Date.now()-started,intent:received.intent,expectedIntent:'SEARCH',productMatched,inputTokens:result.inputTokens,outputTokens:result.outputTokens};
   if(!ok){this.logger.warn(`IA diagnóstico: intenção=${received.intent} produtoCorreto=${productMatched}`);return {...detail,code:'unexpected_test_intent'};}
   return detail;
  }catch(e){const failure=safeAiFailure(e);this.logger.warn(`IA diagnóstico: ${JSON.stringify(failure)}`);return {ok:false,structuredResponse:false,model,elapsedMs:Date.now()-started,...failure};}
 }
 private async cartProducts(c:any,d:Draft){return this.catalog(c.restaurantId,'',d.items);}
 private summary(items:CheckoutItem[],products:AiProduct[]){return items.map(i=>{const p=products.find(x=>x.id===i.productId);return `${i.quantity}× ${p?.name||'Produto indisponível'}${i.addons?.length?' ('+i.addons.map(a=>p?.groups.find(g=>g.id===a.groupId)?.addons.find(x=>x.id===a.addonId)?.name||'adicional indisponível').join(', ')+')':''}${i.observation?' — '+i.observation:''}`;}).join('\n');}
 private async ask(c:any,d:Draft,stage:Draft['stage'],text:string){d.stage=stage;d.quote=undefined;await this.save(c,d);return text;}
 private async prepare(c:any,d:Draft,store:Restaurant){
  if(!d.items.length)return 'Me conta o que você gostaria de pedir! 😊';
  const products=await this.cartProducts(c,d);if(!parseAiItems(d.items.map(i=>({...i,addons:i.addons||[]})),products))return this.ask(c,d,'choice','Um item do pedido não está disponível. O que você gostaria de trocar?');
  const summary=this.summary(d.items,products);if(!d.fulfillment)return this.ask(c,d,'fulfillment',`${summary}\n\nVai ser para entrega ou retirada?`);
  if(d.fulfillment==='DELIVERY'&&!d.address){const field=nextAddressField(d.addressPartial);const questions={street:'Qual é a rua ou avenida da entrega?',number:'Qual é o número da casa ou estabelecimento?',neighborhood:'Qual é o bairro?',zipCode:'Qual é o CEP?'};return this.ask(c,d,'address',questions[field||'street']);}
  if(!d.paymentMethod){const pay=await this.payments.find({restaurantId:c.restaurantId,active:true}).select('method').lean();return this.ask(c,d,'payment',`Como prefere pagar? ${pay.map(p=>paymentLabel[p.method]||p.method).join(', ')||'Posso chamar alguém da equipe'}.`);}
  if(d.paymentMethod==='CASH'&&d.needsChange===undefined)return this.ask(c,d,'change','Vai precisar de troco? Se sim, para quanto?');
  if(!this.customerName(c,d))return this.ask(c,d,'name','Qual nome coloco no pedido? 😊');
  try{
   const input=this.checkoutInput(c,d);const p=await this.checkout.quote(String(c.restaurantId),input,'AI');if(d.needsChange&&(!d.changeForCents||d.changeForCents<p.totalCents)){d.needsChange=undefined;return this.ask(c,d,'change',`O total é ${aiMoney(p.totalCents)}. Para quanto precisa de troco?`);}
   const code=randomBytes(4).toString('hex').toUpperCase();d.stage='confirm';d.quote={code,pricing:{developmentFeeCents:p.developmentFeeCents,totalCents:p.totalCents},fingerprint:createHash('sha256').update(JSON.stringify({products,pricing:p})).digest('hex'),expires:Date.now()+10*60000};await this.save(c,d);
   const fees=[['Entrega',p.deliveryFeeCents],['Taxa de serviço',p.customerServiceFeeCents],['Taxa de desenvolvimento',p.developmentFeeCents],['Desconto',-p.discountCents]] as const;
   return `Confere seu pedido? 😊\n${summary}\n${d.fulfillment==='DELIVERY'?'Entrega: '+[d.address?.street,d.address?.number,d.address?.neighborhood,d.address?.zipCode,d.address?.complement].filter(Boolean).join(', '):'Retirada no local'} · ${paymentLabel[d.paymentMethod]||d.paymentMethod}${d.needsChange?` (troco para ${aiMoney(d.changeForCents!)})`:''}\nNome: ${this.customerName(c,d)}\nProdutos: ${aiMoney(p.subtotalCents)}${fees.filter(([,n])=>n!==0).map(([label,n])=>`\n${label}: ${aiMoney(n)}`).join('')}\n*Total: ${aiMoney(p.totalCents)}*\n\nPosso enviar o pedido para a loja?`;
  }catch(e){return this.ask(c,d,'choice',`${e instanceof BadRequestException?e.message:'Não consegui validar o pedido agora.'} Quer ajustar algo ou falar com a equipe?`);}
 }
 private customerName(c:any,d:Draft):string { const name=String(d.customerName||c.customerName||'').trim();return /[\p{L}]{2}/u.test(name)?name.slice(0,100):''; }
 private checkoutInput(c:any,d:Draft):CheckoutInput{return {items:d.items,customerName:this.customerName(c,d),phone:c.customerPhone,fulfillment:d.fulfillment!,address:d.fulfillment==='DELIVERY'?d.address:undefined,paymentMethod:d.paymentMethod!,needsChange:d.needsChange===true,changeForCents:d.needsChange?d.changeForCents:undefined,confirmedPricing:d.quote?.pricing};}
 async respond(c:any,message:any,store:Restaurant,botData:Parameters<typeof botReply>[1]):Promise<{text:string;human?:boolean;optedOut?:boolean;source?:'AI'|'RULE'|'FALLBACK'}|null>{
  if(!await this.enabled(c.restaurantId))return null;
  if(typeof message.text !== 'string')return null;
  const text: string = message.text.trim();
  const command = checkoutCommand(text);const current=await this.conversations.findOne({_id:c._id,restaurantId:c.restaurantId}).select('+aiDraft').lean();let d=(current?.aiDraft as unknown as Draft|undefined)||{items:[]};const pilot=this.orderPilot();
  if(!d.pendingKey&&d.updatedAt&&Date.now()-d.updatedAt>=SESSION_IDLE_MS){await this.save(c,null);d={items:[]};}
  if(!this.ready() && !d.pendingKey && !d.items.length){if(isFixedBotCommand(text))return botReply(text,botData);this.logger.warn(`IA: configuração ausente loja=${c.restaurantId}`);return {text:`O atendimento inteligente está indisponível agora. Consulte o cardápio: ${botData.menuUrl} ou peça um atendente.`,source:'FALLBACK'};}
  if(pilot&&['novo pedido','quero fazer outro pedido','comecar de novo','reiniciar pedido'].includes(command)&&!d.pendingKey){await this.save(c,null);return {text:`Vamos começar um novo pedido! 😊 O que gostaria de pedir?${menuHint(botData.menuUrl)}`,source:'RULE'};}
  if(pilot&&['cancelar carrinho','cancelar meu carrinho','desistir','nao quero mais','cancelar o pedido','cancela o pedido'].includes(command)&&!d.pendingKey&&d.items.length){if(d.pendingKey)return {text:'Já existe uma confirmação em processamento. Peça um atendente antes de iniciar outro pedido.',human:true};await this.save(c,null);return {text:'Carrinho descartado. Nenhum novo pedido foi criado.'};}
  if(pilot&&(/^confirmar\s+[a-f0-9]{8}$/.test(command)||(affirmative(text)&&d.stage==='confirm'&&d.quote))){
   const code=/^confirmar\s+([a-f0-9]{8})$/.exec(command)?.[1]?.toUpperCase()||d.quote?.code;if(!d.quote||d.quote.code!==code)return {text:'Confirmação inválida. Quer revisar o pedido?'};if(!d.pendingKey&&d.quote.expires<Date.now())return {text:'Vou atualizar os valores antes de enviar.\n'+await this.prepare(c,d,store)};
   const key=`wa-ai:${c._id}:${d.quote.code}`;if(d.pendingKey&&d.pendingKey!==key)return {text:'Pedido em conferência. Peça um atendente.',human:true};
   try{
    if(!d.pendingKey){const products=await this.cartProducts(c,d);const p=await this.checkout.quote(String(c.restaurantId),this.checkoutInput(c,d),'AI');const fingerprint=createHash('sha256').update(JSON.stringify({products,pricing:p})).digest('hex');if(fingerprint!==d.quote.fingerprint){d.quote=undefined;await this.save(c,d);return {text:'O pedido sofreu alterações. Revise o novo resumo:\n'+await this.prepare(c,d,store)};}
     const claim=await this.conversations.updateOne({_id:c._id,restaurantId:c.restaurantId,human:{$ne:true},optedOut:{$ne:true},'aiDraft.quote.code':code,'aiDraft.pendingKey':{$exists:false}},{$set:{'aiDraft.pendingKey':key}});if(!claim.modifiedCount)return {text:'Confirmação já em processamento ou atendimento humano ativo.'};d.pendingKey=key;}
    if(!await this.enabled(c.restaurantId))return {text:'O atendimento automático foi alterado. Peça um atendente.',human:true};
    const live=await this.conversations.findOne({_id:c._id,restaurantId:c.restaurantId,human:{$ne:true},optedOut:{$ne:true},'aiDraft.pendingKey':key}).lean();if(!live)return {text:'A loja assumiu seu atendimento.',human:true};
    const order=await this.checkout.create(String(c.restaurantId),this.checkoutInput(c,d),undefined,key,'AI');
    await this.conversations.updateOne({_id:c._id,restaurantId:c.restaurantId},{$addToSet:{activeOrderKeys:key}});
    // Keep an acknowledgement keyed to the quote; repeated CONFIRMAR never creates another order.
    const response=`Prontinho! 😊 Pedido #${order.orderNumber} enviado à loja. Total: ${aiMoney(order.totalCents??d.quote!.pricing.totalCents)}. Aguarde o aceite da equipe.
Acompanhe seu pedido: ${publicMenuBase()}${order.trackingUrl}`;
    await this.messages.updateOne({key:`bot:${message.key}`},{$setOnInsert:{restaurantId:c.restaurantId,conversationId:c._id,key:`bot:${message.key}`,direction:'OUT',text:response,status:'pending',source:'RULE'}},{upsert:true});
    await this.save(c,null,key);return {text:response};
   }catch{ return {text:'Não consegui confirmar o resultado do pedido com segurança. A equipe poderá verificar antes de um novo pedido. Aguarde o atendimento.',human:true}; }
  }
  if(d.pendingKey)return {text:'Há uma confirmação em conferência. Peça um atendente para evitar pedidos duplicados.',human:true};
  if(pilot&&d.items.length){
   // Any reply other than an explicit acceptance invalidates the previous quote.
   if(d.quote){d.quote=undefined;d.stage=undefined;await this.save(c,d);if(/^(nao|agora nao|ainda nao)$/.test(command))return {text:'Tudo bem! O que você gostaria de alterar?'};}
   let changed=false;
   if(['entrega','retirada'].includes(command)){
    if(command==='entrega'&&!botData.deliveryEnabled)return {text:'Hoje a entrega não está disponível. Você prefere retirar na loja?'};
    if(command==='retirada'&&!botData.pickupEnabled)return {text:'A retirada não está disponível. Podemos combinar a entrega?'};
    const fulfillment=command==='entrega'?'DELIVERY':'PICKUP';if(d.fulfillment!==fulfillment){d.address=undefined;d.addressPartial=undefined;}d.fulfillment=fulfillment;changed=true;
   }
   else if(command.startsWith('endereco ')||(d.fulfillment==='DELIVERY'&&text.includes('|'))){
    if(!botData.deliveryEnabled)return {text:'A entrega está indisponível agora.'};
    const address=parseCheckoutAddress(text,store.city||'',store.state||'');if(!address)return {text:await this.prepare(c,d,store)};
    d.address=address;d.fulfillment='DELIVERY';changed=true;
   }
   else if(command.startsWith('nome ')||d.stage==='name'&&!isFixedBotCommand(text)&&naturalName(text)){const name=naturalName(text);if(!name)return {text:'Qual é seu nome, por favor?'};d.customerName=name;changed=true;}
   else if(command.startsWith('pagamento ')){const method=command.slice(10).toUpperCase();if(!Object.hasOwn(paymentLabel,method)||!await this.payments.exists({restaurantId:c.restaurantId,active:true,method}))return {text:'Essa forma de pagamento não está disponível. Qual outra forma de pagamento você prefere?'};d.paymentMethod=method;d.needsChange=method==='CASH'?undefined:false;d.changeForCents=undefined;changed=true;}
   else if(command==='sem troco'||/^troco \d{1,6}([,.]\d{1,2})?$/.test(command)){if(d.paymentMethod!=='CASH')return {text:'Troco só se aplica ao pagamento em dinheiro.'};d.needsChange=command!=='sem troco';d.changeForCents=d.needsChange?Math.round(Number(command.slice(6).replace(',','.'))*100):undefined;changed=true;}
   else if(d.stage==='change'&&/^\d{1,6}([,.]\d{1,2})?$/.test(command)){d.needsChange=true;d.changeForCents=Math.round(Number(command.replace(',','.'))*100);changed=true;}
   else if(d.stage==='change'&&command==='nao'){d.needsChange=false;d.changeForCents=undefined;changed=true;}
   else if(d.stage==='address'&&(!isFixedBotCommand(text)||(/^\d+$/.test(command)&&nextAddressField(d.addressPartial)==='number'))){
    const field=nextAddressField(d.addressPartial);const value=field&&addressAnswer(field,text);
    if(value&&field){d.addressPartial={...(d.addressPartial||{}),[field]:value};if(!nextAddressField(d.addressPartial)){const a=d.addressPartial;d.address=parseCheckoutAddress([a.zipCode,a.street,a.number,a.neighborhood].join('|'),store.city||'',store.state||'')||undefined;}changed=true;}
    else return {text:await this.prepare(c,d,store)};
   }
   else if(command==='resumo')return {text:await this.prepare(c,d,store)};
   if(d.stage==='name'&&!changed&&!isFixedBotCommand(text)&&!/\b(trocar|adicionar|remover|quero|pizza|esfiha|hamburguer)\b/.test(command))return {text:'Qual nome coloco no pedido? 😊'};
   if(changed){d.quote=undefined;d.pendingRequest=undefined;d.pendingQuestion=undefined;d.pendingVariant=undefined;await this.save(c,d);return {text:await this.prepare(c,d,store)};}
  }
  if(pilot&&['resumo','meu carrinho','ver carrinho','ver pedido','finalizar pedido','finalizar'].includes(command))return {text:await this.prepare(c,d,store)};
  if(pilot&&/^(endereco |pagamento |troco |sem troco$)/.test(command))return {text:'Adicione produtos ao carrinho antes de informar endereço ou pagamento.'};
  
  if(isMenuRequest(text)){if(pilot&&['pedido','pedir','fazer pedido','quero fazer um pedido'].includes(command))return {text:`Claro! 😊 Me diga o que gostaria de pedir.${menuHint(botData.menuUrl)}`,source:'RULE'};return {...botReply('1',botData),source:'RULE'};}
  if(isFixedBotCommand(text)){
   if(isGreeting(text))return {text:greetingReply(botData,true,pilot),source:'RULE'};
   return botReply(text,botData);
  }
  if(!this.ready())return {text:'Não consegui consultar o cardápio agora. Você pode pedir um resumo ou falar com a equipe.',source:'FALLBACK'};
  if(affirmative(text)&&!d.items.length&&d.stage!=='choice')return {text:'Quer fazer um novo pedido? Me diga o que gostaria de pedir.'};
  const correction=splitCategoryCorrection(text);
  const inChoice=d.stage==='choice'&&!!d.pendingRequest&&!correction.negative;
  const shortVariant=inChoice?shortVariantReply(text):undefined;
  const queryText=inChoice?`${d.pendingRequest} ${shortVariant?variantSearchTerm(shortVariant):text}`:text;
  let products=await this.catalog(c.restaurantId,queryText,d.items,d.candidateIds||[]);
  // Explicit correction (pizza, not esfiha): remove only the rejected category, never unrelated items.
  if(pilot&&correction.negative&&correction.positive){const rejected=new Set(products.filter(p=>p.category&&categoryMatch(correction.negative,p.category)&&!categoryMatch(correction.positive,p.category)).map(p=>p.id));if(d.items.some(i=>rejected.has(i.productId))){d.items=d.items.filter(i=>!rejected.has(i.productId));d.quote=undefined;d.stage=undefined;d.pendingRequest=undefined;d.pendingQuestion=undefined;d.pendingVariant=undefined;d.candidateIds=[];await this.save(c,d);products=products.filter(p=>!rejected.has(p.id));}}
  const currentScope=products.filter(p=>p.category&&categoryMatch(correction.positive,p.category));
  const priorScope=d.stage==='choice'&&d.pendingRequest?products.filter(p=>p.category&&categoryMatch(d.pendingRequest!,p.category)):[];
  const scoped=currentScope.length?currentScope:priorScope;
  const explicitFamily=/\b(pizzas?|esfihas?|hamburguer(?:es)?)\b/.exec(correction.positive)?.[1];
  const family=explicitFamily?.startsWith('pizza')?'pizza':explicitFamily?.startsWith('esfiha')?'esfiha':explicitFamily?'hamburguer':'';
  const baseChoices=scoped.length?scoped:family?products.filter(p=>categoryMatch(family,p.category||'')||categoryMatch(family,p.name)):products;
  // Exact variant selection is based on current catalog context, never on a guessed ID.
  const candidateScope=baseChoices.filter(p=>d.candidateIds?.includes(p.id));
  const explicitSize=shortVariant||((currentScope.length||family||inChoice||baseChoices.length===1)?variantKey(text):undefined);
  const newCategory=currentScope.length>0&&priorScope.length>0&&!currentScope.some(p=>priorScope.some(q=>q.id===p.id));
  const requestedSize=explicitSize||(!newCategory&&inChoice?d.pendingVariant:undefined);
  // Allow changing an already selected size; narrow to prior category, not a stale one-item candidate list.
  const variantScope=inChoice&&shortVariant&&candidateScope.some(p=>productVariant(p)===requestedSize)?candidateScope:baseChoices;
  const sizeChoices=requestedSize?variantScope.filter(p=>productVariant(p)===requestedSize):[];
  const hasNamedVariants=variantScope.some(p=>!!productVariant(p));
  const missingVariant=!!requestedSize&&hasNamedVariants&&!sizeChoices.length&&(!inChoice||!variantScope.some(p=>p.groups.some(g=>g.addons.some(a=>variantKey(a.name)===requestedSize))));
  if(missingVariant){return {text:this.catalogReply(variantScope,botData.menuUrl,'Não encontrei esse tamanho ou variante. Temos estas opções:',false),source:'RULE'};}
  const choicesForRequest=variantOptions([...(sizeChoices.length?sizeChoices:baseChoices)].sort((a,b)=>catalogRelevance(b,queryText)-catalogRelevance(a,queryText)));
  const groupVariant=!!requestedSize&&choicesForRequest.some(p=>p.groups.some(g=>g.addons.some(a=>variantKey(a.name)===requestedSize)));
  const requiresVariant=!requestedSize&&hasVariantChoices(choicesForRequest)&&!isProductQuestion(text)&&(!inChoice||shortVariantReply(text)===undefined);

  if(family&&!choicesForRequest.length)return {text:`Não encontrei essa opção no cardápio. Quer escolher outra?${menuHint(botData.menuUrl)}`,source:'RULE'};
  // Keep the already accepted cart available to the model, but don't offer unrelated items as choices.
  // Remove unrelated variants from the model context, preserving already accepted items for edits.
  const allowedContextIds=new Set([...choicesForRequest.map(p=>p.id),...d.items.map(i=>i.productId)]);
  const modelProducts=products.filter(p=>allowedContextIds.has(p.id));
  const result=await this.infer(c,message,modelProducts,d.items,d,sizeChoices.length||groupVariant?requestedSize:undefined);
  if(!result){
   if(isCatalogBrowse(text)||choicesForRequest.length){const answer=this.catalogReply(choicesForRequest,botData.menuUrl,'Posso mostrar algumas opções.',!!sizeChoices.length,queryText);d.candidateIds=choicesForRequest.slice(0,20).map(p=>p.id);d.pendingVariant=sizeChoices.length||groupVariant?requestedSize:undefined;d.pendingRequest=redactAI(queryText);d.pendingQuestion=answer.slice(0,500);d.stage='choice';await this.save(c,d);return {text:answer,source:'FALLBACK'};}
   return {text:`Não consegui interpretar sua mensagem agora. Consulte o cardápio: ${botData.menuUrl} ou peça um atendente.`,source:'FALLBACK'};
  }
  switch(result.intent){case 'HOURS':return {...botReply('2',botData),source:'AI'};case 'DELIVERY':{const r=botReply('3',botData);const zones=await this.zones.find({restaurantId:c.restaurantId,active:true}).select('name fee feeCents').limit(5).lean();const matching=zones.filter(z=>categoryMatch(text,z.name));return {text:r.text+(matching.length?'\n'+matching.map(z=>`${z.name}: ${aiMoney(z.feeCents??Math.round(z.fee*100))}`).join('\n'):''),source:'AI'};}case 'TRACK':return {text:await this.track(c),source:'AI'};case 'HUMAN':return {...botReply('4',botData),source:'AI'};case 'MENU':if(requestedSize||requiresVariant)break;return isCatalogBrowse(text)?{text:this.catalogReply(choicesForRequest,botData.menuUrl),source:'AI'}:{...botReply('1',botData),source:'AI'};case 'CART':{if(requiresVariant||isProductQuestion(text))break;if(!pilot)return {text:this.catalogReply(choicesForRequest,botData.menuUrl,'Posso ajudar a escolher!'),source:'AI'};const items=parseAiItems(result.items,products);const allowedNewIds=new Set([...choicesForRequest.map(p=>p.id),...d.items.map(i=>i.productId)]);if(items&&items.every(i=>allowedNewIds.has(i.productId))&&(!groupVariant||!requestedSize||items.some(i=>choicesForRequest.some(p=>p.id===i.productId&&p.groups.some(g=>g.addons.some(a=>variantKey(a.name)===requestedSize&&i.addons?.some(x=>x.groupId===g.id&&x.addonId===a.id))))))){d={...d,items,quote:undefined,pendingRequest:undefined,pendingQuestion:undefined,pendingVariant:undefined,candidateIds:items.map(i=>i.productId)};await this.save(c,d);return {text:await this.prepare(c,d,store),source:'AI'};}break;}}
  const selected=Array.isArray(result.productIds)?choicesForRequest.filter(p=>result.productIds.includes(p.id)):[];
  const choices=requiresVariant||sizeChoices.length||hasVariantChoices(choicesForRequest)?choicesForRequest:selected.length?selected:choicesForRequest;
  const clarify=result.intent==='ASK'||result.intent==='CART'||!!sizeChoices.length;
  const answer=this.catalogReply(choices,botData.menuUrl,clarify?'Claro! 😊':'Temos estas opções! 😊',clarify,queryText);
  d.candidateIds=choices.slice(0,20).map(p=>p.id);d.pendingVariant=sizeChoices.length||groupVariant?requestedSize:undefined;d.pendingRequest=redactAI([inChoice&&!newCategory?d.pendingRequest:undefined,text].filter(Boolean).join(' / ')).slice(-600);d.pendingQuestion=answer.slice(0,500);d.stage='choice';await this.save(c,d);
  return {text:answer,source:'AI'};
 }
 private catalogReply(products:AiProduct[],url:string,intro='Temos estas opções! 😊',details=false,context=''){
  const display=variantOptions(products).slice(0,4);if(!display.length)return `Não encontrei essa opção. O que você gostaria de pedir?${menuHint(url)}`;
  if(details&&display.length===1){const p=display[0];const group=p.groups.find(g=>g.min>0&&!g.addons.some(a=>categoryMatch(context,a.name)))||p.groups.find(g=>g.min>0);if(group){const options=group.addons.slice(0,5).map(a=>`${a.name}${a.priceCents?` (+${aiMoney(a.priceCents)})`:''}`).join(', ');const label=group.name.toLowerCase();const question=/sabores?|sabor/.test(label)?'Qual sabor você prefere?':/borda/.test(label)?'Qual borda você prefere?':`Qual opção de ${label} você prefere?`;return `${p.name} — ${aiMoney(p.priceCents)}\n${question} ${group.max>1?`Pode escolher até ${group.max}. `:''}Temos ${options}${group.addons.length>5?' e outras opções':''}.${menuHint(url)}`;}return `${p.name} — ${aiMoney(p.priceCents)}\nQuer incluir no pedido?${menuHint(url)}`;}
  const variants=hasVariantChoices(display);const measure=variants&&display.every(p=>productVariant(p)?.includes(':'));const pizza=display.every(p=>/pizza/i.test(p.name)||/pizza/i.test(p.category||''));
  return `${intro}\n${display.map(p=>`• ${p.name} — ${aiMoney(p.priceCents)}`).join('\n')}\n${measure?'Qual volume ou peso você prefere?':variants||pizza?'Qual tamanho você prefere?':'Qual você prefere?'}${menuHint(url)}`;
 }
 async stats(rid?:string){
  const month=dateKey().slice(0,7),start=new Date(`${month}-01T03:00:00.000Z`);const match:any={month};if(rid)match.restaurantId=new Types.ObjectId(rid);
  const [usage,orders]=await Promise.all([
   this.usage.aggregate([{$match:match},{$group:{_id:{restaurant:'$restaurantId',conversation:'$conversationId'},requests:{$sum:1},audioRequests:{$sum:{$cond:[{$eq:['$kind','AUDIO']},1,0]}},audioSeconds:{$sum:'$audioSeconds'},inputTokens:{$sum:'$inputTokens'},outputTokens:{$sum:'$outputTokens'},estimatedCostBrl:{$sum:'$estimatedCostBrl'},unconfirmed:{$sum:{$cond:[{$eq:['$status','OK']},0,1]}},unpriced:{$sum:{$cond:[{$eq:['$estimatedCostBrl',null]},1,0]}}}},{$group:{_id:'$_id.restaurant',conversations:{$sum:1},requests:{$sum:'$requests'},audioRequests:{$sum:'$audioRequests'},audioSeconds:{$sum:'$audioSeconds'},inputTokens:{$sum:'$inputTokens'},outputTokens:{$sum:'$outputTokens'},estimatedCostBrl:{$sum:'$estimatedCostBrl'},unconfirmed:{$sum:'$unconfirmed'},unpriced:{$sum:'$unpriced'}}},{$lookup:{from:'restaurants',localField:'_id',foreignField:'_id',as:'store'}},{$project:{requests:1,audioRequests:1,audioSeconds:1,conversations:1,inputTokens:1,outputTokens:1,estimatedCostBrl:1,unconfirmed:1,unpriced:1,restaurantName:{$arrayElemAt:['$store.name',0]}}},{$sort:{requests:-1}},{$limit:200}]),
   this.orders.aggregate([{$match:{checkoutSource:'AI',createdAt:{$gte:start},...(rid?{restaurantId:new Types.ObjectId(rid)}:{})}},{$group:{_id:'$restaurantId',orders:{$sum:1},completed:{$sum:{$cond:[{$eq:['$status','COMPLETED']},1,0]}},receivedFeeCents:{$sum:{$cond:[{$and:[{$ne:[{$ifNull:['$developmentFeeReceivedAt',null]},null]},{$eq:[{$ifNull:['$developmentFeeRefundedAt',null]},null]}]},'$developmentFeeCents',0]}}}}])
  ]);
  const map=new Map(orders.map((o:any)=>[String(o._id),o]));return usage.map((u:any)=>{const o=map.get(String(u._id))||{};const complete=o.completed||0;return {...u,orders:o.orders||0,completed:complete,receivedFeeCents:o.receivedFeeCents||0,averageCostBrl:complete>0&&!u.unconfirmed&&!u.unpriced?u.estimatedCostBrl/complete:null,estimatedMarginBrl:!u.unconfirmed&&!u.unpriced?(o.receivedFeeCents||0)/100-u.estimatedCostBrl:null};});
 }
}
