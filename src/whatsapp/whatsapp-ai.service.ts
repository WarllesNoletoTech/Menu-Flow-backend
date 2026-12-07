import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { randomBytes, createHash } from 'crypto';
import { Category, DeliveryZone, Order, Payment, Product, Restaurant } from '../common/schemas';
import { RestaurantDevelopmentSettings } from '../restaurants/restaurant-development-settings.schema';
import { OrdersService, CheckoutInput, CheckoutItem } from '../orders/orders.service';
import { WhatsappConversation, WhatsappMessage } from './whatsapp.schemas';
import { WhatsappAiUsage } from './whatsapp-ai.schema';
import { aiMoney, aiWords, catalogPattern, isCatalogBrowse, parseAiItems, redactAI, estimatedAiCost, aiLimit, AiProduct, checkoutCommand, parseCheckoutAddress, addonChoices, aiOid } from './whatsapp-ai.logic';
import { requestIntent, AiRequestError, safeAiFailure } from './whatsapp-ai.provider';
import { botReply, isFixedBotCommand, normalize } from './whatsapp.logic';

type Draft={items:CheckoutItem[];candidateIds?:string[];customerName?:string;updatedAt?:number;fulfillment?:'DELIVERY'|'PICKUP';address?:Record<string,string>;paymentMethod?:string;needsChange?:boolean;changeForCents?:number;quote?:{code:string;pricing:{developmentFeeCents:number;totalCents:number};fingerprint:string;expires:number};pendingKey?:string;orderNumber?:string};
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
 private async save(c:any,draft:Draft|null,confirmedKey?:string){const filter={_id:c._id,restaurantId:c.restaurantId,human:{$ne:true},optedOut:{$ne:true}};if(draft)await this.conversations.updateOne({...filter,'aiDraft.pendingKey':{$exists:false}},{$set:{aiDraft:{...draft,updatedAt:Date.now()}}});else await this.conversations.updateOne({...filter,'aiDraft.pendingKey':confirmedKey||{$exists:false}},{$unset:{aiDraft:1}});}
 async track(c:any){const row=await this.orders.findOne({restaurantId:c.restaurantId,phone:c.customerPhone}).sort({_id:-1}).select('orderNumber status').lean();return row?`Encontrei seu pedido! 😊 #${row.orderNumber} — ${statusLabel[row.status]||'Consulte a loja'}.`:'Não encontrei um pedido associado a este número nesta loja. Confira o link de acompanhamento do pedido ou fale com um atendente (opção 4).';}
 private async catalog(rid:Types.ObjectId,text:string,old:CheckoutItem[]=[],candidateIds:string[]=[]):Promise<AiProduct[]>{
  const cats=await this.categories.find({restaurantId:rid,active:true,archivedAt:{$exists:false}}).select('_id name').lean();const words=aiWords(text);const ids=[...new Set(old.map(i=>i.productId))];const matching=catalogPattern(words);
  const filter:any={restaurantId:rid,available:true,archivedAt:{$exists:false},categoryId:{$in:cats.map(x=>x._id)}};
  const fields='name description price priceCents promotionalPrice promotionalPriceCents addonGroups';
  const browse=isCatalogBrowse(text);
  // Keep existing cart products first, even when the query matches many products.
  const existing=ids.length?await this.products.find({...filter,_id:{$in:ids}}).select(fields).sort({_id:1}).limit(20).lean():[];
  const matches=matching?[{name:matching},{description:matching},{categoryId:{$in:cats.filter(x=>matching.test(x.name)).map(x=>x._id)}}]:[];
  const remaining=Math.max(0,20-existing.length);
  const found=remaining&&(browse||matches.length)?await this.products.find({...filter,_id:{$nin:ids},...(browse?{}:{$or:matches})}).select(fields).sort({featured:-1,order:1,_id:1}).limit(remaining).lean():[];
  const used=[...ids,...found.map(p=>String(p._id))];
  const candidates=candidateIds.filter(aiOid).filter(id=>!used.includes(id)).slice(0,6);
  const context=remaining>found.length&&candidates.length?await this.products.find({...filter,_id:{$in:candidates}}).select(fields).sort({_id:1}).limit(remaining-found.length).lean():[];
  const docs=[...existing,...found,...context];
  return docs.map(p=>({id:String(p._id),name:p.name.slice(0,100),description:(p.description||'').slice(0,160),priceCents:price(p),groups:(p.addonGroups||[]).slice(0,10).map(g=>({id:String(g._id),name:g.name.slice(0,80),min:g.required?Math.max(1,g.min||0):g.min||0,max:g.max??1,mode:g.pricingMode,addons:g.addons.slice(0,30).map(a=>({id:String(a._id),name:a.name.slice(0,80),priceCents:a.priceCents??Math.round(a.price*100)}))}))}));
 }
 private async infer(c:any,message:any,products:AiProduct[],old:CheckoutItem[]):Promise<any|null>{
  const model=process.env.WHATSAPP_AI_MODEL?.trim();if(!this.ready()||!model){this.logger.warn('IA: configuração ausente');return null;}const day=dateKey(),month=day.slice(0,7);const rid=c.restaurantId;
  const [daily,monthly,perChat]=await Promise.all([this.usage.countDocuments({restaurantId:rid,day}),this.usage.countDocuments({restaurantId:rid,month}),this.usage.countDocuments({restaurantId:rid,conversationId:c._id,day})]);
  if(daily>=aiLimit(process.env.WHATSAPP_AI_DAILY_CALLS,200,10000)||monthly>=aiLimit(process.env.WHATSAPP_AI_MONTHLY_CALLS,3000,200000)||perChat>=aiLimit(process.env.WHATSAPP_AI_CONVERSATION_CALLS,20,100)){this.logger.warn(`IA: limite de chamadas atingido loja=${rid}`);return null;}
  try{await this.usage.create({restaurantId:rid,conversationId:c._id,key:message.key,day,month,model});}catch(e:any){if(e.code===11000){this.logger.warn(`IA: reserva duplicada loja=${rid}`);return null;}throw e;}
  try{
   const history=await this.messages.find({restaurantId:rid,conversationId:c._id,direction:'IN',_id:{$lt:message._id}}).sort({_id:-1}).limit(4).select('text').lean();
   const data={request:redactAI(message.text),recent:history.reverse().filter(m=>! /^(endereco|nome|pagamento|troco|confirmar)\b/i.test(normalize(m.text))&&!m.text.includes('|')).map(m=>redactAI(m.text)),products:[...products],currentCart:old.map(x=>({productId:x.productId,quantity:x.quantity,addons:x.addons||[]}))};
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
 private async prepare(c:any,d:Draft,store:Restaurant){
  if(!d.items.length)return 'Ainda não temos itens no seu pedido. Me conta o que você gostaria de pedir! 😊';
  const products=await this.cartProducts(c,d);if(!parseAiItems(d.items.map(i=>({...i,addons:i.addons||[]})),products))return 'Algum item ou adicional do carrinho não está disponível. Diga o que deseja trocar.';
  const summary=this.summary(d.items,products);if(!d.fulfillment)return `${summary}\n\nVai ser para entrega ou retirada? Se quiser acrescentar algo, é só me dizer.`;
  if(d.fulfillment==='DELIVERY'&&!d.address)return `${summary}\n\nMe informe seu endereço em ${store.city||'nossa cidade'}: CEP | rua | número | bairro | complemento (se houver). Separe com | para eu não errar.`;
  if(!d.paymentMethod){const pay=await this.payments.find({restaurantId:c.restaurantId,active:true}).select('method').lean();return `${summary}\n\nComo deseja pagar? Envie ${pay.map(p=>paymentLabel[p.method]||p.method).join(', ')||'ATENDENTE'}.`;}
  if(d.paymentMethod==='CASH'&&d.needsChange===undefined)return `${summary}\n\nVai precisar de troco? Pode responder “sem troco” ou “troco para 100”.`;
  if(!this.customerName(c,d))return 'Qual nome coloco no pedido? Envie NOME seguido do seu nome, por favor. 😊';
  try{
   const input=this.checkoutInput(c,d);const p=await this.checkout.quote(String(c.restaurantId),input,'AI');if(d.needsChange&&(!d.changeForCents||d.changeForCents<p.totalCents))return `O total é ${aiMoney(p.totalCents)}. Envie TROCO com valor igual ou maior, ou SEM TROCO.`;
   const code=randomBytes(4).toString('hex').toUpperCase();d.quote={code,pricing:{developmentFeeCents:p.developmentFeeCents,totalCents:p.totalCents},fingerprint:createHash('sha256').update(JSON.stringify({products,pricing:p})).digest('hex'),expires:Date.now()+10*60000};await this.save(c,d);
   return `${summary}\n\nNome: ${this.customerName(c,d)}\n${d.fulfillment==='DELIVERY'?'Entrega: '+[d.address?.street,d.address?.number,d.address?.neighborhood,d.address?.zipCode,d.address?.complement].filter(Boolean).join(', '):'Retirada no local'}\nPagamento: ${paymentLabel[d.paymentMethod]||d.paymentMethod}${d.needsChange?` (troco para ${aiMoney(d.changeForCents!)})`:''}\nProdutos: ${aiMoney(p.subtotalCents)}\nEntrega: ${aiMoney(p.deliveryFeeCents)}\nDesconto: ${aiMoney(p.discountCents)}\nTaxa de serviço: ${aiMoney(p.customerServiceFeeCents)}\nTaxa de desenvolvimento: ${aiMoney(p.developmentFeeCents)}\nTOTAL: ${aiMoney(p.totalCents)}\n\nPara confirmar este pedido, envie CONFIRMAR ${code} em até 10 minutos. Para desistir, envie CANCELAR CARRINHO.`;
  }catch(e){return `${summary}\n\n${e instanceof BadRequestException?e.message:'Não consegui validar o pedido agora.'} Revise os dados ou fale com um atendente (4).`;}
 }
 private customerName(c:any,d:Draft):string { const name=String(d.customerName||c.customerName||'').trim();return /[\p{L}]{2}/u.test(name)?name.slice(0,100):''; }
 private checkoutInput(c:any,d:Draft):CheckoutInput{return {items:d.items,customerName:this.customerName(c,d),phone:c.customerPhone,fulfillment:d.fulfillment!,address:d.fulfillment==='DELIVERY'?d.address:undefined,paymentMethod:d.paymentMethod!,needsChange:d.needsChange===true,changeForCents:d.needsChange?d.changeForCents:undefined,confirmedPricing:d.quote?.pricing};}
 async respond(c:any,message:any,store:Restaurant,botData:Parameters<typeof botReply>[1]):Promise<{text:string;human?:boolean;optedOut?:boolean;source?:'AI'|'RULE'|'FALLBACK'}|null>{
  if(!await this.enabled(c.restaurantId))return null;
  if(typeof message.text !== 'string')return null;
  const text: string = message.text.trim();
  const command = checkoutCommand(text);const current=await this.conversations.findOne({_id:c._id,restaurantId:c.restaurantId}).select('+aiDraft').lean();let d=(current?.aiDraft as unknown as Draft|undefined)||{items:[]};const pilot=this.orderPilot();
  if(!d.pendingKey&&d.updatedAt&&Date.now()-d.updatedAt>24*3600000){await this.save(c,null);d={items:[]};}
  if(!this.ready() && !d.pendingKey && !d.items.length){if(isFixedBotCommand(text))return botReply(text,botData);this.logger.warn(`IA: configuração ausente loja=${c.restaurantId}`);return {text:`O atendimento inteligente está indisponível agora. Consulte o cardápio: ${botData.menuUrl} ou envie 4 para falar com a loja.`,source:'FALLBACK'};}
  if(pilot&&command==='cancelar carrinho'){if(d.pendingKey)return {text:'Já existe uma confirmação em processamento. Fale com a loja (4) antes de iniciar outro pedido.',human:true};await this.save(c,null);return {text:'Carrinho descartado. Nenhum novo pedido foi criado.'};}
  if(pilot&&/^confirmar\s+/.test(command)){
   const code=/^confirmar\s+([a-f0-9]{8})$/.exec(command)?.[1]?.toUpperCase();if(!d.quote||d.quote.code!==code||(!d.pendingKey&&d.quote.expires<Date.now()))return {text:'Confirmação inválida ou expirada. Envie RESUMO para revisar o carrinho.'};
   const key=`wa-ai:${c._id}:${d.quote.code}`;if(d.pendingKey&&d.pendingKey!==key)return {text:'Pedido em conferência. Fale com a loja (4).',human:true};
   try{
    if(!d.pendingKey){const products=await this.cartProducts(c,d);const p=await this.checkout.quote(String(c.restaurantId),this.checkoutInput(c,d),'AI');const fingerprint=createHash('sha256').update(JSON.stringify({products,pricing:p})).digest('hex');if(fingerprint!==d.quote.fingerprint){d.quote=undefined;await this.save(c,d);return {text:'O pedido sofreu alterações. Revise o novo resumo:\n'+await this.prepare(c,d,store)};}
     const claim=await this.conversations.updateOne({_id:c._id,restaurantId:c.restaurantId,human:{$ne:true},optedOut:{$ne:true},'aiDraft.quote.code':code,'aiDraft.pendingKey':{$exists:false}},{$set:{'aiDraft.pendingKey':key}});if(!claim.modifiedCount)return {text:'Confirmação já em processamento ou atendimento humano ativo.'};d.pendingKey=key;}
    if(!await this.enabled(c.restaurantId))return {text:'O atendimento automático foi alterado. Fale com a loja (4).',human:true};
    const live=await this.conversations.findOne({_id:c._id,restaurantId:c.restaurantId,human:{$ne:true},optedOut:{$ne:true},'aiDraft.pendingKey':key}).lean();if(!live)return {text:'A loja assumiu seu atendimento.',human:true};
    const order=await this.checkout.create(String(c.restaurantId),this.checkoutInput(c,d),undefined,key,'AI');
    // Keep an acknowledgement keyed to the quote; repeated CONFIRMAR never creates another order.
    const response=`Prontinho! 😊 Pedido #${order.orderNumber} enviado à loja. Total: ${aiMoney(order.totalCents??d.quote!.pricing.totalCents)}. Aguarde o aceite da equipe. Acompanhe: ${process.env.WHATSAPP_PUBLIC_MENU_URL?.replace(/\/+$/,'')}${order.trackingUrl}`;
    await this.messages.updateOne({key:`bot:${message.key}`},{$setOnInsert:{restaurantId:c.restaurantId,conversationId:c._id,key:`bot:${message.key}`,direction:'OUT',text:response,status:'pending',source:'RULE'}},{upsert:true});
    await this.save(c,null,key);return {text:response};
   }catch{ return {text:'Não consegui confirmar o resultado do pedido com segurança. A equipe poderá verificar antes de um novo pedido. Aguarde o atendimento.',human:true}; }
  }
  if(d.pendingKey)return {text:'Há uma confirmação em conferência. Fale com a loja (4) para evitar pedidos duplicados.',human:true};
  if(pilot&&d.items.length){
   let changed=false;
   if(['entrega','retirada'].includes(command)){
    if(command==='entrega'&&!botData.deliveryEnabled)return {text:'Hoje a entrega não está disponível. Você prefere retirar na loja?'};
    if(command==='retirada'&&!botData.pickupEnabled)return {text:'A retirada não está disponível. Podemos combinar a entrega?'};
    const fulfillment=command==='entrega'?'DELIVERY':'PICKUP';if(d.fulfillment!==fulfillment)d.address=undefined;d.fulfillment=fulfillment;changed=true;
   }
   else if(command.startsWith('endereco ')||(d.fulfillment==='DELIVERY'&&text.includes('|'))){
    if(!botData.deliveryEnabled)return {text:'A entrega está indisponível agora.'};
    const address=parseCheckoutAddress(text,store.city||'',store.state||'');if(!address)return {text:'Pode me enviar o endereço assim? CEP | rua | número | bairro | complemento (opcional).'};
    d.address=address;d.fulfillment='DELIVERY';changed=true;
   }
   else if(command.startsWith('nome ')){const name=text.slice(text.indexOf(' ')+1).trim();if(name.length>100||!/[\p{L}]{2}/u.test(name))return {text:'Me informe um nome válido, por favor.'};d.customerName=name;changed=true;}
   else if(command.startsWith('pagamento ')){const method=command.slice(10).toUpperCase();if(!Object.hasOwn(paymentLabel,method)||!await this.payments.exists({restaurantId:c.restaurantId,active:true,method}))return {text:'Essa forma de pagamento não está disponível. Envie RESUMO para consultar as opções.'};d.paymentMethod=method;d.needsChange=method==='CASH'?undefined:false;d.changeForCents=undefined;changed=true;}
   else if(command==='sem troco'||/^troco \d{1,6}([,.]\d{1,2})?$/.test(command)){if(d.paymentMethod!=='CASH')return {text:'Troco só se aplica ao pagamento em dinheiro.'};d.needsChange=command!=='sem troco';d.changeForCents=d.needsChange?Math.round(Number(command.slice(6).replace(',','.'))*100):undefined;changed=true;}
   else if(command==='resumo')return {text:await this.prepare(c,d,store)};
   if(changed){d.quote=undefined;await this.save(c,d);return {text:await this.prepare(c,d,store)};}
  }
  if(pilot&&['resumo','meu carrinho','ver carrinho','ver pedido','finalizar pedido','finalizar'].includes(command))return {text:await this.prepare(c,d,store)};
  if(pilot&&/^(endereco |pagamento |troco |sem troco$)/.test(command))return {text:'Adicione produtos ao carrinho antes de informar endereço ou pagamento.'};
  if(pilot&&d.items.length&&d.fulfillment==='DELIVERY'&&!d.address&&!isFixedBotCommand(text))return {text:'Para calcular a entrega certinho, preciso do CEP | rua | número | bairro | complemento (opcional). Se preferir mudar o pedido, envie CANCELAR CARRINHO ou fale com a equipe (4).'};
  if(pilot&&['1','cardapio','cardapio digital','ver cardapio','pedido','pedir','fazer pedido','quero fazer um pedido'].includes(command)){
   const items=await this.catalog(c.restaurantId,'quais produtos tem',d.items);d.candidateIds=items.slice(0,6).map(p=>p.id);await this.save(c,d);return {text:this.catalogReply(items,botData.menuUrl),source:'RULE'};
  }
  if(isFixedBotCommand(text)){
   if(['oi','ola','opa','oie','bom dia','boa tarde','boa noite','oi tudo bem','ola tudo bem','menu','inicio'].includes(command))return {text:`${botData.greeting?.trim()||`Oi! 👋 Bem-vindo(a) à ${botData.name}.`} ${pilot?'Quer fazer um pedido? Me diga o que você está com vontade de comer!':'Posso te ajudar a escolher? Me diga o que procura.'} Se preferir falar com a equipe, envie 4.`,source:'RULE'};
   return botReply(text,botData);
  }
  if(!this.ready())return {text:'Não consegui consultar o cardápio agora. Envie RESUMO para conferir seu pedido ou 4 para falar com a equipe.',source:'FALLBACK'};
  const products=await this.catalog(c.restaurantId,text,d.items,d.candidateIds||[]);const result=await this.infer(c,message,products,d.items);
  if(!result){
   if(isCatalogBrowse(text)||products.length){d.candidateIds=products.slice(0,6).map(p=>p.id);await this.save(c,d);return {text:this.catalogReply(products,botData.menuUrl,'Posso mostrar algumas opções. Não alterei seu pedido nesta mensagem.'),source:'FALLBACK'};}
   return {text:`Não consegui interpretar sua mensagem agora. Consulte o cardápio: ${botData.menuUrl} ou envie 4 para falar com a loja.`,source:'FALLBACK'};
  }
  switch(result.intent){case 'HOURS':return {...botReply('2',botData),source:'AI'};case 'DELIVERY':{const r=botReply('3',botData);const zones=await this.zones.find({restaurantId:c.restaurantId,active:true}).select('name fee feeCents').limit(20).lean();return {text:r.text+(zones.length?'\n\nRegiões cadastradas:\n'+zones.map(z=>`${z.name}: ${aiMoney(z.feeCents??Math.round(z.fee*100))}`).join('\n'):''),source:'AI'};}case 'TRACK':return {text:await this.track(c),source:'AI'};case 'HUMAN':return {...botReply('4',botData),source:'AI'};case 'MENU':return isCatalogBrowse(text)?{text:this.catalogReply(products,botData.menuUrl),source:'AI'}:{...botReply('1',botData),source:'AI'};case 'CART':{if(!pilot)return {text:this.catalogReply(products,'','Posso ajudar a escolher!')+`\nPara concluir, faça seu pedido aqui: ${botData.menuUrl}`,source:'AI'};const items=parseAiItems(result.items,products);if(items){d={...d,items,quote:undefined,candidateIds:items.map(i=>i.productId)};await this.save(c,d);return {text:await this.prepare(c,d,store),source:'AI'};}break;}}
  const selected=Array.isArray(result.productIds)?products.filter(p=>result.productIds.includes(p.id)):[];
  const choices=selected.length?selected:products;
  d.candidateIds=choices.slice(0,6).map(p=>p.id);await this.save(c,d);
  return {text:this.catalogReply(choices,botData.menuUrl,result.intent==='ASK'||result.intent==='CART'?'Só preciso que você me confirme as opções abaixo. 😊':'Olha só o que temos! 😋',result.intent==='ASK'||result.intent==='CART'||choices.length===1),source:'AI'};
 }
 private catalogReply(products:AiProduct[],url:string,intro='Temos estas opções deliciosas! 😋',details=false){
  const display=products.slice(0,6);if(!display.length)return `Não encontrei essa opção. Me diga o que você está procurando ou envie 1 para ver o cardápio.`;
  return `${intro}\n\n${display.map(p=>`• ${p.name} — ${aiMoney(p.priceCents)}${details&&p.description?'\n'+p.description:''}${details&&p.groups.length?'\n'+addonChoices(p):''}`).join('\n').slice(0,3000)}\n\nQual opção você prefere?${url&&display.length>=6 ? `\nCardápio completo: ${url}` : ''}`;

 }
 async stats(rid?:string){
  const month=dateKey().slice(0,7),start=new Date(`${month}-01T03:00:00.000Z`);const match:any={month};if(rid)match.restaurantId=new Types.ObjectId(rid);
  const [usage,orders]=await Promise.all([
   this.usage.aggregate([{$match:match},{$group:{_id:{restaurant:'$restaurantId',conversation:'$conversationId'},requests:{$sum:1},inputTokens:{$sum:'$inputTokens'},outputTokens:{$sum:'$outputTokens'},estimatedCostBrl:{$sum:'$estimatedCostBrl'},unconfirmed:{$sum:{$cond:[{$eq:['$status','OK']},0,1]}},unpriced:{$sum:{$cond:[{$eq:['$estimatedCostBrl',null]},1,0]}}}},{$group:{_id:'$_id.restaurant',conversations:{$sum:1},requests:{$sum:'$requests'},inputTokens:{$sum:'$inputTokens'},outputTokens:{$sum:'$outputTokens'},estimatedCostBrl:{$sum:'$estimatedCostBrl'},unconfirmed:{$sum:'$unconfirmed'},unpriced:{$sum:'$unpriced'}}},{$lookup:{from:'restaurants',localField:'_id',foreignField:'_id',as:'store'}},{$project:{requests:1,conversations:1,inputTokens:1,outputTokens:1,estimatedCostBrl:1,unconfirmed:1,unpriced:1,restaurantName:{$arrayElemAt:['$store.name',0]}}},{$sort:{requests:-1}},{$limit:200}]),
   this.orders.aggregate([{$match:{checkoutSource:'AI',createdAt:{$gte:start},...(rid?{restaurantId:new Types.ObjectId(rid)}:{})}},{$group:{_id:'$restaurantId',orders:{$sum:1},completed:{$sum:{$cond:[{$eq:['$status','COMPLETED']},1,0]}},receivedFeeCents:{$sum:{$cond:[{$and:[{$ne:[{$ifNull:['$developmentFeeReceivedAt',null]},null]},{$eq:[{$ifNull:['$developmentFeeRefundedAt',null]},null]}]},'$developmentFeeCents',0]}}}}])
  ]);
  const map=new Map(orders.map((o:any)=>[String(o._id),o]));return usage.map((u:any)=>{const o=map.get(String(u._id))||{};const complete=o.completed||0;return {...u,orders:o.orders||0,completed:complete,receivedFeeCents:o.receivedFeeCents||0,averageCostBrl:complete>0&&!u.unconfirmed&&!u.unpriced?u.estimatedCostBrl/complete:null,estimatedMarginBrl:!u.unconfirmed&&!u.unpriced?(o.receivedFeeCents||0)/100-u.estimatedCostBrl:null};});
 }
}
