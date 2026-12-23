import { audioConfig, opusDuration, safeVoiceError, transcribeVoice, VoiceError } from './whatsapp-audio';
import { DIAGNOSTIC_VOICE } from './whatsapp-audio-sample';
import { audioFields, audioReport, checkAudioStore, parseAudioBudget, reserveVoice } from './whatsapp-audio-budget';
import { commercialEnabled, commercialQuery, commercialOptions, commercialSubtotal, renderCommercialOptions, type CommercialQuery } from './whatsapp-commercial';
import { dialogueContextEnabled, readDialogue, observeDialogue, contextualUtterance, cartPriceQuestion, fieldAcknowledgement, dialogueProjection, explicitDialogueBudget } from './whatsapp-dialogue-context';
import { applyAddonPricing } from '../orders/addon-pricing';
import { confirmationDecision, operationalCoreEnabled } from './whatsapp-operational-state';
import { isCheckoutPrewriteRejection } from '../orders/checkout-prewrite';
import { unifiedEnabled, contextualYes, contextualNo, newAddressRequest, newOrderCommand, localTurnReason, recoveryQuestion } from './whatsapp-orchestrator';
import { adaptiveEnabled, progressiveGroup, addonTypoProposal, compoundAddress, cashAnswer, adaptiveLessons, addressCorrection } from './whatsapp-adaptive';
import { checkoutAgentEnabled, authorizedCheckoutFacts, checkoutProjection, localAddressInput, type CheckoutProposal, type CheckoutToolHandler, type CheckoutToolReply } from './whatsapp-operational-checkout';
import { contextualCheckoutEnabled, fulfillmentTypo, checkoutIntentCommand, checkoutModelInput, webOrderProof, phoneMatchesWebOrder } from './whatsapp-checkout-context';
import { checkoutFacts, preservesCart, explicitOrderClauses, orderWithCheckout, type CheckoutFacts } from './whatsapp-intelligence';
import { catalogMentions, exactCatalogPattern, exactCatalogMatches, type CatalogMention } from './whatsapp-catalog-grounding';
import { orderAuthorization, noMoreItems, qualityCodes, qualityLessons, type QualityCode } from './whatsapp-quality';
import { globalCartCommand, applyCartEdit, cartComplaint, correctionQuestion, unclearPurchase, exactCartEdit, explicitWait, finalizeRequest, isCartEdit, modelCartEdit, shortYes, type CartEdit } from './whatsapp-cart-edit';
import { appendTurnMemory, readTurnMemory, sessionIdentity, turnSnapshot } from './whatsapp-turn-context';
import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { randomBytes, createHash } from 'crypto';
import { Category, DeliveryCoverageType, DeliveryZone, Order, Payment, Product, Restaurant } from '../common/schemas';
import { RestaurantDevelopmentSettings } from '../restaurants/restaurant-development-settings.schema';
import { OrdersService, CheckoutInput, CheckoutItem } from '../orders/orders.service';
import { WhatsappConversation, WhatsappMessage } from './whatsapp.schemas';
import { providerBucket, type ProviderPauseStore } from './whatsapp-provider-control';
import { WhatsappAiUsage, WhatsappProviderPause } from './whatsapp-ai.schema';
import { KeyedSerial } from '../common/keyed-serial';
import { effectiveLimits, installationLimits, parseBudget, quotaReached, summarizeUsage, type AiBudget } from './whatsapp-ai-budget';
import { AI_MODELS, effectiveAiMode, parseAiMode, routeModel, modelCost, type RoutingContext, type AiMode, hybridCapacityAllows } from './whatsapp-ai-routing';
import { aiMoney, aiWords, catalogPattern, isCatalogBrowse, parseAiItems, redactAI, AiProduct, checkoutCommand, parseCheckoutAddress, aiOid, affirmative, naturalName, categoryMatch, splitCategoryCorrection, nextAddressField, addressAnswer, variantKey, shortVariantReply, productVariant, variantOptions, hasVariantChoices, variantSearchTerm, isProductQuestion, expandCatalogAliases, catalogRelevance, approximateCatalogScore, modelCatalogProduct } from './whatsapp-ai.logic';
import { casualWait, conversationalQuestion, conversationalReply, currentConversationContext, operationalQuestion, resumeQuestion } from './whatsapp-conversation';
import { commerceLanguage, casualThanks, casualGreeting, declinesHuman } from './whatsapp-language';
import { collectAddress, addressQuestions, locationQuestion, skipLocation, explicitAddressFragment } from './whatsapp-address';
import { awaitingFixedLocation, fixedLocationRecovery } from './whatsapp-location';
import { incomingMap, safeDeliveryMap } from '../common/delivery-map';
import { ShownChoice, choiceNumbers, numberedOptions, resolveChoices, renderProductChoices, displayedProducts, productChoiceQuestion, renderAddonChoices, quantityHint, exactAddonChoices, spokenDigits, splitOrderRequest, compactGroup, compactAddonText, addonListRequest, addonPageSize, requestedAddonPage, flavorQuestion, orderOpening, pizzaSliceReply, sliceCount, productSlices, isPizza, compactProductChoices, pizzaTypeReply, productPizzaType, requestedPizzaFlavors, pizzaVariantReply, matchingPizzaRequest, pizzaChoiceText, pizzaFlavorsFromContext, standalonePizzaFlavor } from './whatsapp-choice';
import { openingStatus } from '../restaurants/business-hours';
import { civilDay, historyReference, matchHistory, rankFavorites } from './whatsapp-history';
import { SESSION_IDLE_MS } from './whatsapp-session';
import { requestIntent, AiRequestError, safeAiFailure } from './whatsapp-ai.provider';
import { AGENT_MAX_STEPS, operationalAgentEnabled, agentSteps, agentTimeout, requestAgentStep, runAgent, validateConfiguration, mergePartialGroup, safeAgentAck, safeAgentSocial, safeAgentQuestion, type AgentPlan, type AgentInput } from './whatsapp-agent';
import { effectiveConfig, preferences, flags, privacyCommand, repeatRequest, decline, declineCommercialOffer, acceptOffer, historyAllowed, canRememberHistory, chooseSuggestion, skipCommercialOffer, faqReply, greetingPrefix, toneReply } from './whatsapp-personalization';
import { botReply, isFixedBotCommand, isGreeting, isMenuRequest, greetingReply, menuHint, publicMenuBase, wantsHuman } from './whatsapp.logic';
import { whatsappMetrics } from './whatsapp-observability';
import { aiTurnWriteFilter, aiRevisionUpdate, acceptAiWrite, assertActiveAiTurn, assertCheckoutActiveAiTurn, guardedAiTurn, isAiTurnSuperseded } from './whatsapp-ai-turn-guard';

type HistoryOrder={_id:Types.ObjectId;completedAt?:Date;items:Order['items']};
const activeRepeatStatuses=['PENDING','ACCEPTED','PREPARING','READY','OUT_FOR_DELIVERY'];
type PendingLine={productId:string;quantity:number;addons:NonNullable<CheckoutItem['addons']>;doneGroups:string[];groupId?:string;observation?:string;awaitingOtherHalf?:boolean;addonPage?:number};
type Draft={items:CheckoutItem[];operationProposal?:{items:CheckoutItem[];base:string;expires:number;checkoutFacts?:CheckoutFacts;promptKey?:string};invalidCart?:boolean;cartEditProposal?:{edit:CartEdit;base:string;promptKey?:string};reviewingCart?:boolean;agentProposal?:{productId:string;groupId:string;addonIds:string[];promptKey?:string};offerId?:string;offerPrice?:number;acceptedOfferId?:string;suggestionDone?:boolean;memoryAddressAsked?:boolean;memoryOrderId?:string;historyChoices?:string[];repeatActiveId?:string;awaitingWebProof?:boolean;memoryDerivedAddress?:boolean;choicePurpose?:'browse'|'purchase';pendingOfferId?:string;checkoutChoices?:string[];pendingLine?:PendingLine;shownChoices?:ShownChoice[];selectedChoiceId?:string;candidateIds?:string[];pendingRequest?:string;pendingQuestion?:string;pendingVariant?:string;stage?:'name'|'address'|'payment'|'change'|'fulfillment'|'confirm'|'choice'|'offer'|'memoryAddress'|'historyChoice'|'location';locationAsked?:boolean;addressPartial?:Record<string,string>;customerName?:string;updatedAt?:number;fulfillment?:'DELIVERY'|'PICKUP';address?:Record<string,string>;paymentMethod?:string;needsChange?:boolean;changeForCents?:number;quote?:{code:string;pricing:{developmentFeeCents:number;totalCents:number};fingerprint:string;expires:number;promptKey?:string};pendingKey?:string;pendingPhase?:'CLAIMED'|'SUBMITTING';pendingStartedAt?:Date;orderNumber?:string};
const pendingReviewDelayMs = 120_000;
type TurnCapacity = {day:string;conversationId:string;model:string;remaining:number};
const dateKey=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Belem',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
// Match the current OrdersService checkout pricing rule exactly.
const price=(p:any)=>p.promotionalPriceCents??Math.round((p.promotionalPrice??p.price??0)*100);
const paymentLabel:Record<string,string>={PIX:'Pix',CASH:'Dinheiro',CREDIT_CARD:'Cartão de crédito',DEBIT_CARD:'Cartão de débito'};
const statusLabel:Record<string,string>={PENDING:'Aguardando aceite',ACCEPTED:'Aceito',PREPARING:'Em preparo',READY:'Pronto',OUT_FOR_DELIVERY:'Saiu para entrega',COMPLETED:'Concluído',CANCELLED:'Cancelado',REJECTED:'Recusado'};
@Injectable()
export class WhatsappAiService implements OnModuleInit {
 private readonly logger = new Logger(WhatsappAiService.name);
 private readonly admission = new KeyedSerial();
 private readonly turnCapacity = new Map<string,Set<TurnCapacity>>();
 constructor(@InjectModel(RestaurantDevelopmentSettings.name) private settings:Model<RestaurantDevelopmentSettings>,@InjectModel(Product.name) private products:Model<Product>,@InjectModel(Category.name) private categories:Model<Category>,@InjectModel(Payment.name) private payments:Model<Payment>,@InjectModel(DeliveryZone.name) private zones:Model<DeliveryZone>,@InjectModel(Order.name) private orders:Model<Order>,@InjectModel(WhatsappConversation.name) private conversations:Model<WhatsappConversation>,@InjectModel(WhatsappMessage.name) private messages:Model<WhatsappMessage>,@InjectModel(WhatsappAiUsage.name) private usage:Model<WhatsappAiUsage>,private checkout:OrdersService,
  @InjectModel(WhatsappProviderPause.name) providerPauses:Model<WhatsappProviderPause>){
  if(providerPauses)this.pauses={
   blockedUntil: async bucket => (await providerPauses.findById(bucket).select('until').lean())?.until?.getTime() || 0,
   extend: async (bucket,until) => {await providerPauses.updateOne({_id:bucket},{$max:{until:new Date(until)}},{upsert:true});}
  };
 }
 private readonly pauses?:ProviderPauseStore;
 private async providerPaused(key:string,model:string){
  return !!this.pauses && await this.pauses.blockedUntil(providerBucket(key,model))>Date.now();
 }
 async onModuleInit(){await this.usage.init();}
 private async validatedQuote(...args:Parameters<OrdersService['quote']>){const started=Date.now();try{return await this.checkout.quote(...args);}finally{whatsappMetrics.observe('validation',Date.now()-started);}}
 async config(rid:Types.ObjectId){return effectiveConfig(await this.settings.findById(rid).select('aiEnabled aiFeatures aiPersonalization').lean());}
 async setFeatures(rid:Types.ObjectId,input:unknown){const allowed=flags(input);await this.settings.updateOne({_id:rid},{$set:{aiFeatures:allowed}},{upsert:true,runValidators:true});return this.config(rid);}
 async setPreferences(rid:Types.ObjectId,input:unknown){const config=await this.config(rid);if(!config.enabled||(!config.personalization&&!config.allowed.memory&&!config.allowed.sales))throw new BadRequestException('Recursos não autorizados pelo administrador.');const requested=preferences(input);const p=config.personalization?requested:{...config.saved,memory:requested.memory,repeat:requested.repeat,retentionDays:requested.retentionDays,sales:requested.sales};const ids=[...p.priorityIds,...p.excludedIds];if(ids.length){const count=await this.products.countDocuments({restaurantId:rid,_id:{$in:[...new Set(ids)]},archivedAt:{$exists:false}});if(count!==new Set(ids).size)throw new BadRequestException('Selecione apenas produtos desta loja.');}const updated=await this.settings.updateOne({_id:rid,aiEnabled:true,...(config.personalization?{'aiFeatures.personalization':true}:{$or:[{'aiFeatures.memory':true},{'aiFeatures.sales':true}]})},{$set:{aiPersonalization:p}},{runValidators:true});if(updated.matchedCount===0)throw new BadRequestException('Autorização alterada. Atualize a página.');return this.config(rid);}
 private heldCapacity(rid:Types.ObjectId,day:string,conversationId?:string,exclude?:TurnCapacity){
  const result={daily:0,monthly:0,conversation:0,sol:0,astra:0};
  for(const hold of this.turnCapacity.get(String(rid))||[]){
   if(hold===exclude)continue;
   if(hold.conversationId===conversationId)result.conversation+=hold.remaining;
   if(hold.day.slice(0,7)!==day.slice(0,7))continue;
   result.monthly+=hold.remaining;
   if(hold.day===day)result.daily+=hold.remaining;
   if(hold.model===AI_MODELS.sol)result.sol+=hold.remaining;
   if(hold.model===AI_MODELS.astra)result.astra+=hold.remaining;
  }
  return result;
 }
 private async chooseModel(rid:Types.ObjectId,month:string,configured:string,ctx:RoutingContext,calls=1,held={sol:0,astra:0},reservedMode?:AiMode){
  const mode=reservedMode??effectiveAiMode((await this.settings.findById(rid).select('aiModelMode').lean())?.aiModelMode);
  if(mode!=='HYBRID')return routeModel(mode,configured,ctx,{total:0,sol:0,astra:0});
  const usage=await this.monthlyModelUsage(rid,month);
  return routeModel(mode,configured,ctx,{total:usage.total,sol:usage.sol+held.sol,astra:usage.astra+held.astra},calls);
 }
 private async monthlyModelUsage(rid:Types.ObjectId,month:string){
  const match={restaurantId:rid,month,kind:{$ne:'AUDIO'}};
  const [total,sol,astra]=await Promise.all([this.usage.countDocuments(match),this.usage.countDocuments({...match,model:AI_MODELS.sol}),this.usage.countDocuments({...match,model:AI_MODELS.astra})]);
  return {total,sol,astra};
 }
 private async limits(rid:Types.ObjectId){const saved=await this.settings.findById(rid).select('aiBudget').lean();return effectiveLimits(saved?.aiBudget,installationLimits(process.env));}
 async budget(rid:Types.ObjectId){
  const day=dateKey(),month=day.slice(0,7);const global=installationLimits(process.env);
  const [saved,daily,monthly,rows]=await Promise.all([this.settings.findById(rid).select('aiBudget aiModelMode '+audioFields).lean(),this.usage.countDocuments({restaurantId:rid,day}),this.usage.countDocuments({restaurantId:rid,month}),this.usage.aggregate([{$match:{restaurantId:rid,month}},{$group:{_id:{$ifNull:['$kind','TEXT']},requests:{$sum:1},inputTokens:{$sum:'$inputTokens'},outputTokens:{$sum:'$outputTokens'},audioSeconds:{$sum:'$audioSeconds'},cost:{$sum:'$estimatedCostBrl'},unknown:{$sum:{$cond:[{$or:[{$ne:['$status','OK']},{$eq:[{$ifNull:['$estimatedCostBrl',null]},null]}]},1,0]}}}}])]);
  const modelRows=await this.usage.aggregate([{$match:{restaurantId:rid,month}},{$group:{_id:'$model',requests:{$sum:1},inputTokens:{$sum:'$inputTokens'},outputTokens:{$sum:'$outputTokens'},audioSeconds:{$sum:'$audioSeconds'},cost:{$sum:'$estimatedCostBrl'},unknown:{$sum:{$cond:[{$or:[{$ne:['$status','OK']},{$eq:[{$ifNull:['$estimatedCostBrl',null]},null]}]},1,0]}}}},{$sort:{requests:-1}}]);
  return {audio:audioReport(saved,month),modelMode:effectiveAiMode(saved?.aiModelMode),configuredModel:process.env.WHATSAPP_AI_MODEL?.trim()||null,modelUsage:summarizeUsage(modelRows).map(({kind,...row})=>({model:kind,...row})),day,month,global,saved:saved?.aiBudget??{daily:null,monthly:null,conversation:null},limits:effectiveLimits(saved?.aiBudget,global),daily,monthly,usage:summarizeUsage(rows)};
 }
 async setBudget(rid:Types.ObjectId,input:unknown){
  let budget:AiBudget,mode:AiMode|undefined,audioSettings:ReturnType<typeof parseAudioBudget>|undefined;
  try{
   if(!input||typeof input!=='object'||Array.isArray(input))throw new Error('Informe os limites.');
   const {modelMode,audio,...limits}=input as Record<string,unknown>;
   budget=parseBudget(limits);
   if(modelMode!==undefined)mode=parseAiMode(modelMode);
   if(audio!==undefined)audioSettings=parseAudioBudget(audio);
  }catch(e){throw new BadRequestException(e instanceof Error?e.message:'Limites inválidos.');}
  await this.admission.run(String(rid),async()=>{
   await this.settings.updateOne({_id:rid},{$set:{aiBudget:budget,...(mode?{aiModelMode:mode}:{}),...audioSettings}},{upsert:true,runValidators:true});
  });
  return this.budget(rid);
 }
 async transcribeAudio(c:any,messageKey:string,download:()=>Promise<{bytes:Buffer;seconds:number}>){
  const rid=c.restaurantId as Types.ObjectId;
  const config=audioConfig();
  if(!config.ready)throw new VoiceError('audio_disabled');
  const store=await this.settings.findById(rid).select(audioFields+' aiBudget').lean();
  checkAudioStore(store,dateKey().slice(0,7));
  if(quotaReached(effectiveLimits(store?.aiBudget,installationLimits(process.env)),0,0))throw new VoiceError('audio_quota');
  await assertActiveAiTurn(c);
  const {bytes,seconds}=await download();
  if(seconds>config.maxSeconds)throw new VoiceError('audio_too_long');
  await assertActiveAiTurn(c);
  // Prefer visible choices and items already being assembled. Without a cart,
  // use a small sample from the live menu of this store only.
  const row=await this.conversations.findOne({_id:c._id,restaurantId:rid}).select('+aiDraft').lean();
  const draft=row?.aiDraft as unknown as Draft|undefined;
  const ids=[...(draft?.pendingLine?[draft.pendingLine.productId]:[]),...(draft?.candidateIds||[])];
  const live=await this.catalog(rid,ids.length||draft?.items?.length?'':'quais produtos tem?',draft?.items||[],ids,undefined,8);
  const keywords=live.flatMap(p=>[p.name,...p.groups.flatMap(g=>g.addons.map(a=>a.name)).slice(0,4)]);
  const key='audio:'+messageKey;
  const model=await this.admission.run(String(rid),async()=>{
   await assertActiveAiTurn(c);
   const day=dateKey();
   return reserveVoice(this.settings,this.usage,{rid,cid:c._id,key,day,seconds,
    sessionStartedAt:c.sessionStartedAt,held:this.heldCapacity(rid,day,String(c._id))});
  });
  const scope={restaurantId:rid,conversationId:c._id,key,kind:'AUDIO'};
  let text:string;
  try{
   await assertActiveAiTurn(c);
   if(!await this.settings.exists({_id:rid,aiEnabled:true,aiAudioEnabled:true,aiAudioMonthlyCents:{$gt:0}}))
    throw new VoiceError('audio_disabled');
   text=await transcribeVoice(bytes,process.env.OPENAI_API_KEY!.trim(),fetch,{model,keywords,seconds});
  }catch(error){
   // Even an uncertain response can be billable. Never replay a paid request.
   await this.usage.updateOne(scope,{$set:{status:'UNCONFIRMED'}});
   throw error;
  }
  await this.usage.updateOne(scope,{$set:{status:'OK'}});
  await assertActiveAiTurn(c);
  if(!await this.settings.exists({_id:rid,aiEnabled:true,aiAudioEnabled:true,aiAudioMonthlyCents:{$gt:0}}))
   throw new VoiceError('audio_disabled');
  return {text,seconds};
 }
 async recoveryCandidates(rid:Types.ObjectId){
  const start=new Date(Date.now()-7*86400000);
  // Only the latest closed session, never opted-out customers or confirmed sessions.
  return this.messages.aggregate([{$match:{restaurantId:rid,direction:'IN',aiSessionStartedAt:{$gte:start}}},{$group:{_id:{conversation:'$conversationId',started:'$aiSessionStartedAt'},abandoned:{$max:{$cond:[{$in:['ABANDONED',{$ifNull:['$aiMilestones',[]]}]},1,0]}},confirmed:{$max:{$cond:[{$in:['CONFIRMED',{$ifNull:['$aiMilestones',[]]}]},1,0]}}}},{$match:{abandoned:1,confirmed:0}},{$lookup:{from:this.conversations.collection.name,let:{cid:'$_id.conversation',started:'$_id.started'},pipeline:[{$match:{restaurantId:rid,optedOut:{$ne:true},sessionClosedReason:'INACTIVITY',sessionClosedAt:{$gte:start},$expr:{$and:[{$eq:['$_id','$$cid']},{$eq:['$sessionStartedAt','$$started']}]}}},{$project:{_id:1,customerName:1,customerPhone:1,sessionClosedAt:1}}],as:'conversation'}},{$unwind:'$conversation'},{$replaceRoot:{newRoot:'$conversation'}},{$sort:{sessionClosedAt:-1,_id:-1}},{$limit:50}]);
 }
 private async previousOrder(c:any,retentionDays:number,addressOnly=false){
  const cutoff=new Date(Math.max(Date.now()-retentionDays*86400000,c.memoryForgotAt?new Date(c.memoryForgotAt).getTime():0));
  if(!canRememberHistory(c))return null;
  if(!aiOid(String(c._id))||typeof c.customerPhone!=='string'||!/^\d{8,15}$/.test(c.customerPhone))return null;
  const scope={restaurantId:c.restaurantId,phone:c.customerPhone,checkoutSource:'AI',idempotencyKey:{$regex:`^wa-ai:${String(c._id)}:`}};
  const completed=await this.orders.findOne({...scope,status:'COMPLETED',completedAt:{$gte:cutoff},...(addressOnly?{fulfillment:'DELIVERY'}:{})}).sort({completedAt:-1,_id:-1}).select('_id items customerName address paymentMethod fulfillment completedAt').lean();
  if(completed||!addressOnly||!this.aiFirstEnabled())return completed;
  // A newly registered delivery may not be completed yet. The customer still must approve reuse.
  return this.orders.findOne({...scope,status:{$in:activeRepeatStatuses},createdAt:{$gte:new Date(Math.max(cutoff.getTime(),Date.now()-86400000)),$lte:new Date()},fulfillment:'DELIVERY'}).sort({createdAt:-1,_id:-1}).select('_id items customerName address paymentMethod fulfillment completedAt').lean();
 }
 private rememberedAddress(a:Record<string,string>|undefined,store:Restaurant){
  if(!a||a.city!==store.city||a.state!==store.state)return undefined;
  const address=parseCheckoutAddress([a.zipCode||'',a.street,a.number,a.neighborhood,a.complement||''].join('|'),store.city||'',store.state||'');
  if(!address)return undefined;
  const map=safeDeliveryMap(a.mapUrl);if(map)address.mapUrl=map;
  return address;
 }
 private async recentHistory(c:any,retentionDays:number):Promise<HistoryOrder[]>{
  if(!canRememberHistory(c)||!aiOid(String(c._id)))return [];
  const cutoff=new Date(Math.max(Date.now()-retentionDays*86400000,c.memoryForgotAt?new Date(c.memoryForgotAt).getTime():0));
  return this.orders.find({restaurantId:c.restaurantId,phone:c.customerPhone,checkoutSource:'AI',idempotencyKey:{$regex:`^wa-ai:${String(c._id)}:`},status:'COMPLETED',completedAt:{$gte:cutoff,$lte:new Date()}}).sort({completedAt:-1,_id:-1}).select('_id items completedAt').limit(100).lean();
 }
 private async activeRepeat(c:any,retentionDays:number,id?:string){
  if(!canRememberHistory(c)||!aiOid(String(c._id))||id&&!aiOid(id))return null;
  const cutoff=new Date(Math.max(Date.now()-Math.min(retentionDays,1)*86400000,c.memoryForgotAt?new Date(c.memoryForgotAt).getTime():0));
  return this.orders.findOne({restaurantId:c.restaurantId,phone:c.customerPhone,checkoutSource:'AI',idempotencyKey:{$regex:`^wa-ai:${String(c._id)}:`},status:{$in:activeRepeatStatuses},createdAt:{$gte:cutoff},...(id?{_id:id}:{})}).sort({createdAt:-1,_id:-1}).select('_id items orderNumber status').lean();
 }
 private async verifiedWebRepeat(c:any,proof:{orderNumber:string;token:string},retentionDays:number){
  if(!canRememberHistory(c))return null;
  const cutoff=new Date(Math.max(Date.now()-retentionDays*86400000,c.memoryForgotAt?new Date(c.memoryForgotAt).getTime():0));
  const row=await this.orders.findOne({restaurantId:c.restaurantId,checkoutSource:'WEB',orderNumber:proof.orderNumber,publicToken:proof.token,status:'COMPLETED',completedAt:{$gte:cutoff,$lte:new Date()}}).select('_id items phone').lean();
  return row&&phoneMatchesWebOrder(c.customerPhone,row.phone)?row:null;
 }
 private async restoreHistory(c:any,row:{items:Order['items']},store:Restaurant,url:string,label:string){
   const saved:CheckoutItem[]=row.items.map((i:Order['items'][number])=>({productId:String(i.productId||''),quantity:i.quantity,addons:(i.addons||[]).map((a:Order['items'][number]['addons'][number])=>({groupId:String(a.groupId),addonId:String(a.addonId)}))}));
   const products=await this.catalog(c.restaurantId,'',saved);const items=parseAiItems(saved,products);
   if(!items)return {text:'Alguns itens do pedido anterior mudaram. Vamos montar um novo com as opções disponíveis?'+menuHint(url),source:'RULE' as const};
   const draft:Draft={items,suggestionDone:false};await this.save(c,draft);return {text:label+'\n'+await this.prepare(c,draft,store),source:'RULE' as const};
 }
 async preview(rid:Types.ObjectId,text:string,input:unknown,store:Restaurant,url:string,simulation?:Record<string,unknown>){
  const config=await this.config(rid);if(!config.personalization)throw new BadRequestException('Personalização não autorizada.');
  const p=preferences(input);const question=text.trim().slice(0,300);if(simulation)return this.simulate(rid,question,p,store,url,simulation);if(!question||isGreeting(question))return {text:toneReply(`${greetingPrefix(p,store.name)} Como posso ajudar?${menuHint(url)}\nSe preferir, peça um atendente.`,p),mode:'PREVIEW'};
  const faq=faqReply(question,p);if(faq)return {text:toneReply(faq,p),mode:'PREVIEW'};
  const products=await this.catalog(rid,question);return {text:toneReply(this.catalogReply(products,url,'Estas são algumas opções do cardápio:',false,question),p),mode:'PREVIEW'};
 }
 // This is a read-only test harness for the same structured interpreter, NOT a production conversation.
 // No access to checkout.create, conversations, order history, or Meta sends.
 private async simulate(rid:Types.ObjectId,question:string,p:ReturnType<typeof preferences>,store:Restaurant,url:string,state:Record<string,unknown>){
  const mode='SIMULATION';const configured=process.env.WHATSAPP_AI_MODEL?.trim();const key=process.env.OPENAI_API_KEY?.trim();
  const raw=Array.isArray(state.items)?state.items.slice(0,15):[];
  const ids=raw.map((i:unknown)=>i&&typeof i==='object'?(i as Record<string,unknown>).productId:undefined).filter(aiOid);
  const current=await this.catalog(rid,'',[],ids);let items:CheckoutItem[]=parseAiItems(raw,current)||[];
  const recent=Array.isArray(state.recent)?state.recent.filter((x:unknown):x is string=>typeof x==='string').slice(-3).map((x:string)=>redactAI(x)):[];
  const reply=(text:string,usage={inputTokens:0,outputTokens:0,estimatedCostBrl:0 as number|null})=>({mode,text:toneReply(text,p),items,usage});
  if(!question||isGreeting(question))return reply(`${greetingPrefix(p,store.name)} Como posso ajudar?${menuHint(url)}`);
  const faq=faqReply(question,p);if(faq)return reply(faq);
  if(!configured||!key)throw new BadRequestException('OpenAI não configurada.');
  const products=await this.catalog(rid,question,items,ids);const request=JSON.stringify({request:redactAI(question),languageHint:commerceLanguage(redactAI(question)),recent,products:products.map(p=>modelCatalogProduct(p)),currentCart:items.map(i=>({...i,observation:redactAI(i.observation||'')}))});
  if(request.length>36000)throw new BadRequestException('Contexto de teste muito grande. Escolha uma categoria.');
  const usageKey='simulation:'+randomBytes(16).toString('hex');
  const model=await this.admission.run(String(rid),async()=>{
   const day=dateKey(),month=day.slice(0,7);
   const [daily,monthly,tests]=await Promise.all([this.usage.countDocuments({restaurantId:rid,day}),this.usage.countDocuments({restaurantId:rid,month}),this.usage.countDocuments({restaurantId:rid,day,kind:'SIMULATION'})]);
   const held=this.heldCapacity(rid,day);
   if(quotaReached(await this.limits(rid),daily+held.daily,monthly+held.monthly)||tests>=20)throw new BadRequestException('Limite de testes ou consumo da loja atingido.');
   const model=await this.chooseModel(rid,month,configured,{request:question,recent,cartSize:items.length,candidateCount:products.length},1,held);
   if(await this.providerPaused(key,model))throw new BadRequestException('Limite temporário do provedor. Tente novamente em instantes.');
   await this.usage.create({restaurantId:rid,conversationId:new Types.ObjectId(),key:usageKey,day,month,model,kind:'SIMULATION'});return model;
  });
  try{
   const r=await requestIntent(model,key,request,fetch,{pauses:this.pauses,tenantKey:String(rid)});const cost=modelCost(model,r.inputTokens,r.outputTokens,process.env);
   const usage={inputTokens:r.inputTokens,outputTokens:r.outputTokens,estimatedCostBrl:cost};await this.usage.updateOne({restaurantId:rid,key:usageKey},{$set:{status:'OK',...usage}});
   const intent=r.intent;const selected=products.filter(x=>intent.productIds.includes(x.id));
   const social=conversationalReply(intent.intent,{items});if(social)return reply(social,usage);
   if(intent.intent==='PAYMENT_INFO')return reply('Consulta de meios de pagamento de teste. Nenhum pagamento foi escolhido.',usage);
   if(intent.intent==='CART'&&!isProductQuestion(question)){const parsed=parseAiItems(intent.items,products);if(parsed){items=parsed;return reply('Carrinho de teste (não é um pedido real):\n'+this.summary(items,products)+'\nVocê pode alterar os itens ou continuar consultando o cardápio.',usage);}}
   if(intent.intent==='HUMAN')return reply('Em produção, você poderia solicitar um atendente. Nenhum chamado foi enviado.',usage);
   if(['TRACK','DELIVERY','HOURS'].includes(intent.intent))return reply('Consulta operacional de teste. Nenhum dado de cliente ou pedido real foi consultado.'+menuHint(url),usage);
   return reply(this.catalogReply(selected.length?selected:products,url,'Estas são as opções encontradas:',false,question),usage);
  }catch(e){await this.usage.updateOne({restaurantId:rid,key:usageKey},{$set:{status:'UNCONFIRMED'}});this.logger.warn('IA simulador: '+JSON.stringify(safeAiFailure(e)));throw new BadRequestException('Não foi possível concluir o teste da IA. Consulte o diagnóstico.');}
 }
 async preferencesProducts(rid:Types.ObjectId){const config=await this.config(rid);if(!config.personalization)throw new BadRequestException('Personalização não autorizada.');return this.products.find({restaurantId:rid,archivedAt:{$exists:false}}).select('_id name categoryId available').sort({name:1}).limit(300).lean();}
 async enabled(rid:Types.ObjectId){return Boolean((await this.settings.findById(rid).select('aiEnabled').lean())?.aiEnabled);}
 ready(){return !!process.env.OPENAI_API_KEY?.trim()&&!!process.env.WHATSAPP_AI_MODEL?.trim();}
 orderPilot(){return process.env.WHATSAPP_AI_ORDER_PILOT==='true';}
 async expectsNumber(c:any){if(!await this.enabled(c.restaurantId))return false;const current=await this.conversations.findOne({_id:c._id,restaurantId:c.restaurantId}).select('+aiDraft').lean();const d=current?.aiDraft as unknown as Draft|undefined;return !!d&&!d.pendingKey&&(!d.updatedAt||Date.now()-d.updatedAt<SESSION_IDLE_MS)&&((['offer','memoryAddress','historyChoice'].includes(d.stage||''))||(d.stage==='choice'&&!!d.shownChoices?.length)||(this.orderPilot()&&!!d.items?.length&&((['fulfillment','payment'].includes(d.stage||'')&&!!d.checkoutChoices?.length)||d.stage==='change'||d.stage==='address')));}
 async expectsConfirmation(c:any){if(!this.orderPilot()||!await this.enabled(c.restaurantId))return false;const current=await this.conversations.findOne({_id:c._id,restaurantId:c.restaurantId}).select('+aiDraft').lean();const d=current?.aiDraft as unknown as Draft|undefined;return !!d&&!d.pendingKey&&(!d.updatedAt||Date.now()-d.updatedAt<SESSION_IDLE_MS)&&(operationalCoreEnabled()?!!confirmationDecision(d):!!(unifiedEnabled()&&d.operationProposal||d.cartEditProposal||d.stage==='confirm'&&d.quote&&!d.reviewingCart&&!d.pendingLine));}
 async confirmationPromptKey(c:any):Promise<string|null|undefined>{const current=await this.conversations.findOne({_id:c._id,restaurantId:c.restaurantId}).select('+aiDraft').lean();const d=current?.aiDraft as unknown as Draft|undefined;if(operationalCoreEnabled())return confirmationDecision(d)?.promptKey;return unifiedEnabled()&&d?.operationProposal?(d.operationProposal.promptKey||null):d?.stage==='confirm'&&d.quote&&!d.cartEditProposal?(d.quote.promptKey||null):undefined;}
 private quality(c:any,code:QualityCode){if(c.aiQualityEvents instanceof Set)c.aiQualityEvents.add(code);}
 private async lessons(c:any,stage?:string):Promise<string[]>{
  try{const rows=await this.messages.find({restaurantId:c.restaurantId,direction:'IN',createdAt:{$gte:new Date(Date.now()-30*86400000)},aiQualityEvents:{$in:qualityCodes}}).select('aiQualityEvents').sort({createdAt:-1}).limit(40).lean();return adaptiveEnabled()?adaptiveLessons(rows,stage):qualityLessons(rows);}
  catch{return [];}
 }
 private usageScope(c:any,day:string){return {restaurantId:c.restaurantId,conversationId:c._id,...(c.sessionStartedAt?{createdAt:{$gte:new Date(c.sessionStartedAt)}}:{day})};}

 private async mutateState(c:any,filter:Record<string,unknown>,update:Record<string,unknown>){
  await assertActiveAiTurn(c);
  const result=await this.conversations.updateOne({...filter,...aiTurnWriteFilter(c,true)},{...update,...aiRevisionUpdate(c)});
  acceptAiWrite(c,result);
  return result;
 }

 private async save(c:any,draft:Draft|null,confirmedKey?:string,confirmedCode?:string){
  await assertActiveAiTurn(c);
  const session=sessionIdentity(c.sessionStartedAt);
  const filter={_id:c._id,restaurantId:c.restaurantId,human:{$ne:true},optedOut:{$ne:true},...(session?{sessionStartedAt:new Date(session),sessionClosedAt:{$exists:false}}:{}),...aiTurnWriteFilter(c,true)};
  if(draft){
   // The same atomic update records the validated draft and the bounded, non-PII history.
   const snapshot=!c.aiTurnMemoryDisabled&&session?appendTurnMemory(c.aiTurnMemory,session,draft):undefined;
   const memory=snapshot&&dialogueContextEnabled()&&c.aiDialogue?{...snapshot,dialogue:c.aiDialogue}:snapshot;
   const saved=await this.conversations.updateOne({...filter,'aiDraft.pendingKey':{$exists:false}},{$set:{aiDraft:{...draft,updatedAt:Date.now()},...(memory?{aiTurnMemory:memory}:{})},...aiRevisionUpdate(c)});
   acceptAiWrite(c,saved);
   if(saved.matchedCount||saved.modifiedCount){if(memory)c.aiTurnMemory=memory;if(c.aiMilestones instanceof Set){if(draft.items.length)c.aiMilestones.add('CART');if(draft.stage==='confirm'&&draft.quote)c.aiMilestones.add('CHECKOUT');}}
  }else{
   const removed=await this.conversations.updateOne({...filter,'aiDraft.pendingKey':confirmedKey||{$exists:false},...(confirmedCode?{'aiDraft.quote.code':confirmedCode}:{})},{$unset:{aiDraft:1,aiTurnMemory:1,...(confirmedKey?{aiCheckoutRetryKey:1}:{})},...aiRevisionUpdate(c)});
   acceptAiWrite(c,removed);
   if(removed.matchedCount||removed.modifiedCount){c.aiTurnMemory=undefined;c.aiDialogue=undefined;}
  }
 }

 // Best-effort read-only notes: compare the original draft revision and session; never rewrite the cart.
 private async rememberDialogue(c:any){
  const session=sessionIdentity(c.sessionStartedAt);
  if(!session||c.aiTurnMemoryDisabled||!c.aiDialogue||!c.aiDialogueSnapshot||typeof c.aiDialogueRevision!=='number'||JSON.stringify(readDialogue(c.aiTurnMemory,session))===JSON.stringify(c.aiDialogue))return;
  try{
   const snapshot=appendTurnMemory(c.aiTurnMemory,session,c.aiDialogueSnapshot);if(!snapshot)return;
   const memory={...snapshot,dialogue:c.aiDialogue};
   await assertActiveAiTurn(c);
   await this.conversations.updateOne({_id:c._id,restaurantId:c.restaurantId,sessionStartedAt:new Date(session),sessionClosedAt:{$exists:false},human:{$ne:true},optedOut:{$ne:true},'aiDraft.updatedAt':c.aiDialogueRevision,'aiDraft.pendingKey':{$exists:false},...aiTurnWriteFilter(c,true)},{$set:{aiTurnMemory:memory}});
  }catch{this.logger.warn('IA RC10.2: contexto de consulta não registrado; carrinho preservado');}
 }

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
 private async catalog(rid:Types.ObjectId,text:string,old:CheckoutItem[]=[],candidateIds:string[]=[],exactName?:RegExp,maxProducts=20):Promise<AiProduct[]>{
  const catalogStarted=Date.now();
  try{
  const catalogLimit=Math.max(1,Math.min(120,Number.isSafeInteger(maxProducts)?maxProducts:20));
  const cats=await this.categories.find({restaurantId:rid,active:true,archivedAt:{$exists:false}}).select('_id name').lean();const ids=[...new Set(old.map(i=>i.productId))];const correction=splitCategoryCorrection(text);const matching=exactName||catalogPattern([...new Set([...aiWords(correction.positive),...aiWords(expandCatalogAliases(correction.positive))])].slice(0,20));const scoped=cats.filter(x=>categoryMatch(correction.positive,x.name)&&!categoryMatch(correction.negative,x.name));
  // The public menu already normalizes legacy string category references. Do the same
  // in MongoDB before ranking/limiting, without Mongoose casting strings back to ObjectIds.
  const activeCategory=(rows:typeof cats)=>({$expr:{$in:[{$convert:{input:'$categoryId',to:'string',onError:'',onNull:''}},rows.map(x=>String(x._id))]}});
  const filter:any={restaurantId:rid,available:true,archivedAt:{$exists:false},...activeCategory(cats)};
  const fields='categoryId name description price priceCents promotionalPrice promotionalPriceCents addonGroups';
  const browse=!exactName&&isCatalogBrowse(text);
  // Keep existing cart products first, even when the query matches many products.
  const existing=ids.length?await this.products.find({...filter,_id:{$in:ids}}).select(fields).sort({_id:1}).limit(20).lean():[];
  const matches=exactName?[{name:exactName}]:matching?[{name:matching},{description:matching},{'addonGroups.addons.name':matching},activeCategory(cats.filter(x=>matching.test(x.name)))]:[];
  const remaining=Math.max(0,catalogLimit-existing.length);
  // A broad lexical match may span dozens of records; rank a bounded pool instead of
  // letting featured items consume the entire model context. Generic category browse keeps its ordering.
  const fetchLimit=!browse&&!exactName&&matching&&!scoped.length?Math.min(120,remaining*6):remaining;
  let found=remaining&&(browse||matches.length||scoped.length)?await this.products.find({...filter,_id:{$nin:ids},...(scoped.length&&splitOrderRequest(text).length===1?activeCategory(scoped):browse?{}:{$or:matches})}).select(fields).sort({featured:-1,order:1,_id:1}).limit(fetchLimit).lean():[];
  if(found.length>remaining){
   const terms=aiWords(expandCatalogAliases(correction.positive));
   const score=(name:string,description:string)=>{const n=expandCatalogAliases(name),d=expandCatalogAliases(description);return terms.reduce((total,term)=>total+(n.includes(term)?8:d.includes(term)?1:0),0);};
   found=found.map(p=>({p,score:score(p.name,p.description||'')})).sort((a,b)=>b.score-a.score).slice(0,remaining).map(x=>x.p);
  }
  const fuzzyIds=new Set<string>();
  // Search a bounded tenant-only pool for spelling mistakes if no exact target was found.
  if(remaining&&!found.length&&!browse&&matching&&!candidateIds.length&&!exactName){
   const pool=await this.products.find({...filter,_id:{$nin:ids}}).select(fields).sort({featured:-1,order:1,_id:1}).limit(120).lean();
   const scored=pool.map(p=>({p,score:approximateCatalogScore(correction.positive,p.name,cats.find(x=>String(x._id)===String(p.categoryId))?.name||'')})).filter(x=>x.score>=3).sort((a,b)=>b.score-a.score);
   found=scored.slice(0,Math.min(8,remaining)).map(x=>x.p);found.forEach(p=>fuzzyIds.add(String(p._id)));
  }
  const used=[...ids,...found.map(p=>String(p._id))];
  const candidates=candidateIds.filter(aiOid).filter(id=>!used.includes(id)).slice(0,20);
  const context=!scoped.length&&remaining>found.length&&candidates.length?await this.products.find({...filter,_id:{$in:candidates}}).select(fields).sort({_id:1}).limit(remaining-found.length).lean():[];
  const docs=[...existing,...found,...context];
  return docs.map(p=>({id:String(p._id),...(fuzzyIds.has(String(p._id))?{approximate:true}:{}),name:p.name.slice(0,100),category:cats.find(x=>String(x._id)===String(p.categoryId))?.name||'',description:(p.description||'').slice(0,160),priceCents:price(p),groups:(p.addonGroups||[]).map(g=>({id:String(g._id),name:g.name.slice(0,80),min:g.required?Math.max(1,g.min||0):g.min||0,max:g.max??1,mode:g.pricingMode,addons:g.addons.map(a=>({id:String(a._id),name:a.name.slice(0,80),priceCents:a.priceCents??Math.round(a.price*100)}))}))}));
  }finally{whatsappMetrics.observe('catalog',Date.now()-catalogStarted);}
 }
 private async namedProducts(rid:Types.ObjectId,mentions:CatalogMention[]){
  const pattern=exactCatalogPattern(mentions);if(!pattern)return [];
  const live=await this.catalog(rid,'',[],[],pattern);
  return exactCatalogMatches(mentions,live);
 }
 private async groundedProductReply(c:any,d:Draft,store:Restaurant,botData:Parameters<typeof botReply>[1],text:string,mentions:CatalogMention[],pilot:boolean):Promise<{text:string;source:'RULE'}|null>{
  if(!mentions.length||d.pendingKey||d.pendingLine||d.cartEditProposal||d.reviewingCart||d.stage&&!['choice','fulfillment'].includes(d.stage))return null;
  const matches=await this.namedProducts(c.restaurantId,mentions);if(!matches.length)return null;
  const products=[...new Map(matches.map(x=>[x.product.id,x.product])).values()];
  const readOnly=mentions[0].purpose==='information'||!pilot;
  // Normalization can collide, or a leading number can be part of a name. Never guess the quantity.
  if(new Set(matches.map(x=>x.mention.quantity)).size>1)return {text:'Qual é o nome do produto e quantas unidades você deseja?',source:'RULE'};
  if(products.length!==1){
   if(products.every(p=>p.name===products[0].name&&p.category===products[0].category&&p.priceCents===products[0].priceCents))return {text:'Há mais de um cadastro com esse nome. Pode informar uma característica ou pedir um atendente?',source:'RULE'};
   // Use unique scoped IDs and the same numbered mapping as the checkout, not the model's guess.
   const shown=products.slice(0,6);const labels=shown.map((p,i)=>`${i+1}. ${p.name} (${p.category}) — ${aiMoney(p.priceCents)}`);
   if(readOnly&&d.items.length)return {text:labels.join('\n')+'\nSe quiser incluir algum, diga qual.',source:'RULE'};
   d.stage='choice';d.choicePurpose=readOnly||!matches.some(x=>x.mention.purpose==='purchase')?'browse':'purchase';d.pendingRequest=redactAI(`${matches[0].mention.quantity} unidades: ${text}`);d.pendingQuestion='Qual dessas opções você prefere?';d.candidateIds=shown.map(p=>p.id);d.shownChoices=shown.map(p=>({productId:p.id,label:p.name}));d.pendingVariant=undefined;d.selectedChoiceId=undefined;d.pendingOfferId=undefined;d.quote=undefined;await this.save(c,d);
   return {text:labels.join('\n')+'\nQual dessas opções você prefere?',source:'RULE'};
  }
  const product=products[0],mention=matches[0].mention;
  const explicitPurchase=matches.some(x=>x.mention.purpose==='purchase');
  const previouslyChoosing=d.stage==='choice'&&d.choicePurpose==='purchase'&&!!d.candidateIds?.includes(product.id);
  const purchase=pilot&&!readOnly&&(explicitPurchase||previouslyChoosing);
  if(!purchase){
   // A bare name or price query is not permission to buy. Answer with the actual item first.
   if(d.items.length||!pilot)return {text:`${product.name} — ${aiMoney(product.priceCents)}${pilot?' por unidade. Se quiser incluir, é só pedir.':''}`,source:'RULE'};
   d.stage='choice';d.choicePurpose='browse';d.pendingRequest=undefined;d.pendingQuestion='Quer incluir no pedido?';d.candidateIds=[product.id];d.pendingVariant=undefined;d.selectedChoiceId=product.id;d.pendingOfferId=product.id;d.shownChoices=undefined;d.quote=undefined;await this.save(c,d);
   return {text:`${product.name} — ${aiMoney(product.priceCents)}. Quer incluir no pedido?`,source:'RULE'};
  }
  const quantity=previouslyChoosing&&!explicitPurchase?quantityHint(d.pendingRequest||''):mention.quantity;
  d.stage='choice';d.choicePurpose='purchase';d.pendingRequest=redactAI(text);d.pendingQuestion=undefined;d.candidateIds=[product.id];d.pendingVariant=undefined;d.selectedChoiceId=undefined;d.shownChoices=undefined;d.pendingOfferId=undefined;d.agentProposal=undefined;d.checkoutChoices=undefined;d.offerId=undefined;d.offerPrice=undefined;d.quote=undefined;
  d.pendingLine={productId:product.id,quantity,addons:[],doneGroups:[]};
  return this.advanceLine(c,d,product,store,botData.menuUrl);
 }
 // Compatibility switch: only explicit false restores the former rules-first route.
 aiFirstEnabled(){return process.env.WHATSAPP_AI_FIRST!=='false';}
 private agentEnabled(){return process.env.WHATSAPP_AI_AGENT_ENABLED!=='false';}
 private async infer(c:any,message:any,products:AiProduct[],old:CheckoutItem[],draft:Draft,selectedVariant?:string,semanticCatalogSample=false):Promise<AgentPlan|null>{
  // A semantic pass is local to this turn; do not reserve/pay for the same input twice.
  const cached=c.aiFirstPlan as {key:string;plan:AgentPlan}|undefined;
  if(cached&&cached.key===message.key){
   const plan=cached.plan;const allowed=new Set([...products.map(p=>p.id),...(plan.discoveredProducts||[]).map(p=>p.id)]);
   const refs=[...plan.productIds,...plan.items.map(i=>(i as {productId?:string}|null)?.productId).filter(Boolean)];
   if(refs.every(id=>typeof id==='string'&&allowed.has(id)))return plan;
   // A broad first pass must never override the narrower backend choice scope.
   return {intent:'CLARIFY',productIds:[],items:[]};
  }
  const configured=process.env.WHATSAPP_AI_MODEL?.trim();const key=process.env.OPENAI_API_KEY?.trim();if(!this.ready()||!configured||!key){this.logger.warn('IA: configuração ausente');return null;}
  const operational=operationalAgentEnabled()&&this.orderPilot()&&this.aiFirstEnabled();const started=Date.now();
  const rid=c.restaurantId;const context={request:message.text,cartSize:old.length,candidateCount:products.length};
  const capacityKey=String(rid);
  const maxSteps=this.agentEnabled()?(operational?agentSteps():AGENT_MAX_STEPS):1;
  let capacity:TurnCapacity|undefined;
  // Hold unused slots while this process is running the turn. Only actual requests
  // get usage rows, so unused tool slots never appear in billing or statistics.
  const reserve=async(index:number)=>this.admission.run(capacityKey,async()=>{
   await assertActiveAiTurn(c);
   if(index<0||index>=maxSteps||capacity?.remaining===0)return null;
   // One fresh snapshot for every paid reservation, including tool continuations.
   // No cross-turn authorization/budget/model cache and no guard is skipped.
   const settings=await this.settings.findById(rid).select('aiEnabled aiBudget aiModelMode').lean();
   if(!settings?.aiEnabled)return null;
   const day=dateKey(),month=day.slice(0,7);
   const [daily,monthly,perChat]=await Promise.all([this.usage.countDocuments({restaurantId:rid,day}),this.usage.countDocuments({restaurantId:rid,month}),this.usage.countDocuments(this.usageScope(c,day))]);
   const limits=effectiveLimits(settings.aiBudget,installationLimits(process.env));
   const held=this.heldCapacity(rid,day,String(c._id),capacity);
   const calls=Math.min(capacity?.remaining??maxSteps,limits.daily-daily-held.daily,
    limits.monthly-monthly-held.monthly,limits.conversation-perChat-held.conversation);
   if(calls<=0){this.logger.warn(`IA: limite de chamadas atingido loja=${rid}`);return null;}
   const model=capacity?.model??await this.chooseModel(rid,month,configured,context,calls,held,effectiveAiMode(settings.aiModelMode));
   if(capacity&&(model===AI_MODELS.sol||model===AI_MODELS.astra)){
    // Other processes can record usage despite the local reservation. Keep the chosen
    // model, but check its actual share before sending another paid request.
    if(effectiveAiMode(settings?.aiModelMode)==='HYBRID'&&!hybridCapacityAllows(model,await this.monthlyModelUsage(rid,month)))return null;
   }
   if(await this.providerPaused(key,model)){this.quality(c,'PROVIDER_FAILURE');return null;}
   const usageKey=index===0?message.key:`agent:${index}:${message.key}`;
   try{await this.usage.create({restaurantId:rid,conversationId:c._id,key:usageKey,day,month,model});}
   catch(e:any){if(e.code===11000){this.logger.warn(`IA: reserva duplicada loja=${rid}`);return null;}throw e;}
   if(!capacity){
    capacity={day,conversationId:String(c._id),model,remaining:calls-1};
    const registered=this.turnCapacity.get(capacityKey)??new Set<TurnCapacity>();
    registered.add(capacity);this.turnCapacity.set(capacityKey,registered);
   }else{
    capacity.day=day;capacity.remaining=calls-1;
   }
   return {model,usageKey,lastAvailable:calls===1};
  });
  const record=async(usageKey:string,model:string,inputTokens:number,outputTokens:number)=>this.usage.updateOne({restaurantId:rid,key:usageKey},{$set:{status:'OK',inputTokens,outputTokens,estimatedCostBrl:modelCost(model,inputTokens,outputTokens,process.env)}});
  try{
   const contextStarted=Date.now();
   const currentCart=old.map(x=>({productId:x.productId,quantity:x.quantity,addons:x.addons||[],observation:redactAI(x.observation||'')}));
   // Persisted checkout state is the memory; do not send street, phone, name, payment or location fields.
   const pending=draft.pendingLine?{productId:draft.pendingLine.productId,quantity:draft.pendingLine.quantity,addons:draft.pendingLine.addons,doneGroups:draft.pendingLine.doneGroups,groupId:draft.pendingLine.groupId,observation:redactAI(draft.pendingLine.observation||'')}:undefined;
   const turnHistory=readTurnMemory(c.aiTurnMemory,c.sessionStartedAt);
   const lessons=await this.lessons(c,draft.stage);
   const privateFragment=adaptiveEnabled()&&draft.fulfillment==='DELIVERY'&&(explicitAddressFragment(message.text)||!!addressCorrection(message.text))&&!/[?？]/u.test(message.text)&&!operationalQuestion(message.text)&&!conversationalQuestion(message.text);
   const modelText=privateFragment?'[dado de cadastro recebido; backend valida]':this.aiFirstEnabled()&&contextualCheckoutEnabled()?checkoutModelInput(message.text,draft.stage):message.text;
   const preferredAddons=new Set([
    ...currentCart.flatMap(item=>item.addons.map(addon=>addon.addonId)),
    ...(pending?.addons.map(addon=>addon.addonId)||[]),
    ...(draft.shownChoices||[]).flatMap(choice=>choice.addonId?[choice.addonId]:[]),
   ]);
   const data={qualityLessons:lessons,...(dialogueContextEnabled()&&c.aiDialogue?{dialogueContext:dialogueProjection(draft,c.aiDialogue)}:{}),...(operational&&checkoutAgentEnabled()?{checkoutEvidence:authorizedCheckoutFacts(c.aiOriginalText||message.text,draft.stage,draft.checkoutChoices)||undefined,checkout:checkoutProjection(draft,!!this.customerName(c,draft))}:{}),request:redactAI(modelText),languageHint:commerceLanguage(redactAI(modelText)),selectedVariant:selectedVariant?variantSearchTerm(selectedVariant):undefined,conversationContext:{...currentConversationContext(draft),checkoutChoices:draft.checkoutChoices||[]},semanticCatalogSample,recent:draft.pendingRequest?[redactAI(draft.pendingRequest)]:[],lastQuestion:redactAI(draft.pendingQuestion||''),candidateIds:draft.candidateIds||[],products:products.map(p=>modelCatalogProduct(p,preferredAddons)),currentCart,...(this.agentEnabled()?{turnHistory,pendingLine:pending,selectedChoiceId:draft.selectedChoiceId,choicePurpose:draft.choicePurpose,pendingOfferId:draft.pendingOfferId,shownChoices:draft.shownChoices?.map(x=>({productId:x.productId,groupId:x.groupId,addonId:x.addonId,label:x.label}))}: {})};
   const cartIds=new Set([...old.map(x=>x.productId),...(pending?[pending.productId]:[])]);
   let encoded=JSON.stringify(data);
   // Preserve live products before old contextual snapshots if the request grows.
   while(encoded.length>36000&&turnHistory.length){turnHistory.shift();encoded=JSON.stringify(data);}
   while(encoded.length>36000){let index=data.products.length-1;while(index>=0&&cartIds.has(data.products[index].id))index--;if(index<0)break;data.products.splice(index,1);encoded=JSON.stringify(data);}
   if(encoded.length>36000)throw new AiRequestError('context_limit');
   whatsappMetrics.observe('context',Date.now()-contextStarted);
   if(!this.agentEnabled()){
    const reserved=await reserve(0);if(!reserved)return null;
    try{const r=await requestIntent(reserved.model,key,encoded,fetch,{pauses:this.pauses,tenantKey:String(rid),beforeStart:()=>assertActiveAiTurn(c)});await record(reserved.usageKey,reserved.model,r.inputTokens,r.outputTokens);return r.intent;}
    catch(e){await this.usage.updateOne({restaurantId:rid,key:reserved.usageKey},{$set:{status:'UNCONFIRMED'}});throw e;}
   }
   return await runAgent(encoded,{assertActive:()=>assertActiveAiTurn(c),onBlockedLanguage:()=>{this.quality(c,'UNVERIFIED_LANGUAGE');this.logger.warn('IA RC10.4: linguagem livre não verificada descartada');},products:products.filter(p=>data.products.some(candidate=>candidate.id===p.id)),cart:currentCart,pending,operational,checkoutTool:checkoutAgentEnabled()?this.operationalCheckoutTool(c,draft):undefined,draftItems:old.map(i=>({...i,addons:i.addons||[]})),allowDiscovery:!draft.stage&&!old.length||!!old.length&&!draft.pendingLine&&!draft.pendingKey,search:async query=>{const exact=await this.namedProducts(rid,catalogMentions(query));return exact.length?[...new Map(exact.map(x=>[x.product.id,x.product])).values()]:this.catalog(rid,query,old,draft.candidateIds||[]);},storeInfo:async()=>{const bot=c.aiBotData as Parameters<typeof botReply>[1]|undefined;const pay=await this.payments.find({restaurantId:rid,active:true}).select('method').lean();return {recebendoPedidos:bot?bot.open&&openingStatus(bot.openingHours,bot.timezone||'America/Belem').isOpen!==false:undefined,entrega:bot?.deliveryEnabled,retirada:bot?.pickupEnabled,horarios:bot?.openingHours,formasPagamento:[...new Set(pay.map((p:{method:string})=>p.method).filter((m:string)=>Object.hasOwn(paymentLabel,m)).map((m:string)=>paymentLabel[m]))]};}},async(input:AgentInput,index:number,lastStep:boolean)=>{
    const reserved=await reserve(index);if(!reserved)return null;
    try{const r=await requestAgentStep(reserved.model,key,input,lastStep||reserved.lastAvailable,fetch,operational,Math.max(1,Math.min(agentTimeout(),60000-(Date.now()-started))),{pauses:this.pauses,tenantKey:String(rid),beforeStart:()=>assertActiveAiTurn(c)});await record(reserved.usageKey,reserved.model,r.usage.inputTokens,r.usage.outputTokens);return r;}
    catch(e){await this.usage.updateOne({restaurantId:rid,key:reserved.usageKey},{$set:{status:'UNCONFIRMED'}});throw e;}
   });
  }catch(e){if(isAiTurnSuperseded(e))throw e;this.quality(c,'PROVIDER_FAILURE');this.logger.warn(`IA: ${JSON.stringify(safeAiFailure(e))} loja=${rid}`);return null;}
  finally{
   if(capacity){
    const remaining=this.turnCapacity.get(capacityKey);
    remaining?.delete(capacity);
    if(!remaining?.size)this.turnCapacity.delete(capacityKey);
   }
  }
 }
 async diagnoseAudio(){
  const {ready,code,model,maxSeconds}=audioConfig();
  if(!ready)return {ok:false,apiConnected:false,configurationOnly:true,model,elapsedMs:0,code,maxSeconds};
  // Explicit SUPER_ADMIN diagnostic: synthetic voice only, never customer media.
  // One paid transcription per click; the controller rate-limits this endpoint.
  const started=Date.now();
  try{
   const seconds=opusDuration(DIAGNOSTIC_VOICE);
   const text=await transcribeVoice(DIAGNOSTIC_VOICE,process.env.OPENAI_API_KEY!.trim(),fetch,{model,seconds});
   const sampleRecognized=/\bpizza\b/i.test(text);
   return {ok:sampleRecognized,apiConnected:true,configurationOnly:false,model,elapsedMs:Date.now()-started,
    maxSeconds,sampleRecognized,...(!sampleRecognized?{code:'unexpected_sample_transcript'}:{})};
  }catch(error){
   const failure=safeVoiceError(error);
   return {ok:false,apiConnected:false,configurationOnly:false,model,elapsedMs:Date.now()-started,
    maxSeconds,...failure};
  }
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
 /** All tools are scoped to the authenticated conversation. They stage proposals and never write orders. */
 private operationalCheckoutTool(c:any,draft:Draft):CheckoutToolHandler {
  return async(name,args,items,proposal)=>{
   const raw=typeof c.aiOriginalText==='string'?c.aiOriginalText:'';
   const bot=c.aiBotData as Parameters<typeof botReply>[1];const store=c.aiStore as Restaurant|undefined;
   const config:ReturnType<typeof effectiveConfig>=c.aiConfig||await this.config(c.restaurantId);
   const result=(output:unknown,next?:CheckoutProposal,reply?:CheckoutToolReply)=>({output,proposal:next,reply});
   if(name==='consultar_checkout'){const moved=!!proposal.facts?.fulfillment&&proposal.facts.fulfillment!==draft.fulfillment||!!proposal.facts?.previousAddress;return result(checkoutProjection({...draft,...proposal.facts,items,address:proposal.useAddress?true:moved?undefined:draft.address,locationAsked:moved?false:draft.locationAsked},!!this.customerName(c,draft)));}
   if(name==='consultar_historico'){
    if(!store||!config.memory||!config.p.repeat||!historyAllowed(store.establishmentType))return result({autorizado:false},undefined,{intent:'SHOW_HISTORY',text:'A memória de pedidos não está disponível nesta loja ou conversa.'});
    const live=await this.conversations.findOne({_id:c._id,restaurantId:c.restaurantId,human:{$ne:true},optedOut:{$ne:true}}).select('+memoryAllowedAt +memoryForgotAt').lean();
    const consent={...c,memoryAllowedAt:live?.memoryAllowedAt,memoryForgotAt:live?.memoryForgotAt};
    if(!live||!canRememberHistory(consent))return result({autorizado:false},undefined,{intent:'SHOW_HISTORY',text:'A memória de pedidos não está disponível nesta loja ou conversa.'});
    const [rows,active]=await Promise.all([this.recentHistory(consent,config.p.retentionDays),this.activeRepeat(consent,config.p.retentionDays)]);
    const concluidos=rows.slice(0,5).map(row=>({dia:row.completedAt?civilDay(row.completedAt,bot?.timezone||'America/Belem'):null,itens:row.items.slice(0,15).map(i=>({nome:redactAI(String(i.productName||'Produto').slice(0,100)),quantidade:i.quantity}))}));
    return result({autorizado:true,pedidoEmAndamento:!!active,concluidos},undefined,{intent:'SHOW_HISTORY',text:(concluidos.length?'Seus pedidos concluídos recentes nesta loja:\n'+concluidos.map(x=>`${x.dia||'Pedido anterior'} — ${x.itens.map(i=>`${i.quantidade}× ${i.nome}`).join(', ')}`).join('\n'):'Não encontrei pedidos concluídos autorizados no histórico.')+(active?' Você também tem um pedido em andamento.':'')});
   }
   if(name==='consultar_pedido'){
    if(!aiOid(String(c._id))||!/^\d{8,15}$/.test(String(c.customerPhone||'')))return result({encontrado:false});
    const row=await this.orders.findOne({restaurantId:c.restaurantId,phone:c.customerPhone,checkoutSource:'AI',idempotencyKey:{$regex:`^wa-ai:${String(c._id)}:`}}).sort({_id:-1}).select('status').lean();
    const status=row?statusLabel[row.status]||'Em conferência':null;return result({encontrado:!!row,status},undefined,{intent:'TRACK',text:status?`Seu pedido está: ${status}.`:'Não encontrei um pedido associado a esta conversa. Para uma compra pelo site, confira o link privado de acompanhamento.'});
   }
   if(name==='enviar_cardapio'||name==='transferir_atendimento')return result({solicitacaoRegistrada:false,acaoDisponivel:true,executada:false});
   if(draft.pendingKey||draft.cartEditProposal||draft.operationProposal||draft.agentProposal||draft.reviewingCart)return result({erro:'revisao_pendente'});
   if(name==='definir_entrega'||name==='definir_pagamento'){
    const facts=authorizedCheckoutFacts(raw,draft.stage,draft.checkoutChoices);
    if(!facts||name==='definir_entrega'&&facts.fulfillment!==args.modalidade||name==='definir_pagamento'&&facts.paymentMethod!==args.metodo)return result({erro:'escolha_nao_comprovada'});
    if(name==='definir_entrega'&&(!bot||facts.fulfillment==='DELIVERY'&&!bot.deliveryEnabled||facts.fulfillment==='PICKUP'&&!bot.pickupEnabled))return result({erro:'modalidade_indisponivel'});
    if(name==='definir_pagamento'&&!await this.payments.exists({restaurantId:c.restaurantId,active:true,method:facts.paymentMethod}))return result({erro:'pagamento_indisponivel'});
    // A complete explicit statement can supply both fields; applyCheckoutFacts rechecks them before commit.
    return result({simulado:true,modalidade:facts.fulfillment||null,pagamento:facts.paymentMethod||null},{...proposal,facts:{...proposal.facts,...facts}});
   }
   if(name==='definir_endereco'){
    if(!store||draft.pendingLine||draft.fulfillment!=='DELIVERY'&&proposal.facts?.fulfillment!=='DELIVERY'||!explicitAddressFragment(raw)||/[?？]/u.test(raw)||operationalQuestion(raw)||conversationalQuestion(raw))return result({erro:'endereco_nao_comprovado'});
    const addressInput=localAddressInput(raw);const a=collectAddress(addressInput,/^(?:meu )?endere[cç]o\b/i.test(addressInput)?{}:draft.addressPartial||draft.address||{},store.city||'',store.state||'',await this.knownNeighborhoods(c));
    if(a.error||!a.address)return result({erro:'endereco_incompleto_ou_invalido',campoFaltante:nextAddressField(a.partial)||null});
    return result({simulado:true,enderecoInformado:true},{...proposal,useAddress:true});
   }
   if(name==='consultar_taxa_entrega'||name==='finalizar_pedido'){
    const mode=proposal.facts?.fulfillment||draft.fulfillment;
    const addressInput=localAddressInput(raw);const address=mode==='DELIVERY'?(proposal.useAddress&&store?collectAddress(addressInput,/^(?:meu )?endere[cç]o\b/i.test(addressInput)?{}:draft.addressPartial||draft.address||{},store.city||'',store.state||'',await this.knownNeighborhoods(c)).address:mode===draft.fulfillment&&!proposal.facts?.previousAddress?draft.address:undefined):undefined;
    if(!items.length||!mode||mode==='DELIVERY'&&!address||draft.pendingLine)return result({pronto:false,checkout:checkoutProjection(draft),motivo:'dados_ou_itens_pendentes'},undefined,{intent:'SHOW_QUOTE',text:!items.length?'Seu carrinho está vazio.':draft.pendingLine?'Precisamos concluir a escolha do produto antes de calcular o total.':!mode?'Para calcular o total, preciso saber se é entrega ou retirada.':'Para calcular a taxa de entrega, preciso do endereço completo.'});
    // Real quote service, only pricing fields are returned to the model.
    try{
     const pricing=await this.validatedQuote(String(c.restaurantId),{items:items as CheckoutItem[],fulfillment:mode,address,paymentMethod:proposal.facts?.paymentMethod||draft.paymentMethod},'AI');
     return result({valoresCalculados:true,prontoParaRevisao:!!(proposal.facts?.paymentMethod||draft.paymentMethod)&&!!this.customerName(c,draft),subtotalCents:pricing.subtotalCents,deliveryFeeCents:pricing.deliveryFeeCents,developmentFeeCents:pricing.developmentFeeCents,customerServiceFeeCents:pricing.customerServiceFeeCents,discountCents:pricing.discountCents,totalCents:pricing.totalCents,pedidoCriado:false},undefined,{intent:'SHOW_QUOTE',text:[`Produtos: ${aiMoney(pricing.subtotalCents)}`,`Entrega: ${aiMoney(pricing.deliveryFeeCents)}`,pricing.customerServiceFeeCents?`Taxa de serviço: ${aiMoney(pricing.customerServiceFeeCents)}`:'',pricing.developmentFeeCents?`Taxa de desenvolvimento: ${aiMoney(pricing.developmentFeeCents)}`:'',pricing.discountCents?`Desconto: ${aiMoney(pricing.discountCents)}`:'',`Total: ${aiMoney(pricing.totalCents)}`, 'Nenhum pedido foi enviado.'].filter(Boolean).join('\n')});
    }catch{return result({pronto:false,erro:'checkout_nao_validado'},undefined,{intent:'SHOW_QUOTE',text:'Não consegui calcular o total com segurança. Vamos conferir os itens, a modalidade e o endereço antes de finalizar.'});}
   }
   return result({erro:'operacao_nao_disponivel'});
  };
 }
 private async askForCorrection(c:any,d:Draft,question:string){
  this.quality(c,'CLARIFICATION');
  d.quote=undefined;
  d.stage=undefined;
  d.checkoutChoices=undefined;
  d.reviewingCart=true;
  d.pendingQuestion=question;
  await this.save(c,d);
  return {text:question+' Mantive seus itens e ainda não enviei o pedido.',source:'RULE' as const};
 }
 private async cartProducts(c:any,d:Draft){return this.catalog(c.restaurantId,'',d.items);}
 private explicitCartQuestion(text:string){
  return /[?？]/u.test(text)&&(isCartEdit(text)||/^(?:(?:voce|voces) )?(?:pode|podem|poderia|poderiam|consegue|conseguem) (?:me )?(?:adicionar|acrescentar|incluir|colocar|trocar|substituir|remover|tirar|retirar)\b/.test(commerceLanguage(text)));
 }
 /** Read-only answer to a question during checkout. Never save/prepare or consume
  * an option just because checkoutCommand removed the question punctuation. */
 private async checkoutQuestion(c:any,d:Draft,bot:Parameters<typeof botReply>[1],text:string,plan?:AgentPlan){
  const reply=(value:string)=>({text:value,source:'RULE' as const,relatedConfirmation:this.readOnlyConfirmation(d)});
  if(wantsHuman(text))return {...botReply('atendente',bot),source:'RULE' as const};
  const command=checkoutCommand(text);
  const info=operationalQuestion(text)||(command.startsWith('pagamento ')?'PAYMENT_INFO':undefined);
  if(info){const answer=await this.informationalReply(info,c,d,bot,text,'RULE');if(answer)return answer;}
  if(plan&&['HOURS','DELIVERY','PAYMENT_INFO','TRACK'].includes(plan.intent)){const answer=await this.informationalReply(plan.intent,c,d,bot,text,'AI');if(answer)return answer;}
  if(plan?.intent==='MENU')return {...botReply('1',bot),source:'RULE' as const,sendRequestedMenu:true,relatedConfirmation:this.readOnlyConfirmation(d)};
  const mentions=catalogMentions(text).filter(m=>m.purpose==='information');
  if(mentions.length){const found=await this.namedProducts(c.restaurantId,mentions);if(found.length){const products=[...new Map(found.map(x=>[x.product.id,x.product])).values()];return reply(products.slice(0,4).map(p=>`${p.name} — ${aiMoney(p.priceCents)} por unidade.`).join('\n')+'\n'+resumeQuestion(d));}}
  if(d.cartEditProposal){
   const proposal=d.cartEditProposal;const old=d.items[proposal.edit.index];
   const products=await this.catalog(c.restaurantId,'',d.items,proposal.edit.replacement?[proposal.edit.replacement.productId]:[]);
   if(old){const before=this.summary([old],products);return reply('A alteração ainda não foi aplicada. '+(proposal.edit.replacement?`Posso trocar ${before} por ${this.summary([proposal.edit.replacement],products)}?`:`Posso retirar ${before} do pedido?`));}
   return reply('A alteração ainda não foi aplicada. Qual item deseja revisar?');
  }
  if(d.agentProposal)return reply('A opção ainda não foi aplicada. '+(d.pendingQuestion||'Confirma a opção proposta?'));
  // A flavor question still belongs to the products/size already shown. Read
  // their live flavor groups without selecting a product or changing the draft.
  if(d.stage==='choice'&&!d.pendingOfferId&&flavorQuestion(text.replace(/？/gu,'?'))){
   const ids=d.pendingLine?[d.pendingLine.productId]:d.candidateIds||[];
   if(ids.length){
    const live=(await this.catalog(c.restaurantId,'',d.items,ids)).filter(p=>ids.includes(p.id)&&(!d.pendingVariant||!!d.pendingLine||productVariant(p)===d.pendingVariant));
    const seen=new Set<string>();const lines:string[]=[];
    for(const p of live){for(const g of p.groups.filter(g=>/sabor/i.test(g.name))){const key=g.addons.map(a=>a.name).join('|');if(!key||seen.has(key))continue;seen.add(key);lines.push(`${p.name}: ${g.addons.slice(0,6).map(a=>a.name).join(', ')}${g.addons.length>6?' e outros':''}.`);if(lines.length>=3)break;}if(lines.length>=3)break;}
    if(lines.length)return reply(lines.join('\n')+'\nQual sabor você gostaria? Posso mostrar mais opções depois de escolher a pizza.');
   }
  }
  if(d.pendingLine){
   const line=d.pendingLine;const product=(await this.catalog(c.restaurantId,'',d.items,[line.productId])).find(p=>p.id===line.productId);
   const group=product?.groups.find(g=>g.id===line.groupId);
   if(group)return reply(`${product!.name}\n${group.name}:\n${compactAddonText(group,true,line.addonPage??0)}\n${group.min===0?'Quer acrescentar alguma opção ou prefere seguir sem esse adicional?':'Qual opção você prefere?'}`);
   return reply(d.pendingQuestion||'Qual opção você quer escolher para esse produto?');
  }
  const offerId=d.pendingOfferId||d.offerId;
  if(offerId){const product=(await this.catalog(c.restaurantId,'',d.items,[offerId])).find(p=>p.id===offerId);return reply(product?`${product.name} — ${aiMoney(product.priceCents)}. Quer incluir no pedido?`:'Essa opção precisa ser conferida no cardápio. Qual produto você gostaria?');}
  if(d.stage==='fulfillment'){const modes=[bot.deliveryEnabled?'entrega':'',bot.pickupEnabled?'retirada':''].filter(Boolean);return reply(modes.length?`As opções disponíveis são ${modes.join(' ou ')}. Qual você prefere?`:'Não há modalidade disponível agora. Podemos consultar um atendente.');}
  if(d.stage==='payment'){const answer=await this.informationalReply('PAYMENT_INFO',c,d,bot,text,'RULE');if(answer)return answer;}
  if(d.stage==='change')return reply(d.needsChange===true?'Para quanto precisa de troco?':'Vai precisar de troco? Se sim, para quanto?');
  if(d.stage==='confirm'&&d.quote){
   const query=commerceLanguage(text).replace(/[?？!.]+$/,'').trim();
   if(/^quanto (?:fica|ficam|da|custa|custam) (?:duas|dois|\d+) (?:dessas|desses|iguais)$/.test(query))
    return {text:'De qual produto você quer saber o preço para essa quantidade? Seu pedido continua igual.',source:'RULE' as const};
   if(/^(?:tem como|da para|posso|pode) (?:dividir|misturar) (?:o |os |dois |2 )?sabor(?:es)?$/.test(query)){
    const pizzas=(await this.cartProducts(c,d)).filter(p=>isPizza(p)&&d.items.some(i=>i.productId===p.id));
    const flavors=pizzas.length===1?pizzas[0].groups.filter(g=>/sabor/i.test(g.name)):[];
    if(flavors?.length===1){
     const max=Math.min(flavors[0].max,flavors[0].addons.length);
     if(max>0)return reply(pizzas[0].name+(max===1?' permite um sabor.':' permite até '+max+' sabores.')+' Mantive seu pedido como estava.');
    }
    return {text:'Qual pizza você quer conferir? A quantidade de sabores depende da opção escolhida.',source:'RULE' as const};
   }
   return {text:'Ainda não consegui esclarecer essa dúvida. Pode me dar mais um detalhe ou pedir um atendente? Seu pedido continua em revisão.',source:'RULE' as const};
  }
  if(plan?.intent==='SEARCH'&&plan.productIds.length){const products=(await this.catalog(c.restaurantId,text,d.items,plan.productIds)).filter(p=>plan.productIds.includes(p.id));if(products.length)return reply(compactProductChoices(products)+'\n'+resumeQuestion(d));}
  return reply(d.pendingQuestion||resumeQuestion(d));
 }
 /** Read-only interruption: no save/prepare, no quote mutation, no implicit confirmation. */
 private async contextualPrice(c:any,d:Draft):Promise<string>{
  const continuation=d.operationProposal||d.cartEditProposal||d.agentProposal?' A alteração proposta ainda está pendente.':d.stage==='confirm'?' Para enviar, confira a revisão do pedido.':` ${resumeQuestion(d)}`;
  if(!d.items.length)return 'Ainda não há itens completos no carrinho. '+(d.operationProposal?'A alteração proposta ainda está pendente.':resumeQuestion(d));
  try{
   const live=await this.cartProducts(c,d);const valid=parseAiItems(d.items.map(i=>({...i,addons:i.addons||[]})),live);
   if(!valid)return 'Algum item precisa ser conferido no cardápio antes de calcular o valor.'+continuation;
   const subtotal=valid.reduce((sum,row)=>{const p=live.find(x=>x.id===row.productId)!;const selected=(row.addons||[]).map(a=>{const cents=p.groups.find(g=>g.id===a.groupId)!.addons.find(o=>o.id===a.addonId)!.priceCents;return {groupId:a.groupId,priceCents:cents,price:cents/100};});return sum+row.quantity*(p.priceCents+applyAddonPricing(p.groups.map(g=>({_id:g.id,pricingMode:g.mode})),selected).reduce((n,a)=>n+a.priceCents,0));},0);
   if(!d.pendingLine&&d.fulfillment&&(d.fulfillment!=='DELIVERY'||d.address)){
    try{const p=await this.validatedQuote(String(c.restaurantId),{items:valid,fulfillment:d.fulfillment,address:d.fulfillment==='DELIVERY'?d.address:undefined,paymentMethod:d.paymentMethod},'AI');return `Total: ${aiMoney(p.totalCents)} (com as taxas aplicáveis).`+continuation;}catch{/* subtotal is still valid, not a final quote */}
   }
   return `Os itens já montados somam ${aiMoney(subtotal)}, sem taxas ou descontos.`+(d.pendingLine?' Ainda falta concluir um produto.':'')+continuation;
  }catch{return 'Não consegui consultar os valores agora. Seu pedido continua como estava.'+continuation;}
 }

 /** A commercial consultation never changes the cart or accepts an outstanding question. */
 private async commercialAdvice(c:any,d:Draft,query:CommercialQuery,pref:ReturnType<typeof preferences>):Promise<string>{
  const budget=query.budgetCents??c.aiDialogue?.budgetCents;
  const q:CommercialQuery={...query,...(budget!==undefined?{budgetCents:budget}:{})};
  const continuation=d.operationProposal||d.cartEditProposal||d.agentProposal?' A alteração proposta continua pendente.':d.pendingLine?' A escolha do produto atual continua pendente.':d.stage==='confirm'?' O resumo atual continua pendente de confirmação.':d.stage==='offer'?' A sugestão anterior continua pendente; você pode recusá-la.':d.items.length?' Seu carrinho continua como está.':'';
  try{
   const live=d.items.length?await this.cartProducts(c,d):[];
   const subtotal=d.items.length?commercialSubtotal(d.items,live):undefined;
   let currentTotal:number|undefined;
   if(subtotal!==undefined&&!d.pendingLine&&d.fulfillment&&d.paymentMethod&&(d.fulfillment!=='DELIVERY'||d.address)){
    try{const price=await this.validatedQuote(String(c.restaurantId),{items:d.items,fulfillment:d.fulfillment,address:d.fulfillment==='DELIVERY'?d.address:undefined,paymentMethod:d.paymentMethod},'AI');if(Number.isSafeInteger(price.totalCents)&&price.totalCents>=0)currentTotal=price.totalCents;}catch{/* do not call a subtotal a total */}
   }
   const status=currentTotal!==undefined?`Seu pedido atual totaliza ${aiMoney(currentTotal)}.`:subtotal!==undefined?`Os itens atuais somam ${aiMoney(subtotal)}, sem taxas ou descontos.`:'';
   const limit=budget!==undefined?`${query.budgetCents!==undefined&&!query.explicitBudget?'Faixa consultada':'Limite informado'}: ${aiMoney(budget)}. `:'';
   const over=budget!==undefined&&currentTotal!==undefined&&currentTotal>budget?' O total atual ultrapassa esse limite.':budget!==undefined&&subtotal!==undefined&&subtotal>budget?' O subtotal dos itens ultrapassa esse limite.':'';
   if(query.kind==='cheaper'&&d.stage==='offer')return 'Podemos seguir sem esse adicional. Se preferir, diga qual produto quer comparar ou ajustar.'+continuation;
   if(query.kind==='cheaper'&&d.items.length>1)return `${status} Posso procurar alternativas mais econômicas. Qual item você quer comparar ou ajustar?${continuation}`;
   let category:string|undefined,below:number|undefined;
   if(query.kind==='cheaper'&&d.items.length===1){const p=live.find(x=>x.id===d.items[0].productId);if(!p||!p.category||subtotal===undefined)return 'Qual produto você quer comparar?'+continuation;category=p.category;below=Math.floor(subtotal/d.items[0].quantity);}
   // Browse the store's actual active categories once. A hard-coded list of seven
   // cuisines both excluded compatible merchants and multiplied database work.
   const pool=await this.catalog(c.restaurantId,query.kind==='combos'?'combos':category||'quais produtos tem?',[],[],undefined,120);
   const rows=commercialOptions(pool,q,[...pref.excludedIds,...d.items.map(i=>i.productId)],category,below);
   const heading=query.kind==='combos'?'Combos cadastrados encontrados, por preço:':'Opções encontradas, por preço:';
   const disclaimer='Valores por unidade, antes de taxas e descontos. Produtos configuráveis dependem das escolhas. As opções podem ter composições ou tamanhos diferentes.';
   const body=rows.length?`${heading}\n${renderCommercialOptions(rows)}\n${disclaimer}\nSe quiser comparar ou trocar algum item, diga o nome.`:'Não encontrei opções compatíveis na consulta ao cardápio. Posso conferir outro produto ou tamanho, sem alterar seu pedido.';
   return [limit+status+over,body].filter(x=>x.trim()).join('\n')+continuation;
  }catch{return 'Não consegui consultar as opções agora. Podemos continuar com o pedido atual.'+continuation;}
 }

 private async knownNeighborhoods(c:any):Promise<string[]>{
  try{const rows=await this.zones.find({restaurantId:c.restaurantId,active:true,coverageType:{$ne:DeliveryCoverageType.ALL}}).select('name coverageType').limit(500).lean();return rows.filter(z=>z.coverageType!=='ALL'&&typeof z.name==='string').map(z=>z.name);}catch{return [];}
 }
 private summary(items:CheckoutItem[],products:AiProduct[]){return items.map(i=>{const p=products.find(x=>x.id===i.productId);const names=i.addons?.map(a=>{const group=p?.groups.find(g=>g.id===a.groupId);return {group:group?.name||'Adicional',name:group?.addons.find(x=>x.id===a.addonId)?.name||'adicional indisponível'};})||[];const labels=p&&isPizza(p)?[...new Set(names.map(a=>a.group))].map(group=>`${group}: ${names.filter(a=>a.group===group).map(a=>a.name).join(', ')}`).join('; '):names.map(a=>a.name).join(', ');return `${i.quantity}× ${p?.name||'Produto indisponível'}${labels?' ('+labels+')':''}${i.observation?' — '+i.observation:''}`;}).join('\n');}
 private async ask(c:any,d:Draft,stage:Draft['stage'],text:string,checkoutChoices?:string[]){d.stage=stage;d.checkoutChoices=checkoutChoices;d.quote=undefined;if(stage!=='choice')d.pendingQuestion=resumeQuestion(d);d.agentProposal=undefined;if(stage!=='choice'){d.shownChoices=undefined;d.selectedChoiceId=undefined;d.pendingLine=undefined;d.pendingOfferId=undefined;d.choicePurpose=undefined;}await this.save(c,d);return text;}
 private invalidCartRows(d:Draft,products:AiProduct[]){return d.items.filter(i=>!parseAiItems([{...i,addons:i.addons||[]}],products));}
 private async recoverCart(c:any,d:Draft,products:AiProduct[]){
  const invalid=this.invalidCartRows(d,products);d.invalidCart=true;d.quote=undefined;d.stage='choice';d.shownChoices=undefined;d.selectedChoiceId=undefined;d.candidateIds=undefined;d.pendingQuestion=undefined;d.checkoutChoices=undefined;d.cartEditProposal=undefined;d.agentProposal=undefined;d.reviewingCart=undefined;
  await this.save(c,d);
  const names=invalid.map(i=>products.find(p=>p.id===i.productId)?.name).filter(Boolean);
  this.logger.warn(`IA carrinho inválido: loja=${String(c.restaurantId)} linhasInvalidas=${invalid.length} totalLinhas=${d.items.length}`);
  return `Seu carrinho tem ${invalid.length} ${invalid.length===1?'item que mudou ou ficou indisponível':'itens que mudaram ou ficaram indisponíveis'}${names.length?' ('+[...new Set(names)].join(', ')+')':''}. Posso remover apenas os itens indisponíveis e manter os demais. Responda “remover indisponíveis” ou “novo pedido” para começar do zero.`;
 }
 private async prepare(c:any,d:Draft,store:Restaurant){
  d.reviewingCart=undefined;d.cartEditProposal=undefined;
  if(!d.items.length)return 'Me conta o que você gostaria de pedir! 😊';
  const products=await this.cartProducts(c,d);if(this.invalidCartRows(d,products).length)return this.recoverCart(c,d,products);if(!parseAiItems(d.items.map(i=>({...i,addons:i.addons||[]})),products))return this.ask(c,d,'choice','Seu carrinho excedeu os limites de itens ou quantidades. Remova algum item ou diga novo pedido.');d.invalidCart=undefined;
  const summary=this.summary(d.items,products);const config:ReturnType<typeof effectiveConfig>=c.aiConfig||await this.config(c.restaurantId);const pref=config.p;
  if(config.sales&&store.open&&!d.suggestionDone&&!d.quote&&!d.pendingKey&&!d.pendingLine&&d.items.length<15){
   // Mark the opportunity before presenting it; a later checkout step must not repeat it.
   d.suggestionDone=true;
   if(!skipCommercialOffer(c.aiOriginalText||'')&&(!commercialEnabled()||c.aiDialogue?.budgetCents===undefined)){
    let offer:AiProduct|undefined;
    try{
     // Separate category lookups prevent a single category crowding out the bounded catalog.
     const queries=store.establishmentType==='CLOTHING'?['acessorios']:['bebidas','sobremesas','acompanhamentos'];
     const pools=await Promise.all([...queries.map(q=>this.catalog(c.restaurantId,q,d.items)),this.catalog(c.restaurantId,'',d.items,pref.priorityIds)]);
     const pool=[...new Map(pools.flat().map(p=>[p.id,p])).values()];
     const live=config.memory&&historyAllowed(store.establishmentType)?await this.conversations.findOne({_id:c._id,restaurantId:c.restaurantId}).select('+memoryAllowedAt +memoryForgotAt').lean():null;
     const favorites=live&&canRememberHistory(live)?rankFavorites(await this.recentHistory({...c,memoryAllowedAt:live.memoryAllowedAt,memoryForgotAt:live.memoryForgotAt},pref.retentionDays)):[];
     offer=chooseSuggestion(pool,d.items.map(i=>i.productId),pref,store.establishmentType,favorites.map(x=>x.id),products,d.items);
    }catch{this.logger.warn('IA: sugestão comercial indisponível; checkout preservado');}
    if(offer){d.offerId=offer.id;d.offerPrice=offer.priceCents;const response=await this.ask(c,d,'offer',toneReply(`${summary}\n\nQuer acrescentar ${offer.name} por ${aiMoney(offer.priceCents)}?\n1. Sim\n2. Não, obrigado`,pref));await this.saleEvent(c,'OFFERED',offer.id);return response;}
   }
   await this.save(c,d);
  }
  if(!d.fulfillment)return this.ask(c,d,'fulfillment',`${summary}\n\nVai ser para entrega ou retirada?${this.aiFirstEnabled()&&contextualCheckoutEnabled()?'':' (1. Entrega | 2. Retirada)'}`,['entrega','retirada']);
  if(d.fulfillment==='DELIVERY'&&!d.address&&config.memory&&historyAllowed(store.establishmentType)&&!d.memoryAddressAsked&&!d.addressPartial){
   d.memoryAddressAsked=true;
   let previous:Awaited<ReturnType<WhatsappAiService['previousOrder']>>|null=null;
   try{const live=await this.conversations.findOne({_id:c._id,restaurantId:c.restaurantId}).select('+memoryAllowedAt +memoryForgotAt').lean();previous=await this.previousOrder({...c,memoryAllowedAt:live?.memoryAllowedAt,memoryForgotAt:live?.memoryForgotAt},pref.retentionDays,true);}catch(e){if(!unifiedEnabled())throw e;this.logger.warn('IA RC9: histórico de endereço indisponível; solicitando endereço atual');}
   const a=previous?.address;
   if(previous&&a?.neighborhood&&this.rememberedAddress(a,store)){d.memoryOrderId=String(previous._id);return this.ask(c,d,'memoryAddress',`Você quer usar o endereço da última entrega, no bairro ${a.neighborhood}? Pode dizer ‘mesmo endereço’ ou ‘outro endereço’.`);}
  }
  if(d.fulfillment==='DELIVERY'&&!d.address){const field=nextAddressField(d.addressPartial);return this.ask(c,d,'address',addressQuestions[field||'street']);}
  if(d.fulfillment==='DELIVERY'&&d.address&&!d.address.mapUrl&&!d.locationAsked)return this.ask(c,d,'location',locationQuestion);
  if(!d.paymentMethod){const pay=await this.payments.find({restaurantId:c.restaurantId,active:true}).select('method').lean();const methods:string[]=pay.map(p=>p.method).filter(m=>typeof m==='string'&&Object.hasOwn(paymentLabel,m));let preferred:string|undefined;if(config.memory&&historyAllowed(store.establishmentType)){try{const live=await this.conversations.findOne({_id:c._id,restaurantId:c.restaurantId}).select('+memoryAllowedAt +memoryForgotAt').lean();const prior=await this.previousOrder({...c,memoryAllowedAt:live?.memoryAllowedAt,memoryForgotAt:live?.memoryForgotAt},pref.retentionDays);if(prior&&methods.includes(prior.paymentMethod))preferred=prior.paymentMethod;}catch(e){if(!unifiedEnabled())throw e;this.logger.warn('IA RC9: preferência de pagamento indisponível; exibindo formas atuais');}}return this.ask(c,d,'payment',`Como prefere pagar?\n${methods.map((m,i)=>`${i+1}. ${paymentLabel[m]}${m===preferred?' (última compra)':''}`).join('\n')||'Nenhuma forma de pagamento disponível. Consulte o cardápio ou peça um atendente.'}`,methods.map(m=>'pagamento '+m));}
  // Mixed snapshots may persist an unanswered optional boolean as null.
  // Only an explicit boolean records the customer's choice about cash change.
  if(d.paymentMethod==='CASH'&&typeof d.needsChange!=='boolean')return this.ask(c,d,'change','Vai precisar de troco? Se sim, para quanto?');
  if(!this.customerName(c,d))return this.ask(c,d,'name','Qual nome coloco no pedido? 😊');
  try{
   const input=this.checkoutInput(c,d);const p=await this.validatedQuote(String(c.restaurantId),input,'AI');if(d.needsChange&&(!Number.isSafeInteger(d.changeForCents)||d.changeForCents!<p.totalCents)){d.needsChange=undefined;return this.ask(c,d,'change',`O total é ${aiMoney(p.totalCents)}. Para quanto precisa de troco?`);}
   const code=randomBytes(4).toString('hex').toUpperCase();d.stage='confirm';d.pendingQuestion='Posso enviar o pedido para a loja?';d.checkoutChoices=undefined;d.quote={code,pricing:{developmentFeeCents:p.developmentFeeCents,totalCents:p.totalCents},fingerprint:this.quoteFingerprint(c,d,products,p),expires:Date.now()+10*60000,...(c.aiMessageKey?{promptKey:`bot:${c.aiMessageKey}`}:{})};await this.save(c,d);
   const budget= commercialEnabled()&&config.sales?c.aiDialogue?.budgetCents:undefined;
   const budgetWarning=budget!==undefined&&p.totalCents>budget?`\nO total ficou ${aiMoney(p.totalCents-budget)} acima do orçamento informado. Se quiser, podemos ajustar o pedido antes de enviar.`:'';
   const fees=[['Entrega',p.deliveryFeeCents],['Taxa de serviço',p.customerServiceFeeCents],['Taxa de desenvolvimento',p.developmentFeeCents],['Desconto',-p.discountCents]] as const;
   return `Confere seu pedido? 😊\n${summary}\n${d.fulfillment==='DELIVERY'?'Entrega: '+[d.address?.street,d.address?.number,d.address?.neighborhood,d.address?.zipCode,d.address?.complement,d.address?.reference].filter(Boolean).join(', '):'Retirada no local'}${d.fulfillment==='DELIVERY'&&d.address?.mapUrl?' · Localização recebida':''} · ${paymentLabel[d.paymentMethod]||d.paymentMethod}${d.needsChange?` (troco para ${aiMoney(d.changeForCents!)})`:''}\nNome: ${this.customerName(c,d)}\nProdutos: ${aiMoney(p.subtotalCents)}${fees.filter(([,n])=>n!==0).map(([label,n])=>`\n${label}: ${aiMoney(n)}`).join('')}\n*Total: ${aiMoney(p.totalCents)}*${d.needsChange&&d.changeForCents!==undefined?`\nTroco: ${aiMoney(d.changeForCents-p.totalCents)}`:''}${budgetWarning}\n\nPosso enviar o pedido para a loja?${c.aiVoice?' Se estiver certo, escreva SIM para confirmar.':''}`;
  }catch(e){this.quality(c,'FALLBACK');d.quote=undefined;d.reviewingCart=true;await this.save(c,d);return `${e instanceof BadRequestException?e.message:'Não consegui validar o pedido agora.'} Seus itens estão mantidos. Pode ajustar o pedido ou pedir para finalizar novamente.`;}
 }
 private quoteFingerprint(c:any,d:Draft,products:AiProduct[],pricing:unknown){
  const {confirmedPricing:_,...input}=this.checkoutInput(c,d);
  return createHash('sha256').update(JSON.stringify({input,products,pricing})).digest('hex');
 }
 private customerName(c:any,d:Draft):string { const name=String(d.customerName||c.customerName||'').trim();return /[\p{L}]{2}/u.test(name)?name.slice(0,100):''; }
 private checkoutInput(c:any,d:Draft):CheckoutInput{return {items:d.items,customerName:this.customerName(c,d),phone:c.customerPhone,fulfillment:d.fulfillment!,address:d.fulfillment==='DELIVERY'?d.address:undefined,paymentMethod:d.paymentMethod!,needsChange:d.needsChange===true,changeForCents:d.needsChange?d.changeForCents:undefined,confirmedPricing:d.quote?.pricing,...(d.acceptedOfferId&&d.items.some(i=>i.productId===d.acceptedOfferId)?{aiSuggestedProductId:d.acceptedOfferId}:{})};}
 private async advanceLine(c:any,d:Draft,p:AiProduct,store:Restaurant,url:string):Promise<{text:string;source:'RULE'}>{
  const line=d.pendingLine!;d.agentProposal=undefined;
  // Carry over the explicit flavor of the selected pizza across the size/type choice.
  if(isPizza(p)&&d.choicePurpose==='purchase'&&d.pendingRequest&&d.candidateIds?.includes(p.id)){
   for(const group of p.groups.filter(g=>/sabor/i.test(g.name)&&!line.doneGroups.includes(g.id)&&!line.addons.some(a=>a.groupId===g.id))){
    const found=pizzaFlavorsFromContext(d.pendingRequest,group);
    if(found){line.addons.push(...found.map(a=>({groupId:group.id,addonId:a.id})));if(found.length>=group.min)line.doneGroups.push(group.id);}
   }
  }
  const next=p.groups.find(g=>!line.doneGroups.includes(g.id)&&g.addons.length>0);
  if(next){
   line.groupId=next.id;line.addonPage=undefined;d.stage='choice';d.quote=undefined;d.selectedChoiceId=p.id;d.shownChoices=numberedOptions([p],compactGroup(next));d.candidateIds=[p.id];
   const previousNames=line.addons.map(a=>p.groups.find(g=>g.id===a.groupId)?.addons.find(x=>x.id===a.addonId)?.name).filter(Boolean);
   const intro=previousNames.length?`Perfeito! ${previousNames.slice(0,4).join(', ')}${previousNames.length>4?' e outros':''}.`:`${p.name} — ${aiMoney(p.priceCents)}`;
   const selectedCount=line.addons.filter(a=>a.groupId===next.id).length;const missing=Math.max(0,next.min-selectedCount);const flexiblePizza=isPizza(p)&&/\bsabores?\b/i.test(next.name)&&next.min===1&&next.max>1;const question=flexiblePizza&&line.awaitingOtherHalf?'Qual sabor você quer na outra metade? Se preferir a pizza inteira do sabor já escolhido, diga “só esse”.':flexiblePizza?`Qual sabor você prefere? Pode escolher 1 sabor inteiro ou até ${next.max} sabores.`:selectedCount>0&&missing>0?`Falta escolher mais ${missing} ${missing===1?'opção':'opções'} de ${next.name.toLowerCase()}. Qual você prefere?`:`${next.min>0?'Escolha':'Quer acrescentar'} ${next.name.toLowerCase()}${next.max>1?` (até ${next.max})`:''}?`;
   const answer=`${intro}\n${question}\n${compactAddonText(next)}${next.min===0?'\nSe não quiser, é só dizer não.':''}`;
   d.pendingQuestion=answer.slice(0,500);await this.save(c,d);return {text:answer,source:'RULE'};
  }
  const entry:CheckoutItem={productId:p.id,quantity:line.quantity,addons:line.addons,observation:line.observation||''};
  const products=await this.catalog(c.restaurantId,'',d.items,[p.id]);
  if(this.invalidCartRows(d,products).length){return {text:await this.recoverCart(c,d,products),source:'RULE'};}
  const items=parseAiItems([...d.items,entry].map(i=>({...i,addons:i.addons||[]})),products);
  if(!items){d.quote=undefined;d.stage='choice';d.pendingQuestion='Essa configuração mudou ou excede os limites do pedido. Podemos revisar a pizza ou começar um novo pedido.';await this.save(c,d);this.logger.warn(`IA linha inválida: loja=${String(c.restaurantId)} grupos=${line.addons.length}`);return {text:d.pendingQuestion,source:'RULE'};}
  d.items=items;d.pendingLine=undefined;d.shownChoices=undefined;d.selectedChoiceId=undefined;d.pendingRequest=undefined;d.pendingQuestion=undefined;d.pendingVariant=undefined;d.candidateIds=items.map(i=>i.productId);d.quote=undefined;
  await this.save(c,d);return {text:await this.prepare(c,d,store),source:'RULE'};
 }
 private cartFingerprint(d:Draft){return createHash('sha256').update(JSON.stringify(d.items)).digest('hex');}
 private async commitCartEdit(c:any,d:Draft,edit:CartEdit,products:AiProduct[],store:Restaurant,source:'AI'|'RULE'){
  const next=applyCartEdit(d.items,products,edit);
  if(next===null)return {text:'Essa alteração não está disponível. Qual item você quer ajustar?',source};
  d.items=next;d.quote=undefined;d.stage=undefined;d.cartEditProposal=undefined;d.reviewingCart=undefined;d.pendingLine=undefined;d.agentProposal=undefined;d.pendingOfferId=undefined;d.offerId=undefined;d.offerPrice=undefined;d.shownChoices=undefined;d.selectedChoiceId=undefined;d.pendingRequest=undefined;d.pendingQuestion=undefined;d.pendingVariant=undefined;d.checkoutChoices=undefined;d.candidateIds=next.map(i=>i.productId);d.suggestionDone=true;
  if(d.acceptedOfferId&&!next.some(i=>i.productId===d.acceptedOfferId))d.acceptedOfferId=undefined;
  if(!next.length){await this.save(c,null);return {text:'Retirei o item. Seu carrinho está vazio. O que gostaria de pedir?',source};}
  await this.save(c,d);return {text:'Pronto, ajustei seu pedido.\n'+await this.prepare(c,d,store),source};
 }
 private async commitOperationalDraft(c:any,d:Draft,items:CheckoutItem[],store:Restaurant,source:'AI'|'RULE'){
  if(!items.length){await this.save(c,null);return {text:'Pronto! Seu carrinho está vazio.',source};}
  d={...d,items,operationProposal:undefined,invalidCart:undefined,stage:undefined,quote:undefined,cartEditProposal:undefined,reviewingCart:undefined,agentProposal:undefined,pendingLine:undefined,pendingOfferId:undefined,offerId:undefined,offerPrice:undefined,shownChoices:undefined,selectedChoiceId:undefined,pendingRequest:undefined,pendingQuestion:undefined,pendingVariant:undefined,checkoutChoices:undefined,candidateIds:items.map(i=>i.productId),suggestionDone:d.suggestionDone||!preservesCart(d.items,items),acceptedOfferId:items.some(i=>i.productId===d.acceptedOfferId)?d.acceptedOfferId:undefined};
  await this.save(c,d);return {text:'Pronto, ajustei seu carrinho.\n'+await this.prepare(c,d,store),source};
 }
 private async proposeCartEdit(c:any,d:Draft,plan:AgentPlan,products:AiProduct[]){
  const live=[...new Map([...products,...(plan.discoveredProducts||[])].map(p=>[p.id,p])).values()];
  const edit=modelCartEdit(plan,d.items,live);
  if(!edit){d.quote=undefined;d.stage=undefined;d.checkoutChoices=undefined;d.reviewingCart=true;await this.save(c,d);return {text:'Qual item do seu pedido você quer alterar?',source:'AI' as const};}
  const old=this.summary([d.items[edit.index]],live),replacement=edit.replacement?this.summary([edit.replacement],live):'';
  d.cartEditProposal={edit,base:this.cartFingerprint(d),...(operationalCoreEnabled()&&c.aiMessageKey?{promptKey:`bot:${c.aiMessageKey}`}:{})};d.reviewingCart=true;d.quote=undefined;d.stage=undefined;d.checkoutChoices=undefined;d.pendingQuestion='Confirma esta alteração?';await this.save(c,d);
  return {text:replacement?`Posso trocar ${old} por ${replacement}?`:`Posso retirar ${old} do pedido?`,source:'AI' as const};
 }
 private async applyCheckoutFacts(c:any,d:Draft,facts:CheckoutFacts,bot:Parameters<typeof botReply>[1],store:Restaurant,consent:any,memory:boolean,retentionDays:number,original:string,persist=true):Promise<string|undefined>{
  if(facts.fulfillment==='DELIVERY'&&!bot.deliveryEnabled)return 'A entrega não está disponível. Você prefere retirar na loja?';
  if(facts.fulfillment==='PICKUP'&&!bot.pickupEnabled)return 'A retirada não está disponível. Você prefere entrega?';
  if(facts.paymentMethod&&!await this.payments.exists({restaurantId:c.restaurantId,active:true,method:facts.paymentMethod}))return 'Essa forma de pagamento não está disponível. Qual outra você prefere?';
  // Historical address follows the existing memory permission/opt-out and confirmation flow.
  if(facts.fulfillment&&facts.fulfillment!==d.fulfillment){d.fulfillment=facts.fulfillment;d.address=undefined;d.addressPartial=undefined;d.locationAsked=undefined;d.memoryAddressAsked=undefined;d.memoryDerivedAddress=undefined;}
  if(facts.previousAddress){d.memoryAddressAsked=undefined;d.address=undefined;d.addressPartial=undefined;d.locationAsked=undefined;d.memoryDerivedAddress=undefined;}
  if(facts.paymentMethod){d.paymentMethod=facts.paymentMethod;d.needsChange=facts.paymentMethod==='CASH'?facts.needsChange:false;d.changeForCents=facts.paymentMethod==='CASH'?facts.changeForCents:undefined;if(d.stage==='location')d.locationAsked=true;}
  // A clear affirmative prefix can answer the pending historical address question, but consent is checked again.
  if(d.stage==='memoryAddress'&&!facts.fulfillment&&!/^(?:isso mesmo|isso msm|sim|isso ai)[,; ]/i.test(original))d.memoryAddressAsked=undefined;
  if(d.stage==='memoryAddress'&&d.fulfillment==='DELIVERY'&&/^(?:isso mesmo|isso msm|sim|isso ai)[,; ]/i.test(original)&&memory&&d.memoryOrderId){
   const row=await this.previousOrder(consent,retentionDays,true);const a=row?.address;
   if(row&&String(row._id)===d.memoryOrderId&&a&&a.city===store.city&&a.state===store.state){d.address=this.rememberedAddress(a,store);d.memoryDerivedAddress=!!d.address;d.memoryAddressAsked=true;}
  }
  d.memoryOrderId=undefined;d.stage=undefined;d.offerId=undefined;d.offerPrice=undefined;d.checkoutChoices=undefined;d.quote=undefined;
  if(persist)await this.save(c,d);return undefined;
 }
 async respond(c:any,message:any,store:Restaurant,botData:Parameters<typeof botReply>[1]){
  // Ephemeral diagnostics shared with the worker; no customer text or credentials.
  c.aiTurnDiagnostics={stage:'configuration'};
  const config=await this.config(c.restaurantId);
  if(!config.enabled)return null;
  const milestones=new Set<string>();const events=new Set<QualityCode>();const turn={...c,aiMessageKey:message.key,aiReceivedAt:message.createdAt,aiConfig:config,aiMilestones:milestones,aiQualityEvents:events,aiBotData:botData};
  let reply:Awaited<ReturnType<WhatsappAiService['respondCore']>>;
  try{await assertActiveAiTurn(turn);reply=await this.respondCore(turn,message,store,botData);await assertActiveAiTurn(turn);}catch(error){
   if(isAiTurnSuperseded(error))throw error;
   if(!unifiedEnabled())throw error;
   // Do not replay a turn: a draft or a real order may already have been written.
   const reason=error instanceof Error?error.name:'unknown';
   this.logger.warn(`IA RC9: falha operacional loja=${String(c.restaurantId)} etapa=${turn.aiRoute||'semantic'} tipo=${/^[a-zA-Z0-9_]{1,60}$/.test(reason)?reason:'unknown'}`);
   const live=await this.conversations.findOne({_id:c._id,restaurantId:c.restaurantId}).select('+aiDraft').lean();
   if(!live||live.human||live.optedOut)return null;
   reply={...recoveryQuestion(live.aiDraft as unknown as Draft|undefined),source:'FALLBACK'};
  }
  if(!reply)return reply;
  if(dialogueContextEnabled()&&!reply.human&&!reply.optedOut&&reply.source!=='FALLBACK')await this.rememberDialogue(turn);
  // AI indicates a successful semantic interpretation; authoritative text/prices may still be rendered locally.
  if(turn.aiFirstPlan&&reply.source!=='FALLBACK')reply={...reply,source:'AI',sendGreetingMenu:false};
  else if(this.aiFirstEnabled()&&message.aiInitialGreeting===false&&reply.sendGreetingMenu)reply={...reply,sendGreetingMenu:false};
  if(reply.source==='FALLBACK'){events.add('FALLBACK');if(unifiedEnabled())this.logger.warn(`IA RC9: contingencia loja=${String(c.restaurantId)} rota=${turn.aiRoute||'EARLY_VALIDATION'}`);}
  if(message.key&&events.size){try{await this.messages.updateOne({restaurantId:c.restaurantId,conversationId:c._id,key:message.key,direction:'IN'},{$addToSet:{aiQualityEvents:{$each:[...events]}}});}catch{this.logger.warn('IA: falha ao registrar qualidade');}}
  if(c.sessionStartedAt&&message.key){try{await this.messages.updateOne({restaurantId:c.restaurantId,conversationId:c._id,key:message.key,direction:'IN'},{$set:{aiSessionStartedAt:new Date(c.sessionStartedAt)},$addToSet:{aiMilestones:{$each:[...milestones]}}});}catch{this.logger.warn('IA: falha ao registrar etapa da sessão');}}
  return config.personalization?{...reply,text:toneReply(reply.text,config.p)}:reply;
 }
 private async acknowledgeOrder(c:any,d:Draft,key:string,messageKey:string,order:{orderNumber:string;totalCents?:number;trackingUrl?:string;status?:string}){
  await assertActiveAiTurn(c);
  const response=`Prontinho! 😊 Pedido #${order.orderNumber} enviado à loja. Total: ${aiMoney(order.totalCents??d.quote!.pricing.totalCents)}. ${order.status&&order.status!=='PENDING'?`Situação: ${statusLabel[order.status]||'Pedido registrado'}.`:'Aguarde o aceite da equipe.'}`+(order.trackingUrl?`\nAcompanhe seu pedido: ${publicMenuBase()}${order.trackingUrl}`:'');
  await this.conversations.updateOne({_id:c._id,restaurantId:c.restaurantId},{$addToSet:{activeOrderKeys:key}});
  await this.messages.updateOne({restaurantId:c.restaurantId,conversationId:c._id,key:`bot:${messageKey}`},{$setOnInsert:{restaurantId:c.restaurantId,conversationId:c._id,key:`bot:${messageKey}`,direction:'OUT',text:response,status:'pending',source:c.aiFirstPlan?'AI':'RULE',sourceAutomationRevision:c.automationRevision??0,...(c.aiReceivedAt?{sourceReceivedAt:c.aiReceivedAt}:{})}},{upsert:true});
  await this.save(c,null,key,d.quote?.code);
  if(c.aiMilestones instanceof Set)c.aiMilestones.add('CONFIRMED');
  return {text:response,source:'RULE' as const};
 }
 // Recovery-only entry point for an interrupted worker. Never replays the input,
 // calls checkout/create or OpenAI. Resume only from the durable draft.
 async recoverInterruptedOrder(c:any,messageKey:string){
  const live=await this.conversations.findOne({_id:c._id,restaurantId:c.restaurantId,human:{$ne:true},optedOut:{$ne:true},sessionClosedAt:{$exists:false}}).select('+aiDraft +aiStateRevision').lean();
  const d=live?.aiDraft as unknown as Draft|undefined;
  if(!live||!d)return null;
  if(d.pendingKey)return this.recoverPendingOrder({...c,...live},d,messageKey);
  if(Array.isArray(d.items)&&d.items.length&&['address','location','payment','change','name','fulfillment'].includes(d.stage||'')){
   return {...recoveryQuestion(d),source:'FALLBACK' as const};
  }
  return null;
 }
 private async recoverPendingOrder(c:any,d:Draft,messageKey:string){
  const key=d.pendingKey;
  const pending={text:'Seu pedido está em conferência. Seus itens estão mantidos. Não vou enviar outro pedido sem confirmar o anterior. Se precisar, peça um atendente.',source:'FALLBACK' as const};
  if(!this.checkoutKeyFor(c,key)||!key||!d.quote||!c.customerPhone)return pending;
  const attempt = {_id:c._id,restaurantId:c.restaurantId,'aiDraft.pendingKey':key,'aiDraft.quote.code':d.quote.code};
  const claimed = d.pendingPhase === 'CLAIMED';
  const started = d.pendingStartedAt ? new Date(d.pendingStartedAt).getTime() : d.updatedAt ?? d.quote.expires;
  const stale = Number.isFinite(started) && Date.now() - started >= pendingReviewDelayMs;
  try{
   const row=await this.orders.findOne({restaurantId:c.restaurantId,phone:c.customerPhone,checkoutSource:'AI',idempotencyKey:key}).select('restaurantId phone checkoutSource idempotencyKey orderNumber publicToken totalCents status').lean();
   if(!row){
    if(!claimed&&!stale)return pending;
    // CLAIMED has not reached checkout.create. Once submitted or inherited from a
    // previous version, retain its unique key even when the customer starts over.
    const reopened=await this.mutateState(c,{
     ...attempt,human:{$ne:true},optedOut:{$ne:true},sessionClosedAt:{$exists:false},
     'aiDraft.pendingPhase':d.pendingPhase??{$exists:false},
    },{
     $set:{'aiDraft.updatedAt':Date.now(),'aiDraft.reviewingCart':true,...(!claimed?{aiCheckoutRetryKey:key}:{})},
     $unset:{'aiDraft.pendingKey':1,'aiDraft.pendingPhase':1,'aiDraft.pendingStartedAt':1,'aiDraft.quote':1,'aiDraft.stage':1},
    });
    return reopened.modifiedCount?{text:'Seus itens estão mantidos. Envie “resumo” para revisar antes de confirmar ou “novo pedido” para começar novamente.',source:'RULE' as const,reopened:true}:pending;
   }
   if(String(row.restaurantId)!==String(c.restaurantId)||row.phone!==c.customerPhone||row.checkoutSource!=='AI'||row.idempotencyKey!==key||!row.orderNumber||!Number.isSafeInteger(row.totalCents))return pending;
   // Cancelled/rejected orders are still real orders: do not claim that they await acceptance.
   if(row.status==='CANCELLED'||row.status==='REJECTED'){
    await this.save(c,null,key,d.quote?.code);return {text:`O pedido #${row.orderNumber} foi registrado, mas está ${row.status==='CANCELLED'?'cancelado':'recusado'}. Posso ajudar com um novo pedido.`,source:'RULE' as const};
   }
   return await this.acknowledgeOrder(c,d,key,messageKey,{orderNumber:row.orderNumber,totalCents:row.totalCents,status:row.status,trackingUrl:row.publicToken?`/acompanhar/${encodeURIComponent(row.orderNumber)}?token=${encodeURIComponent(row.publicToken)}`:undefined});
  }catch(error){if(isAiTurnSuperseded(error))throw error;return pending;}
 }
 private checkoutKeyFor(c:any,key:unknown):key is string {
  const scope=String(c._id);
  return aiOid(scope)&&typeof key==='string'&&key.startsWith(`wa-ai:${scope}:`)&&/^[a-f0-9]{8}$/i.test(key.slice(-8))&&key.length===scope.length+15;
 }
 /** The current worker knows create was never called. Clear only its own claim;
  * never release a previous/expired owner's uncertain submission. */
 private async releaseUnsubmittedConfirmation(c:any,d:Draft,key:string){
  if(!guardedAiTurn(c)||d.pendingKey!==key)return;
  try{
   const released=await this.conversations.updateOne({_id:c._id,restaurantId:c.restaurantId,'aiDraft.pendingKey':key,'aiDraft.quote.code':d.quote?.code,'aiDraft.pendingPhase':{$in:['CLAIMED','SUBMITTING']},...aiTurnWriteFilter(c,true)},{$unset:{'aiDraft.pendingKey':1,'aiDraft.pendingPhase':1,'aiDraft.pendingStartedAt':1},...aiRevisionUpdate(c)});
   if(released.matchedCount||released.modifiedCount){acceptAiWrite(c,released);d.pendingKey=undefined;d.pendingPhase=undefined;d.pendingStartedAt=undefined;}
  }catch{this.logger.warn('IA: confirmação não iniciada permanece para conferência após falha de persistência');}
 }
 private async reopenRejectedConfirmation(c:any,d:Draft,store:Restaurant,key:string){
  const {pendingKey:_,pendingPhase:__,pendingStartedAt:___,quote:____,...rest}=d;const next:Draft={...rest,stage:undefined,reviewingCart:true};
  const updated=await this.mutateState(c,{_id:c._id,restaurantId:c.restaurantId,human:{$ne:true},optedOut:{$ne:true},'aiDraft.pendingKey':key,'aiDraft.quote.code':d.quote?.code},{$set:{aiDraft:{...next,updatedAt:Date.now()}}});
  if(!updated.modifiedCount)return {text:'Seu pedido está em conferência. Vamos verificar antes de enviar novamente.',source:'FALLBACK' as const};
  return {text:'O pedido precisa de uma nova revisão antes de enviar. Seus itens foram mantidos.\n'+await this.prepare(c,next,store),source:'RULE' as const};
 }
 private async respondCore(c:any,message:any,store:Restaurant,botData:Parameters<typeof botReply>[1]):Promise<{text:string;human?:boolean;optedOut?:boolean;source?:'AI'|'RULE'|'FALLBACK';sendGreetingMenu?:boolean;sendRequestedMenu?:boolean;relatedConfirmation?:string}|null>{
  if(typeof message.text !== 'string')return null;
  let text: string = message.text.trim();c.aiOriginalText=text;c.aiStore=store;c.aiVoice=message.mediaKind==='audio';
  let command = checkoutCommand(text);const current=await this.conversations.findOne({_id:c._id,restaurantId:c.restaurantId}).select('+aiDraft +memoryAllowedAt +memoryForgotAt +aiTurnMemory +aiCheckoutRetryKey +aiStateRevision').lean();c.aiTurnMemory=current?.aiTurnMemory;if(guardedAiTurn(c))c.aiStateRevision=current?.aiStateRevision??0;let d=(current?.aiDraft as unknown as Draft|undefined)||{items:[]};const pilot=this.orderPilot();
  if(c.aiTurnDiagnostics)c.aiTurnDiagnostics.stage=d.stage||'catalog';
  const config:ReturnType<typeof effectiveConfig>=c.aiConfig||await this.config(c.restaurantId);const pref=config.p;const memory=config.memory&&historyAllowed(store.establishmentType);const consent={...c,memoryAllowedAt:current?.memoryAllowedAt,memoryForgotAt:current?.memoryForgotAt};
  if(!d.pendingKey&&d.updatedAt&&Date.now()-d.updatedAt>=SESSION_IDLE_MS){await this.save(c,null);d={items:[]};}
  if(!message.aiSafetyReview&&wantsHuman(text)&&!choiceNumbers(text))return {...botReply(text,botData),source:'RULE'};
  if(!d.pendingKey&&!message.aiSafetyReview&&declinesHuman(text))
   return {text:'Tudo bem, seguimos por aqui. '+resumeQuestion(d),source:'RULE'};
  if(!d.pendingKey&&!message.aiSafetyReview&&(d.stage||d.items.length)&&casualThanks(text))
   return {text:conversationalReply('THANKS',d)!,source:'RULE'};
  if(pilot&&!message.aiSafetyReview&&!d.pendingKey&&d.stage==='confirm'&&d.quote&&d.items.length&&!d.operationProposal&&!d.cartEditProposal&&!d.agentProposal&&!d.pendingLine){
   const correction=correctionQuestion(text);
   if(correction)return this.askForCorrection(c,d,correction);
  }
  if(!d.pendingKey&&!message.aiSafetyReview&&casualWait(text))return {text:conversationalReply('WAIT',d)!,source:'RULE'};
  if(dialogueContextEnabled()&&pilot&&!message.aiSafetyReview){
   const normalized=contextualUtterance(text,d);
   c.aiDialogue=observeDialogue(readDialogue(c.aiTurnMemory,c.sessionStartedAt),normalized,d.stage);
   if(typeof d.updatedAt==='number'&&!d.pendingKey&&(d.stage||d.items.length||d.pendingLine||c.aiDialogue.budgetCents!==undefined)){c.aiDialogueRevision=d.updatedAt;c.aiDialogueSnapshot=turnSnapshot(d);}
   if(normalized!==text){text=normalized;command=checkoutCommand(text);message={...message,text};}
  }
  if(unifiedEnabled()&&pilot&&!d.pendingKey&&(d.operationProposal||d.cartEditProposal||d.agentProposal||['offer','memoryAddress','confirm','change'].includes(d.stage||'')||d.stage==='choice'&&d.pendingLine&&contextualNo(text))){
   const folded=checkoutCommand(text);
   if(/^(?:s|ss|simm+)$/.test(folded)&&contextualYes(text)){text='sim';command='sim';message={...message,text};}
   else if(folded==='nao'&&contextualNo(text)){text='não';command='nao';message={...message,text};}
  }
  const ambiguousChangeBudget=d.stage==='change'&&/^ate\s/.test(commerceLanguage(text));
  const salesQuery=commercialEnabled()&&pilot&&config.sales&&store.establishmentType==='RESTAURANT'&&!message.aiSafetyReview&&!ambiguousChangeBudget?commercialQuery(text):undefined;
  if(pilot&&!d.pendingKey&&skipCommercialOffer(text)&&!d.suggestionDone&&!salesQuery){d.suggestionDone=true;await this.save(c,d);}
  // An explicit opt-out of this optional step is a local checkout operation.
  // Do not allow a model interpretation to discard it, or to mistake it for a cart edit.
  if(pilot&&awaitingFixedLocation(d)&&!d.pendingLine&&!d.cartEditProposal&&!d.agentProposal&&!d.operationProposal&&!d.reviewingCart&&(!d.memoryDerivedAddress||memory&&canRememberHistory(consent))){
   if(skipLocation(text)&&!/[?？]/u.test(text)){
    d.locationAsked=true;d.checkoutChoices=undefined;d.quote=undefined;d.pendingRequest=undefined;d.pendingQuestion=undefined;d.pendingVariant=undefined;
    await this.save(c,d);return {text:await this.prepare(c,d,store),source:'RULE'};
   }
   if(/^(?:(?:eu )?(?:mandei|enviei|compartilhei) (?:a |minha )?)?localizacao em tempo real$/.test(command))return {text:fixedLocationRecovery(true),source:'RULE'};
  }
  const privacy=privacyCommand(text);
  if(privacy==='FORGET'){if(d.operationProposal&&!d.pendingKey){d.operationProposal=undefined;d.quote=undefined;await this.save(c,d);}c.aiTurnMemory=undefined;c.aiDialogue=undefined;c.aiTurnMemoryDisabled=true;await this.mutateState(c,{_id:c._id,restaurantId:c.restaurantId,human:{$ne:true},optedOut:{$ne:true}},{$set:{memoryForgotAt:new Date()},$unset:{memoryAllowedAt:1,aiTurnMemory:1}});if(!d.pendingKey&&(d.stage==='memoryAddress'||d.stage==='historyChoice'||d.memoryDerivedAddress)){d.stage=undefined;d.memoryOrderId=undefined;d.historyChoices=undefined;d.repeatActiveId=undefined;d.awaitingWebProof=undefined;d.memoryAddressAsked=true;d.memoryDerivedAddress=undefined;d.address=undefined;d.addressPartial=undefined;d.locationAsked=undefined;d.quote=undefined;await this.save(c,d);}return {text:'Tudo bem. Não vou reutilizar seus pedidos e preferências anteriores. Os registros comerciais necessários continuam separados. Como posso ajudar?',source:'RULE'};}
  if(privacy==='ALLOW'){if(!memory)return {text:'A memória de pedidos não está disponível nesta loja.',source:'RULE'};await this.mutateState(c,{_id:c._id,restaurantId:c.restaurantId,human:{$ne:true},optedOut:{$ne:true}},{$set:{memoryAllowedAt:new Date()}});return {text:'Combinado! Posso consultar seus pedidos concluídos nesta loja para facilitar o atendimento. Você pode pedir para esquecer essas preferências a qualquer momento. O que gostaria de pedir?',source:'RULE'};}
  // A pending commit is resolved from the authoritative order record, never from an LLM.
  if(operationalCoreEnabled()&&pilot&&d.pendingKey&&!wantsHuman(text)&&!['sair','parar','stop'].includes(command)){
   const recovered=await this.recoverPendingOrder(c,d,message.key);
   if('reopened' in recovered&&newOrderCommand(command)&&!/[?？]/u.test(text)){
    await this.save(c,null);
    return {text:`Vamos começar um novo pedido! 😊 O que gostaria de pedir?${menuHint(botData.menuUrl)}`,source:'RULE'};
   }
   return recovered;
  }
  if(pilot&&command==='resumo'&&d.items.length&&!d.pendingKey&&!d.pendingLine&&!d.operationProposal&&!d.cartEditProposal&&!d.agentProposal)
   return {text:await this.prepare(c,d,store),source:'RULE'};
  // Reissue the exact proposal if the worker could not bind the incoming answer to its prompt.
  if(operationalCoreEnabled()&&pilot&&message.aiSafetyReview&&!d.pendingKey){
   if(d.cartEditProposal){
    const proposal=d.cartEditProposal;const ids=proposal.edit.replacement?[proposal.edit.replacement.productId]:[];
    const live=await this.catalog(c.restaurantId,'',d.items,ids);
    if(proposal.base!==this.cartFingerprint(d)||applyCartEdit(d.items,live,proposal.edit)===null){d.cartEditProposal=undefined;await this.save(c,d);return {text:'O carrinho mudou. O que deseja corrigir?',source:'RULE'};}
    const old=this.summary([d.items[proposal.edit.index]],live),replacement=proposal.edit.replacement?this.summary([proposal.edit.replacement],live):'';
    proposal.promptKey=c.aiMessageKey?`bot:${c.aiMessageKey}`:undefined;await this.save(c,d);
    return {text:replacement?`Posso trocar ${old} por ${replacement}?`:`Posso retirar ${old} do pedido?`,source:'RULE'};
   }
   if(d.agentProposal&&d.pendingLine){
    const proposal=d.agentProposal;const line=d.pendingLine;const live=await this.catalog(c.restaurantId,'',d.items,[line.productId]);const group=live.find(p=>p.id===line.productId)?.groups.find(g=>g.id===line.groupId);
    if(!group||proposal.productId!==line.productId||proposal.groupId!==group.id||!proposal.addonIds.every(id=>group.addons.some(a=>a.id===id))){d.agentProposal=undefined;await this.save(c,d);return {text:'Essa opção mudou. Qual sabor ou adicional você prefere?',source:'RULE'};}
    proposal.promptKey=c.aiMessageKey?`bot:${c.aiMessageKey}`:undefined;d.pendingQuestion=`Você quis ${proposal.addonIds.map(id=>group.addons.find(a=>a.id===id)!.name).join(' e ')}?`;await this.save(c,d);return {text:d.pendingQuestion,source:'RULE'};
   }
  }
  if(dialogueContextEnabled()&&pilot&&!message.aiSafetyReview&&!d.pendingKey&&(d.items.length||d.pendingLine||d.operationProposal)&&cartPriceQuestion(text)){
   return {text:await this.contextualPrice(c,d),source:'RULE',relatedConfirmation:this.readOnlyConfirmation(d)};
  }
  if(dialogueContextEnabled()&&pilot&&!message.aiSafetyReview&&!d.pendingKey&&!d.operationProposal&&!d.cartEditProposal&&!d.agentProposal&&['address','name'].includes(d.stage||'')&&fieldAcknowledgement(text)){
   return {text:resumeQuestion(d),source:'RULE'};
  }
  if(salesQuery&&!d.pendingKey){
   // Persist a first-turn declared budget even if no cart exists yet; do not rewrite active proposals.
   if(salesQuery.explicitBudget&&!d.items.length&&!d.stage&&!d.pendingLine&&!d.operationProposal&&!d.cartEditProposal&&!d.agentProposal){d.suggestionDone=true;await this.save(c,d);}
   return {text:await this.commercialAdvice(c,d,salesQuery,pref),source:'RULE',relatedConfirmation:this.readOnlyConfirmation(d)};
  }
  if(dialogueContextEnabled()&&pilot&&!message.aiSafetyReview&&!d.pendingKey&&!d.pendingLine&&!d.operationProposal&&!d.cartEditProposal&&!d.agentProposal&&d.items.length&&!ambiguousChangeBudget&&explicitDialogueBudget(text)!==undefined){
   return {text:`Entendi, você quer gastar até ${aiMoney(explicitDialogueBudget(text)!)}. Vamos considerar esse limite. Se quiser, podemos conferir ou ajustar os itens antes de enviar.` ,source:'RULE'};
  }
  if(contextualCheckoutEnabled()&&/\/acompanhar\//i.test(text)&&/https?:\/\//i.test(text)){
   const proof=webOrderProof(text,publicMenuBase());
   if(!d.awaitingWebProof&&!/\b(?:repete|repetir|outro igual|mesmo pedido)\b/.test(command))return {text:'Se deseja repetir uma compra do cardápio digital, diga que quer repetir e envie o link de acompanhamento. Para consultar o andamento, abra o link.',source:'RULE'};
   if(!pilot||!memory||!pref.repeat||!canRememberHistory(consent)||d.items.length||d.pendingKey||d.pendingLine)return {text:'Não posso recuperar outro pedido neste momento. Podemos continuar o atendimento atual.',source:'RULE'};
   const row=proof?await this.verifiedWebRepeat(consent,proof,pref.retentionDays):null;
   if(!row)return {text:'Não consegui verificar esse pedido para repetição. Use o link privado de uma compra concluída nesta loja, feita com este número de WhatsApp.',source:'RULE'};
   return this.restoreHistory(c,row,store,botData.menuUrl,'Encontrei sua compra do cardápio digital. Confira os itens com os valores atuais:');
  }
  if(d.awaitingWebProof){d.awaitingWebProof=undefined;await this.save(c,d);}
  // The RC5 semantic pass sees only a safe projection of sensitive checkout inputs.
  // The original raw data and the purchase authorization remain local.
  // A first standalone greeting (or explicit resume) is the sole commercial greeting shortcut.
  // History is a first-class operation, never a catalog lookup or a model-driven cart mutation.
  const explicitHistory=pilot&&!d.pendingKey&&!['payment','memoryAddress'].includes(d.stage||'')&&!/[?？]/u.test(text)&&(!!historyReference(text,botData.timezone||'America/Belem')||repeatRequest(text));
  const historyTurn=explicitHistory||pilot&&!d.pendingKey&&(d.stage==='historyChoice'||d.stage==='memoryAddress'||d.stage==='payment'&&/^(?:mesmo pagamento|mesma forma de pagamento|igual da ultima vez|o mesmo da ultima vez|como da ultima vez|mesmo da ultima vez|o de sempre)$/.test(command));
  const cartOperation=pilot?globalCartCommand(text):undefined;
  const purchaseNotice=pilot&&operationalAgentEnabled()&&/^(?:eu )?ja (?:finalizei|fiz|conclui|enviei|pedi) (?:o |meu |o meu )?pedido (?:no|pelo|via) (?:cardapio digital|site|cardapio)(?:[.! ]*)$/.test(command);
  // A tool plan is only a proposed draft. A later explicit answer may apply it, never submit an order.
  if(pilot&&operationalAgentEnabled()&&!d.pendingKey&&d.operationProposal&&(!cartOperation||message.aiSafetyReview)&&!(unifiedEnabled()&&(wantsHuman(text)&&!choiceNumbers(text)||['sair','parar','stop'].includes(command)))){
   const proposal=d.operationProposal;
   const yes=unifiedEnabled()?contextualYes(text):affirmative(text);
   const no=unifiedEnabled()?contextualNo(text):decline(text);
   if(unifiedEnabled()&&(message.aiSafetyReview||casualGreeting(text)||casualThanks(text)||casualWait(text)||/[?？]/u.test(text)||conversationalQuestion(text)||finalizeRequest(text)&&!yes)){
    if(message.aiSafetyReview||finalizeRequest(text)&&!yes){
     if(proposal.expires<=Date.now()||proposal.base!==this.cartFingerprint(d)){d.operationProposal=undefined;await this.save(c,d);return {text:'A proposta expirou. Seus itens anteriores foram mantidos. O que deseja ajustar?',source:'RULE'};}
     const live=await this.catalog(c.restaurantId,'',proposal.items);
     if(!parseAiItems(proposal.items.map(i=>({...i,addons:i.addons||[]})),live)&&proposal.items.length){d.operationProposal=undefined;await this.save(c,d);return {text:'A disponibilidade mudou. Vamos revisar os itens.',source:'RULE'};}
     proposal.promptKey=c.aiMessageKey?`bot:${c.aiMessageKey}`:undefined;await this.save(c,d);
     return {text:proposal.items.length?'Confira a alteração proposta:\n'+this.summary(proposal.items,live)+'\nConfirma essa alteração?':'Confirma esvaziar o carrinho em montagem?',source:'RULE'};
    }
    if(casualGreeting(text)||casualThanks(text)||casualWait(text))return {text:'Podemos continuar. Confirma a alteração proposta ou quer ajustar algo?',source:'RULE'};
    const info=operationalQuestion(text);if(info){const answer=await this.informationalReply(info,c,d,botData,text,'RULE');if(answer)return answer;}
    return {text:'A alteração ainda não foi aplicada. Você quer confirmar ou ajustar a proposta?',source:'RULE'};
   }
   d.operationProposal=undefined;
   if(yes&&proposal.expires>Date.now()&&proposal.base===this.cartFingerprint(d)){
    const live=await this.catalog(c.restaurantId,'',proposal.items);
    const verified=proposal.items.length?parseAiItems(proposal.items.map(i=>({...i,addons:i.addons||[]})),live):[];
    if(verified){
     if(!verified.length){await this.save(c,null);return {text:'Pronto! Seu carrinho está vazio.',source:'RULE'};}
     if(checkoutAgentEnabled()&&proposal.checkoutFacts){const error=await this.applyCheckoutFacts(c,d,proposal.checkoutFacts,botData,store,consent,memory,pref.retentionDays,text,false);if(error){await this.save(c,d);return {text:error,source:'RULE'};}}
     return this.commitOperationalDraft(c,d,verified,store,'RULE');
    }
    await this.save(c,d);return {text:'Algum produto ou adicional mudou desde a proposta. Seu carrinho anterior foi mantido. O que você gostaria de ajustar?',source:'RULE'};
   }
   d.quote=undefined;await this.save(c,d);
   if(yes)return {text:'Essa proposta expirou ou mudou. Vamos conferir seu carrinho novamente.',source:'RULE'};
   if(no)return {text:'Tudo bem, mantive seu carrinho anterior. O que gostaria de ajustar?',source:'RULE'};
  }
  if(unifiedEnabled()&&pilot&&!d.pendingKey&&!d.pendingLine&&!d.operationProposal&&!d.cartEditProposal&&!d.agentProposal&&d.items.length&&d.fulfillment==='DELIVERY'&&newAddressRequest(text)){
   d.address=undefined;d.addressPartial=undefined;d.locationAsked=undefined;d.memoryAddressAsked=true;d.memoryOrderId=undefined;d.memoryDerivedAddress=undefined;d.quote=undefined;d.reviewingCart=undefined;
   return {text:await this.ask(c,d,'address','Claro! '+addressQuestions.street),source:'RULE'};
  }
  if(adaptiveEnabled()&&pilot&&!message.aiSafetyReview&&!historyTurn&&!cartOperation&&!purchaseNotice&&!d.pendingKey&&!d.pendingLine&&!d.cartEditProposal&&!d.agentProposal&&!d.operationProposal&&!d.reviewingCart&&!d.repeatActiveId&&d.items.length&&!['historyChoice','memoryAddress','offer'].includes(d.stage||'')){
   if(d.paymentMethod==='CASH'&&d.stage==='change'&&contextualYes(text)){
    d.needsChange=true;d.changeForCents=undefined;
    return {text:await this.ask(c,d,'change','Para quanto precisa de troco?'),source:'RULE'};
   }
   const cash=d.paymentMethod==='CASH'?cashAnswer(text,d.stage):undefined;
   if(cash){d.needsChange=cash.needsChange;d.changeForCents=cash.changeForCents;d.quote=undefined;await this.save(c,d);return {text:await this.prepare(c,d,store),source:'RULE'};}
   if(d.fulfillment==='DELIVERY'&&(!d.memoryDerivedAddress||memory&&canRememberHistory(consent))){
    const newAddress=/^(?:meu )?endere[cç]o\b/i.test(text);
    const prior=newAddress?{}:d.addressPartial||d.address||{};
    const correction=addressCorrection(text);
    const neighborhoods=correction||orderWithCheckout(text)?.facts.paymentMethod?await this.knownNeighborhoods(c):[];
    const combined=compoundAddress(correction||text,prior,d.stage,store.city||'',store.state||'',neighborhoods)||(correction?{collected:collectAddress(correction,prior,store.city||'',store.state||'',neighborhoods),facts:{}}:undefined);
    if(combined){
     if(combined.collected.error)return {text:combined.collected.error,source:'RULE'};
     const next=structuredClone(d);const error=await this.applyCheckoutFacts(c,next,combined.facts,botData,store,consent,memory,pref.retentionDays,text,false);if(error)return {text:error,source:'RULE'};
     const collected=combined.collected;next.address=collected.address;next.addressPartial=collected.partial;next.locationAsked=!!collected.address?.mapUrl;next.memoryDerivedAddress=newAddress?undefined:d.memoryDerivedAddress;next.memoryAddressAsked=true;
     await this.save(c,next);return {text:await this.prepare(c,next,store),source:'RULE'};
    }
   }
  }
  const addonPage=requestedAddonPage(text);
  if(pilot&&!d.pendingKey&&!message.aiSafetyReview&&d.stage==='choice'&&d.pendingLine?.groupId&&(addonPage!==undefined||addonListRequest(text))){
   const line=d.pendingLine;
   const product=(await this.catalog(c.restaurantId,'',d.items,[line.productId])).find(p=>p.id===line.productId);
   const group=product?.groups.find(g=>g.id===line.groupId);
   if(product&&group&&(!flavorQuestion(text)||/sabor/i.test(group.name))){
    const lastPage=Math.max(0,Math.ceil(group.addons.length/addonPageSize)-1);
    const page=typeof addonPage==='number'?addonPage:addonPage==='previous'?(line.addonPage??0)-1:(line.addonPage??-1)+1;
    line.addonPage=Math.min(lastPage,Math.max(0,page));
    d.shownChoices=numberedOptions([product],compactGroup(group,true,line.addonPage));
    const answer=`${group.name}:\n${compactAddonText(group,true,line.addonPage)}\nPode dizer o nome ou número${group.max>1?' dos que prefere':''}.`;
    d.pendingQuestion=answer.slice(0,500);await this.save(c,d);return {text:answer,source:'RULE'};
   }
  }
  let exactPendingAddon=false;
  if(adaptiveEnabled()&&pilot&&!message.aiSafetyReview&&!d.pendingKey&&!d.agentProposal&&!d.operationProposal&&!d.cartEditProposal&&!d.reviewingCart&&d.stage==='choice'&&d.pendingLine?.groupId&&!/[?？]/u.test(text)&&!historyTurn&&!cartOperation&&!wantsHuman(text)&&!conversationalQuestion(text)&&!operationalQuestion(text)){
   const line=d.pendingLine;const products=await this.catalog(c.restaurantId,'',d.items,[line.productId]);const product=products.find(p=>p.id===line.productId);const group=product?.groups.find(g=>g.id===line.groupId);
   const named=group?exactAddonChoices(text,group):null;
   exactPendingAddon=!!named;
   // A valid single flavor is complete for a pizza whose real catalog requires only one.
   // Resolve exact replies before the model; never invent a second flavor or bypass a real minimum.
   if(product&&group&&isPizza(product)&&/\bsabores?\b/i.test(group.name)&&group.min===1&&group.max>1){
    const nums=d.shownChoices?.length&&choiceNumbers(text)?resolveChoices(text,d.shownChoices):null;
    const ids=named?.map(a=>a.id)||(nums?.length&&nums.every(n=>n.productId===product.id&&n.groupId===group.id&&n.addonId)?nums.map(n=>n.addonId!):null);
    const prior=line.addons.filter(a=>a.groupId===group.id).map(a=>a.addonId);
    const whole=/^(?:(?:so|somente|apenas) (?:esse|essa|ele|ela|o mesmo)|inteira desse sabor|pizza inteira)$/.test(command);
    const explicitWhole=/\b(?:so|somente|apenas|inteir[ao])\b|100\s*%/.test(command);
    const half=/^(?:(?:quero|queria|prefiro|pode ser|vai ser|manda) )?(?:uma )?(?:metade|meia|1\/2)\s/.test(command);
    const chosen=whole&&line.awaitingOtherHalf?prior:ids;
    if(chosen?.length&&new Set(chosen).size===chosen.length&&chosen.every(id=>group.addons.some(a=>a.id===id))){
     const combined=line.awaitingOtherHalf&&!whole&&!explicitWhole&&chosen.length===1?[...new Set([...prior,...chosen])]:chosen;
     if(combined.length<=group.max){
      const waiting=!whole&&!explicitWhole&&combined.length===1&&(half||!!line.awaitingOtherHalf);
      line.addons=[...line.addons.filter(a=>a.groupId!==group.id),...combined.map(id=>({groupId:group.id,addonId:id}))];
      line.awaitingOtherHalf=waiting||undefined;
      line.doneGroups=[...line.doneGroups.filter(id=>id!==group.id),...(!waiting?[group.id]:[])];
      return this.advanceLine(c,d,product,store,botData.menuUrl);
     }
    }
   }
   if(product&&group&&group.min>1){
    const numbered=d.shownChoices?.length&&choiceNumbers(text)?resolveChoices(text,d.shownChoices):null;
    const ids=named?.map(a=>a.id)||(numbered?.length&&numbered.every(n=>n.productId===product.id&&n.groupId===group.id&&n.addonId)?numbered.map(n=>n.addonId!):null);
    const partial=ids&&progressiveGroup(group,line.addons,ids);
    if(partial&&(!partial.complete||line.addons.some(a=>a.groupId===group.id))){
     line.addons=[...line.addons.filter(a=>a.groupId!==group.id),...partial.ids.map(id=>({groupId:group.id,addonId:id}))];line.doneGroups=[...line.doneGroups.filter(id=>id!==group.id),...(partial.complete?[group.id]:[])];return this.advanceLine(c,d,product,store,botData.menuUrl);
    }
   }
  }
  let preloadedFlavorCatalog:AiProduct[]|undefined;
  // RC8.3: deterministic flavor-first requests, including a flavor + size in a batched turn.
  // Keep exact choices in the draft; never let the model replace them or commit an order.
  if(pilot&&this.aiFirstEnabled()&&!message.aiSafetyReview&&!historyTurn&&!cartOperation&&!purchaseNotice&&!d.pendingKey&&!d.pendingLine&&!d.pendingOfferId&&!d.cartEditProposal&&!d.agentProposal&&!d.operationProposal&&!d.reviewingCart&&!d.items.length&&!d.quote&&!d.repeatActiveId){
   const fragments=text.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
   const previous=d.stage==='choice'&&d.choicePurpose==='purchase'&&d.pendingRequest&&d.candidateIds?.length&&pizzaVariantReply(text)?d.pendingRequest:undefined;
   const fresh=!d.stage&&!conversationalQuestion(text)&&!operationalQuestion(text)&&!isFixedBotCommand(text)&&!wantsHuman(text)&&!isGreeting(text)&&!isCartEdit(text)&&fragments.length>0&&fragments.length<=2&&fragments[0].length<=100&&!/[?？]/u.test(text)&&!explicitAddressFragment(text)&&!choiceNumbers(text)&&!checkoutFacts(text);
   const variant=previous?pizzaVariantReply(text):fragments.length===2?pizzaVariantReply(fragments[1]):undefined;
   if(previous||fresh&&(fragments.length===1||variant)){
    const flavor=previous||fragments[0];
    const live=await this.catalog(c.restaurantId,flavor,[],previous?d.candidateIds:[]);
    if(fresh&&flavor===text&&!d.candidateIds?.length)preloadedFlavorCatalog=live;
    // A standalone product with the same name takes precedence over a pizza add-on.
    const exactProduct=live.some(p=>commerceLanguage(p.name)===commerceLanguage(flavor));
    const hits=(!previous&&exactProduct?[]:live.filter(p=>isPizza(p)&&!!productVariant(p)&&(!previous||d.candidateIds!.includes(p.id)))).flatMap(p=>p.groups.map(g=>({p,g,chosen:standalonePizzaFlavor(flavor,g)})).filter(x=>x.chosen));
    const unique=hits.filter(x=>hits.filter(y=>y.p.id===x.p.id).length===1);
    if(unique.length&&unique.length===hits.length&&(previous||!(await this.namedProducts(c.restaurantId,catalogMentions(flavor))).length)){
     const filtered=unique.filter(({p})=>(!variant?.size||productVariant(p)===variant.size)&&(!variant?.type||productPizzaType(p)===variant.type)&&(variant?.slices===undefined||productSlices(p)===variant.slices));
     const options=filtered.length?filtered:unique;
     d.stage='choice';d.choicePurpose='purchase';d.pendingRequest=options[0].chosen![0].name;d.pendingVariant=filtered.length?variant?.size:undefined;d.candidateIds=displayedProducts(options.map(x=>x.p)).map(p=>p.id);d.shownChoices=numberedOptions(options.map(x=>x.p));d.selectedChoiceId=undefined;
     if(filtered.length===1){const {p,g,chosen}=filtered[0];d.pendingLine={productId:p.id,quantity:1,addons:chosen!.map(a=>({groupId:g.id,addonId:a.id})),doneGroups:chosen!.length>=g.min?[g.id]:[]};return this.advanceLine(c,d,p,store,botData.menuUrl);}
     const answer=(filtered.length?'':'Esse tamanho não está disponível para esse sabor. ')+pizzaChoiceText(options.map(x=>x.p),options[0].chosen!.map(a=>a.name));d.pendingQuestion=answer.slice(0,500);await this.save(c,d);return {text:answer,source:'RULE'};
    }
   }
  }
  // A complete literal pizza request with explicit trailing size is a catalog operation, not a model proposal.
  if(unifiedEnabled()&&pilot&&!message.aiSafetyReview&&!d.pendingKey&&!d.pendingLine&&!d.operationProposal&&!d.cartEditProposal&&!d.agentProposal&&!d.reviewingCart&&!d.pendingOfferId&&!d.offerId&&!d.stage&&!isCartEdit(text)&&!/[?？]/u.test(text)){
   const exact=/^((?:(?:eu )?(?:quero|queria|vou querer|gostaria de|me ve|manda|prefiro) )?(?:(?:uma|um|[1-9]|1[0-9]|20) )?pizza (?:de |sabor )?.+?) (?:tamanho|tam) (pp|p|m|g|gg|xg|xgg|eg|pequena|media|grande|gigante|broto|familia)$/.exec(commerceLanguage(text).replace(/[.!]+$/g,''));
   if(exact){const size=variantKey(exact[2]);const live=await this.catalog(c.restaurantId,text,d.items);const hits=matchingPizzaRequest(exact[1],live).filter(x=>productVariant(x.p)===size);
    if(hits.length===1){const {p,g,chosen}=hits[0];d.choicePurpose='purchase';d.pendingLine={productId:p.id,quantity:quantityHint(exact[1]),addons:chosen!.map(a=>({groupId:g.id,addonId:a.id})),doneGroups:[g.id]};d.quote=undefined;return this.advanceLine(c,d,p,store,botData.menuUrl);}
   }
  }
  // A customer who stated a budget and then explicitly names a catalog item can buy it via
  // the existing exact-name path. Do not send this unambiguous selection to a model first.
  if(commercialEnabled()&&pilot&&config.sales&&c.aiDialogue?.budgetCents!==undefined&&!message.aiSafetyReview&&!d.pendingKey&&!d.stage&&!d.items.length&&!d.pendingLine&&!d.operationProposal&&!d.cartEditProposal&&!d.agentProposal&&!d.reviewingCart&&!d.quote&&!historyTurn&&!cartOperation&&!purchaseNotice&&!orderWithCheckout(text)&&!isCartEdit(text)){
   const mentions=catalogMentions(text);
   if(mentions.some(m=>m.purpose==='purchase')){const grounded=await this.groundedProductReply(c,d,store,botData,text,mentions,pilot);if(grounded)return grounded;}
  }
  const localReason=exactPendingAddon?'ADDON_NAME':unifiedEnabled()&&pilot?localTurnReason(text,d):undefined;
  c.aiRoute=localReason||'SEMANTIC';
  const initialGreeting=isGreeting(text)&&!d.stage&&!d.items.length&&message.aiInitialGreeting!==false;
  const explicitControl=wantsHuman(text)&&!choiceNumbers(text)||['sair','parar','stop','menu','inicio'].includes(command);
  const pendingPizzaReply=pilot&&d.stage==='choice'&&!d.pendingLine&&!d.pendingOfferId&&!!d.candidateIds?.length&&!!pizzaVariantReply(text)&&(/\bpizza\b/i.test(d.pendingRequest||'')||!!d.shownChoices?.length&&d.shownChoices.every(x=>/\bpizza\b/i.test(x.label)));
  const localCheckout=historyTurn||purchaseNotice||!!cartOperation||pendingPizzaReply||message.aiSafetyReview===true||!!d.pendingKey||!!choiceNumbers(text)||!!incomingMap(text)||explicitAddressFragment(text)||/^(?:nome\b|meu nome\b|endere[cç]o\b)/i.test(text)||!!checkoutFacts(text)&&!!d.items.length||
   !!d.items.length&&(['name','address','location','payment','change'].includes(d.stage||'')&&!operationalQuestion(text)&&!conversationalQuestion(text)||['entrega','retirada','sem troco'].includes(command)||/^(?:pagamento |troco )/.test(command)||d.stage==='confirm'&&(orderAuthorization(text)||/^confirmar\s+[a-f0-9]{8}$/.test(command))||!!d.cartEditProposal&&affirmative(text)||!!d.agentProposal&&affirmative(text));
  const contextualTurn=contextualCheckoutEnabled()&&!message.aiSafetyReview&&!d.pendingKey;
  if(this.aiFirstEnabled()&&!initialGreeting&&!explicitControl&&(!localCheckout||contextualTurn)&&!localReason){
   if(!this.ready()&&!localCheckout&&unifiedEnabled()&&(d.stage||d.items.length||d.pendingLine))return {...recoveryQuestion(d),source:'FALLBACK'};
   if(!this.ready()&&!localCheckout)return {text:'Vou encaminhar seu atendimento à equipe da loja para continuar por aqui.',human:true,source:'FALLBACK'};
   // Resolve the actual store catalog before interpretation, retaining cart and pending choice IDs.
   // The explicit checkout suffix is processed locally, not sent as payment data to the model.
   const originalPart=orderWithCheckout(text)?.order||text;
   const orderPart=contextualTurn?checkoutModelInput(originalPart,d.stage):originalPart;
   const query=d.stage==='choice'&&d.pendingRequest?`${d.pendingRequest} ${orderPart}`:orderPart;
   const exact=await this.namedProducts(c.restaurantId,catalogMentions(orderPart));
   const live=preloadedFlavorCatalog&&query===text?preloadedFlavorCatalog:await this.catalog(c.restaurantId,query,d.items,[...(d.candidateIds||[]),...(d.pendingLine?[d.pendingLine.productId]:[])]);
   const products=[...new Map([...live,...exact.map(x=>x.product)].map(p=>[p.id,p])).values()];
   let semanticSample=false;
   if(!products.length&&!d.stage&&!d.items.length){products.push(...await this.catalog(c.restaurantId,'quais produtos tem?',[],[]));semanticSample=!!products.length;}
   const plan=this.ready()?await this.infer(c,{...message,text:orderPart},products,d.items,d,undefined,semanticSample):null;
   if(!plan&&!localCheckout&&!d.invalidCart&&!fulfillmentTypo(text,d.stage)&&unifiedEnabled()&&(d.stage||d.items.length||d.pendingLine))return {...recoveryQuestion(d),source:'FALLBACK'};
   if(!plan&&!localCheckout&&!d.invalidCart&&!fulfillmentTypo(text,d.stage))return {text:'Vou encaminhar seu atendimento à equipe da loja para continuar por aqui.',human:true,source:'FALLBACK'};
   if(plan)c.aiFirstPlan={key:message.key,plan};
   if(plan?.intent==='HUMAN'&&!historyTurn&&!purchaseNotice&&!cartOperation&&!message.aiSafetyReview){
    const uncertainOnly=/^(?:nao (?:entendi|entendo)(?: (?:a |essa |esta |sua )?(?:escolha|pergunta|opcao))?|nao sei(?: (?:qual escolher|o que pedir|como responder))?|(?:to|estou) (?:confuso|confusa|perdido|perdida))[.!? ]*$/.test(commerceLanguage(text));
    if(uncertainOnly)return {text:`Posso ajudar com a escolha. ${resumeQuestion(d)}`,source:'AI'};
    const mentions=catalogMentions(orderPart);
    const chosenOption=products.some(p=>p.id===d.pendingLine?.productId&&p.groups.some(g=>!!exactAddonChoices(text,g)));
    const groundedSelection=exact.length>0||chosenOption||!!shortVariantReply(text)||!!pizzaVariantReply(text)||mentions.some(m=>m.purpose==='purchase')&&products.some(p=>catalogRelevance(p,text)>=6);
    const localEvidence=groundedSelection||!!checkoutFacts(text)||!!choiceNumbers(text)||orderAuthorization(text)||!!incomingMap(text)||explicitAddressFragment(text)||isCartEdit(text)||!!orderWithCheckout(text)||!!explicitOrderClauses(text)||casualGreeting(text)||casualThanks(text)||casualWait(text);
    // A model handoff is non-commercial: retain the draft and let the worker switch
    // modes. The existence of a cart or a checkout stage must not require a keyword.
    if(!localEvidence)return {...botReply('atendente',botData),source:'AI'};
   }
   if(!historyTurn&&contextualTurn&&pilot&&d.items.length&&!d.pendingLine&&!d.cartEditProposal&&!d.agentProposal){
    const known=['entrega','retirada','sem troco'].includes(command)||/^(?:pagamento |troco )/.test(command)||!!choiceNumbers(text)||!!checkoutFacts(text);
    const resolved=fulfillmentTypo(text,d.stage)||(!known&&orderPart===originalPart&&plan&&!isCartEdit(text)&&!catalogMentions(text).some(m=>m.purpose==='purchase')?checkoutIntentCommand(plan.intent,d.stage,text):undefined);
    if(resolved){text=resolved;command=checkoutCommand(resolved);message={...message,text};}
   }
   if(plan&&!historyTurn&&!purchaseNotice&&!cartOperation&&!['SHOW_CART','CLEAR_CART','APPLY_DRAFT','APPLY_CHECKOUT','ACK_NOTICE'].includes(plan.intent)){
   // Give the model priority for social and informational messages. Explicit purchase/edit evidence
   // still protects the cart from a misclassification; the original validators remain authoritative.
   const request=catalogMentions(orderPart);
   const commercial=request.some(m=>m.purpose==='purchase')||isCartEdit(text)||!!orderWithCheckout(text)||!!explicitOrderClauses(text)||!!d.pendingLine;
   const safeInfo=['GREETING','THANKS','WAIT','HOURS','DELIVERY','PAYMENT_INFO','TRACK'].includes(plan.intent);
   const infoIntent=operationalQuestion(text);
   const clearInfo=infoIntent===plan.intent||casualGreeting(text)&&plan.intent==='GREETING'||casualThanks(text)&&plan.intent==='THANKS'||casualWait(text)&&plan.intent==='WAIT';
   if(!plan.toolReply&&!d.repeatActiveId&&safeInfo&&(!commercial&&!request.length&&!d.stage&&!d.items.length&&!infoIntent||clearInfo)){
    if(plan.intent==='GREETING'&&!d.stage&&!d.items.length)return {text:safeAgentSocial('GREETING',plan.social)||conversationalReply('GREETING',d)!,source:'AI',sendGreetingMenu:false};
    const answer=await this.informationalReply(plan.intent,c,d,botData,text,'AI',plan.question,plan.social);
    if(answer)return {...answer,sendGreetingMenu:false};
   }
   if(plan.intent==='HUMAN'&&!commercial&&!localCheckout){if(unifiedEnabled()&&(d.items.length||d.pendingLine||d.stage)&&!wantsHuman(text))return {...recoveryQuestion(d),source:'FALLBACK'};return {...botReply('atendente',botData),source:'AI'};}
   if(plan.intent==='MENU'&&!commercial&&!d.items.length&&!d.stage)return {...botReply('1',botData),source:'AI',sendGreetingMenu:false,sendRequestedMenu:!choiceNumbers(text)&&!['pedido','pedir','fazer pedido','quero fazer um pedido'].includes(command)};
   }
  }
  if(explicitHistory&&d.items.length)return {text:'Você já tem itens no carrinho. Quer continuar esse pedido ou limpar o carrinho para repetir outro?',source:'RULE'};
  if(explicitHistory&&d.pendingLine)return {text:'Você tem um produto em montagem. Quer terminar ou limpar o carrinho antes de repetir outro pedido?',source:'RULE'};
  // Read-only and draft-level operations outrank the legacy stage machine. No model tool can create a real order.
  const operationalPlan=c.aiFirstPlan?.plan as AgentPlan|undefined;
  if(checkoutAgentEnabled()&&operationalPlan?.toolReply&&!historyTurn&&!cartOperation&&!purchaseNotice&&!d.pendingKey&&!message.aiSafetyReview&&!orderAuthorization(text)&&!catalogMentions(text).some(m=>m.purpose==='purchase')&&!isCartEdit(text))return {text:operationalPlan.toolReply.text,source:'AI'};
  if(checkoutAgentEnabled()&&operationalPlan?.intent==='MENU'&&operationalPlan.requestedTools?.includes('enviar_cardapio')&&!d.pendingKey&&!message.aiSafetyReview&&!orderAuthorization(text)&&!catalogMentions(text).some(m=>m.purpose==='purchase')&&!isCartEdit(text))return {text:'Claro! Confira nosso cardápio:'+menuHint(botData.menuUrl),source:'AI',sendRequestedMenu:true};
  if(purchaseNotice&&!d.pendingKey)return {text:'Entendi! Obrigado por avisar que já fez o pedido pelo cardápio digital. Não vou criar outro pedido por aqui. Se precisar de ajuda, é só falar.',source:'RULE'};
  if(pilot&&operationalAgentEnabled()&&!historyTurn&&!d.pendingKey&&!cartOperation&&operationalPlan){
   if(operationalPlan.intent==='ACK_NOTICE'&&/\b(?:avisei|avisar|aviso|ja (?:pedi|finalizei|fiz|comprei|conclui|enviei))\b/.test(command))return {text:'Entendi! Obrigado por avisar. Se precisar acompanhar ou ajustar o pedido já enviado, estou por aqui.',source:'AI'};
   if(checkoutAgentEnabled()&&operationalPlan.intent==='APPLY_CHECKOUT'&&operationalPlan.checkoutProposal&&!message.aiSafetyReview&&d.items.length&&!d.pendingLine&&!d.cartEditProposal&&!d.agentProposal&&!d.reviewingCart&&!d.operationProposal&&!d.repeatActiveId&&d.stage!=='historyChoice'){
    const proposal=operationalPlan.checkoutProposal;const next=structuredClone(d);
    if(orderWithCheckout(c.aiOriginalText)&&catalogMentions(orderWithCheckout(c.aiOriginalText)!.order).some(m=>m.purpose==='purchase'))return {text:'Vamos conferir também os produtos que você pediu. O que deseja acrescentar ao carrinho?',source:'AI'};
    const facts=authorizedCheckoutFacts(c.aiOriginalText,d.stage,d.checkoutChoices);
    if(proposal.facts){
     if(!facts||Object.entries(proposal.facts).some(([k,v])=>facts[k as keyof CheckoutFacts]!==v))return {text:'Não consegui confirmar essa escolha. O que deseja alterar?',source:'AI'};
     const error=await this.applyCheckoutFacts(c,next,facts,botData,store,consent,memory,pref.retentionDays,c.aiOriginalText,false);if(error)return {text:error,source:'AI'};
    }
    if(proposal.useAddress||proposal.facts&&explicitAddressFragment(c.aiOriginalText)&&next.fulfillment==='DELIVERY'){
     if(next.fulfillment!=='DELIVERY'||!explicitAddressFragment(c.aiOriginalText)||/[?？]/u.test(c.aiOriginalText))return {text:'Informe o endereço da entrega, por favor.',source:'AI'};
     const addressInput=localAddressInput(c.aiOriginalText);const collected=collectAddress(addressInput,/^(?:meu )?endere[cç]o\b/i.test(addressInput)?{}:next.addressPartial||next.address||{},store.city||'',store.state||'',await this.knownNeighborhoods(c));
     if(collected.error)return {text:collected.error,source:'AI'};
     if(!collected.address){next.address=undefined;next.addressPartial=collected.partial;next.memoryDerivedAddress=undefined;next.memoryAddressAsked=true;next.locationAsked=undefined;next.quote=undefined;return {text:await this.ask(c,next,'address',addressQuestions[nextAddressField(collected.partial)||'street']),source:'AI'};}
     next.address=collected.address;next.addressPartial=collected.partial;next.locationAsked=!!collected.address.mapUrl;next.memoryDerivedAddress=undefined;next.memoryAddressAsked=true;
    }
    next.quote=undefined;next.checkoutChoices=undefined;next.stage=undefined;
    await this.save(c,next);return {text:await this.prepare(c,next,store),source:'AI'};
   }
   if(operationalPlan.intent==='APPLY_DRAFT'&&Array.isArray(operationalPlan.stagedItems)&&!message.aiSafetyReview&&!operationalQuestion(text)&&!conversationalQuestion(text)&&!isProductQuestion(text)&&!casualGreeting(text)&&!casualThanks(text)&&!explicitWait(text)&&!affirmative(text)&&(!/[?？]/u.test(text)||this.explicitCartQuestion(text))&&!incomingMap(text)&&!explicitAddressFragment(text)&&!['name','address','location','change'].includes(d.stage||'')){
    if(operationalPlan.checkoutProposal?.useAddress)return {text:'Vamos conferir os itens e o endereço separadamente para não perder nenhuma informação.',source:'AI'};
    const proposed=operationalPlan.stagedItems as CheckoutItem[];
    const live=await this.catalog(c.restaurantId,'',proposed);
    const verified=proposed.length?parseAiItems(proposed.map(i=>({...i,addons:i.addons||[]})),live):[];
    if(verified&&JSON.stringify(verified)!==JSON.stringify(d.items)){
     // Exact whole-name purchase with one new plain item, or explicit clear-and-replace,
     // does not need a second cart confirmation. All other model proposals are reviewed.
     const replace=/^(?:tira|tire|retira|retire|remove|remova|limpa|limpe) (?:tudo|(?:o |meu )?carrinho)[,; ]+(?:e )?((?:quero|manda|bota|coloca|adiciona) .+)$/.exec(commerceLanguage(text));
     const compound=checkoutAgentEnabled()?orderWithCheckout(text):null;
     const request=replace?replace[1]:compound?.order||text;
     const exact=await this.namedProducts(c.restaurantId,catalogMentions(request).filter(m=>m.purpose==='purchase'));
     const base=replace?[]:d.items;const same=(a:CheckoutItem,b:CheckoutItem)=>JSON.stringify([a.productId,a.quantity,a.addons||[],a.observation||''])===JSON.stringify([b.productId,b.quantity,b.addons||[],b.observation||'']);
     if(!d.pendingLine&&verified.length===base.length+1&&base.every((row,i)=>same(row,verified[i]))&&exact.length===1){
      const last=verified.at(-1)!;const match=exact[0];
      if(last.productId===match.product.id&&last.quantity===match.mention.quantity&&!last.addons?.length&&!last.observation&&!match.product.groups.some(g=>g.min>0)){
       if(compound){const error=await this.applyCheckoutFacts(c,d,compound.facts,botData,store,consent,memory,pref.retentionDays,text,false);if(error)return {text:error,source:'AI'};}
       return this.commitOperationalDraft(c,d,verified,store,'AI');
      }
     }
     d.operationProposal={items:verified,base:this.cartFingerprint(d),expires:Date.now()+5*60000,...(unifiedEnabled()&&c.aiMessageKey?{promptKey:`bot:${c.aiMessageKey}`}:{}) ,...(compound?{checkoutFacts:compound.facts}:{})};d.quote=undefined;d.cartEditProposal=undefined;d.agentProposal=undefined;await this.save(c,d);
     return {text:verified.length?'Posso deixar seu carrinho assim?\n'+this.summary(verified,live)+'\nConfirma essa alteração?':'Posso esvaziar o carrinho em montagem? Isso não cancela pedidos já enviados.',source:'AI'};
    }
    return {text:'Não consegui aplicar essa alteração com os produtos disponíveis. Seu carrinho foi mantido. Qual item deseja ajustar?',source:'AI'};
   }
  }
  // Global cart actions take priority over a pending flavor, payment or stale cart.
  const semanticCart=historyTurn?undefined:c.aiFirstPlan?.plan?.intent;
  if(pilot&&(cartOperation||semanticCart==='SHOW_CART'||semanticCart==='CLEAR_CART')){
   if(d.pendingKey)return {text:'Seu pedido está sendo confirmado. Vamos conferir o resultado antes de alterar o carrinho.',source:'RULE'};
   if(cartOperation==='SHOW_CART'||!cartOperation&&semanticCart==='SHOW_CART'){
    const products=await this.catalog(c.restaurantId,'',d.items,d.pendingLine?[d.pendingLine.productId]:[]);
    const rows=d.items.map(i=>this.summary([i],products)+(this.invalidCartRows({items:[i]},products).length?' (indisponível ou alterado)':''));
    const pending=d.pendingLine?this.summary([{productId:d.pendingLine.productId,quantity:d.pendingLine.quantity,addons:d.pendingLine.addons,observation:d.pendingLine.observation}],products):undefined;
    return {text:(rows.length?'Seu carrinho atual:\n'+rows.join('\n'):'Seu carrinho está vazio.')+(pending?'\nEm montagem (ainda não adicionado): '+pending:'')+'\n'+(d.pendingLine?'Podemos continuar a escolha quando quiser.':'Quer acrescentar ou alterar algo?'),source:'RULE'};
   }
   if(cartOperation==='CANCEL_DRAFT'){
    const hasDraft=!!(d.items.length||d.pendingLine||d.stage||d.operationProposal);
    if(hasDraft)await this.save(c,null);
    const cart=hasDraft?'Esvaziei seu carrinho.':'Seu carrinho já está vazio.';
    return {text:cart+' Para cancelar pedidos já enviados, fale com a equipe da loja.',source:'RULE'};
   }
   if(cartOperation==='CLEAR_CART'){
    await this.save(c,null);return {text:'Pronto! Seu carrinho está vazio. Podemos começar um novo pedido. O que gostaria de pedir?',source:'RULE'};
   }
   // A model-only destructive interpretation cannot erase a draft without explicit evidence.
   if(!cartOperation&&semanticCart==='CLEAR_CART')return {text:'Você quer esvaziar todo o carrinho em montagem? Se sim, diga “limpar carrinho”.',source:'AI'};
  }
  // Questions can consult an active checkout or request a reviewable cart change.
  // They cannot authorize the legacy setters/cancellations below after punctuation
  // normalization. Preserve the durable draft and every pending confirmation.
  // A validated map URL uses '?' as URL syntax, not as a customer's question.
  if(pilot&&!d.pendingKey&&/[?？]/u.test(text)&&!incomingMap(text)&&(d.stage||d.items.length||d.pendingLine||d.cartEditProposal||d.agentProposal)){
   if(this.explicitCartQuestion(text)&&d.stage==='choice'&&d.pendingLine?.groupId&&!d.cartEditProposal&&!d.agentProposal&&operationalPlan?.intent==='SELECT_ADDONS'){
    const line=d.pendingLine;const product=(await this.catalog(c.restaurantId,'',d.items,[line.productId])).find(p=>p.id===line.productId);
    const group=product?.groups.find(g=>g.id===line.groupId);
    const proposed=product&&group?validateConfiguration(operationalPlan,product,group.id,line.quantity):null;
    if(proposed&&group&&product){
     const ids=proposed.addons.map(a=>a.addonId);
     d.agentProposal={productId:product.id,groupId:group.id,addonIds:ids,...(operationalCoreEnabled()&&c.aiMessageKey?{promptKey:`bot:${c.aiMessageKey}`}:{})};d.shownChoices=undefined;
     d.pendingQuestion=`Você quis ${ids.map(id=>group.addons.find(a=>a.id===id)!.name).join(' e ')}?`;await this.save(c,d);
     return {text:d.pendingQuestion,source:'AI'};
    }
   }
   if(this.explicitCartQuestion(text)&&!d.pendingLine&&!d.cartEditProposal&&!d.agentProposal){
    const proposedIds=(operationalPlan?.items||[]).flatMap(i=>i&&typeof i==='object'&&'productId' in i&&aiOid(i.productId)?[i.productId]:[]);
    if(operationalPlan?.intent==='EDIT_CART'){const live=await this.catalog(c.restaurantId,text,d.items,proposedIds);return this.proposeCartEdit(c,d,operationalPlan,live);}
    if(operationalPlan?.intent==='CART'){
     const live=await this.catalog(c.restaurantId,text,d.items,proposedIds);const proposed=parseAiItems(operationalPlan.items,live);
     if(proposed&&preservesCart(d.items,proposed)&&JSON.stringify(proposed)!==JSON.stringify(d.items)){
      d.operationProposal={items:proposed,base:this.cartFingerprint(d),expires:Date.now()+5*60000,...(c.aiMessageKey?{promptKey:`bot:${c.aiMessageKey}`}:{})};d.quote=undefined;await this.save(c,d);
      return {text:'Posso deixar seu carrinho assim?\n'+this.summary(proposed,live)+'\nConfirma essa alteração?',source:'AI'};
     }
    }
   }
   return this.checkoutQuestion(c,d,botData,text,operationalPlan);
  }
  // Recover only drafts, never orders already sent or an uncertain pending confirmation.
  if(pilot&&!d.pendingKey&&(d.invalidCart||cartOperation==='REMOVE_UNAVAILABLE'||d.stage==='choice'&&!d.pendingLine&&d.items.length)){
   const products=await this.cartProducts(c,d);const invalid=this.invalidCartRows(d,products);
   if(invalid.length){
    if(cartOperation==='REMOVE_UNAVAILABLE'){
     d.items=d.items.filter(i=>!invalid.includes(i));d.invalidCart=undefined;d.quote=undefined;d.stage=undefined;
     if(d.pendingLine){const live=await this.catalog(c.restaurantId,'',d.items,[d.pendingLine.productId]);const p=live.find(x=>x.id===d.pendingLine!.productId);if(p){return this.advanceLine(c,d,p,store,botData.menuUrl);}d.pendingLine=undefined;}
     await this.save(c,d);return {text:d.items.length?await this.prepare(c,d,store):'Retirei os itens indisponíveis. O que gostaria de pedir agora?',source:'RULE'};
    }
    return {text:await this.recoverCart(c,d,products),source:'RULE'};
   }
   if(d.invalidCart){d.invalidCart=undefined;await this.save(c,d);}
   if(cartOperation==='REMOVE_UNAVAILABLE')return {text:'Não há itens indisponíveis no seu carrinho atual.',source:'RULE'};
  }
  // RC5.2: explicit pizza selection is grounded before a generic model clarification can discard it.
  // The AI-first pass above still runs; only exact, scoped catalog choices are applied here.
  if(pilot&&this.aiFirstEnabled()&&!d.pendingKey&&!d.pendingLine&&!d.pendingOfferId&&!d.cartEditProposal&&!d.agentProposal&&!d.reviewingCart){
   const choice= d.stage==='choice'&&d.choicePurpose==='purchase'&&d.pendingRequest&&d.candidateIds?.length?pizzaVariantReply(text):undefined;
   const fresh=(!d.stage||d.stage==='choice')&&(/\bpizza\b/.test(commerceLanguage(text))||/^(?:(?:quero|queria|vou querer|manda)\s+)?(?:metade|meia|1\/2)\s/.test(commerceLanguage(text)))&&/\b(?:metade|meia|1\/2)\b/.test(commerceLanguage(text))&&!conversationalQuestion(text)&&!isProductQuestion(text)&&!isCartEdit(text);
   if(choice||fresh){
    const prior=choice?d.pendingRequest!:text;
    const live=choice?(await this.catalog(c.restaurantId,'',d.items,d.candidateIds)).filter(p=>d.candidateIds!.includes(p.id)):await this.catalog(c.restaurantId,text,d.items,[]);
    const pizzas=live.filter(p=>isPizza(p)&&p.groups.some(g=>/sabor/i.test(g.name)));
    // For fresh requests, require every requested flavor in a single live group. For legacy
    // pending choices, only enter this path if the visible candidates are pizza products.
    const matches=matchingPizzaRequest(prior,pizzas);
    const compatible=[...new Map(matches.map(x=>[x.p.id,x.p])).values()];
    const explicitSize=fresh?variantKey(text):choice?.size||(!choice?.slices?d.pendingVariant:undefined);
    const explicitSlices=fresh?sliceCount(text):choice?.slices;
    const explicitType=fresh?(/\bpizza\s+doce\b/.test(commerceLanguage(text))?'sweet':/\bpizza\s+(?:tradicional|salgada)\b/.test(commerceLanguage(text))?'traditional':undefined):choice?.type;
    if((fresh&&compatible.length>0||choice&&pizzas.length>0&&pizzas.every(p=>!!productVariant(p))&&(compatible.length>0||! /\b(?:metade|meia|1\/2)\b/.test(commerceLanguage(prior))))){
     const scope=compatible.length?compatible:pizzas;
     const filtered=scope.filter(p=>(!explicitSize||productVariant(p)===explicitSize)&&(explicitSlices===undefined||productSlices(p)===explicitSlices)&&(!explicitType||productPizzaType(p)===explicitType));
     if(filtered.length){
      // Do not guess between duplicate catalog products or multiple possible flavor groups.
      const flavors=matches.length&&matches.every(x=>x.chosen!.map(a=>a.name).join('|')===matches[0].chosen!.map(a=>a.name).join('|'))?matches[0].chosen!.map(a=>a.name):undefined;
      d.stage='choice';d.choicePurpose='purchase';d.pendingRequest=redactAI(prior);d.pendingVariant=explicitSize||undefined;d.candidateIds=displayedProducts(filtered).map(p=>p.id);d.selectedChoiceId=undefined;d.shownChoices=numberedOptions(filtered);d.quote=undefined;
      if(filtered.length===1){const p=filtered[0];const exact=matches.filter(x=>x.p.id===p.id);if(exact.length<=1){d.pendingLine={productId:p.id,quantity:quantityHint(prior),addons:exact.length?exact[0].chosen!.map(a=>({groupId:exact[0].g.id,addonId:a.id})):[],doneGroups:exact.length?[exact[0].g.id]:[]};return this.advanceLine(c,d,p,store,botData.menuUrl);}}
      const answer=pizzaChoiceText(filtered,flavors);d.pendingQuestion=answer.slice(0,500);await this.save(c,d);return {text:answer,source:'RULE'};
     }
     if(choice){const answer='Essa combinação não está entre as opções disponíveis. '+pizzaChoiceText(scope);d.shownChoices=numberedOptions(scope);d.candidateIds=displayedProducts(scope).map(p=>p.id);d.pendingQuestion=answer.slice(0,500);d.selectedChoiceId=undefined;await this.save(c,d);return {text:answer,source:'RULE'};}
    }
   }
  }
  if(c.aiFirstPlan&&!d.repeatActiveId&&['acompanhar pedido','status do pedido','onde esta meu pedido'].includes(command))return {text:await this.track(c),source:'AI'};
  // Handle complete, explicit combined checkout statements before address/name capture or AI inference.
  // The execution below is local; all changes require a fresh quote and confirmation.
  if(pilot&&d.items.length&&!d.pendingKey&&!d.pendingLine&&!d.cartEditProposal&&!d.agentProposal&&!d.reviewingCart&&d.stage!=='historyChoice'&&process.env.WHATSAPP_AI_CONTEXTUAL_CHECKOUT!=='false'){
   const facts=checkoutFacts(text);
   if(facts&&(facts.previousAddress||facts.needsChange!==undefined||facts.fulfillment&&facts.paymentMethod||facts.paymentMethod&&!command.startsWith('pagamento ')||facts.fulfillment&&!['entrega','retirada'].includes(command))){
    const error=await this.applyCheckoutFacts(c,d,facts,botData,store,consent,memory,pref.retentionDays,text);
    if(error)return {text:error,source:'RULE'};
    return {text:await this.prepare(c,d,store),source:'RULE'};
   }
  }
  if(!d.pendingKey&&casualThanks(text))return {text:d.items.length?'Por nada! 😊 Seu pedido continua por aqui. Pode seguir quando quiser.':'Por nada! 😊 Se precisar de algo, estou por aqui.',source:'RULE'};
  // A greeting is not an answer to a checkout question or a new product request.
  // Handle it before offer/history/choice branches can clear the current draft.
  if(casualGreeting(text)&&!d.pendingKey&&(d.stage||d.items.length)){
   const question=d.stage==='choice'?(d.pendingLine?'Pode me dizer o nome da opção que prefere?':'Qual das opções anteriores você prefere?'):d.stage==='address'?addressQuestions[nextAddressField(d.addressPartial)||'street']:d.stage==='location'?locationQuestion:d.stage==='payment'?'Como prefere pagar?':d.stage==='fulfillment'?'Vai ser para entrega ou retirada?':d.stage==='name'?'Qual nome coloco no pedido?':d.stage==='change'?'Vai precisar de troco?':d.stage==='confirm'?'Se estiver tudo certo com o resumo anterior, pode confirmar.':undefined;
   return {text:`Oi! 😊 Podemos continuar de onde paramos. ${question||(unifiedEnabled()?resumeQuestion(d):'O que deseja ajustar?')}`,source:'RULE'};
  }
  const information=operationalQuestion(text);
  if(information&&!d.pendingKey){const answer=await this.informationalReply(information,c,d,botData,text,'RULE');if(answer)return answer;}
  if(pilot&&!d.pendingKey&&d.items.length){
   if(d.cartEditProposal){
    const proposal=d.cartEditProposal;
    if(affirmative(text)||shortYes(text)){
     const ids=proposal.edit.replacement?[proposal.edit.replacement.productId]:[];
     const live=await this.catalog(c.restaurantId,'',d.items,ids);
     if(proposal.base!==this.cartFingerprint(d)||applyCartEdit(d.items,live,proposal.edit)===null){d.cartEditProposal=undefined;await this.save(c,d);return {text:'O carrinho mudou. O que deseja corrigir?',source:'RULE'};}
     return this.commitCartEdit(c,d,proposal.edit,live,store,'AI');
    }
    d.cartEditProposal=undefined;await this.save(c,d);
    if(decline(text))return {text:'Tudo bem, mantive o pedido. O que deseja ajustar?',source:'RULE'};
   }
   if(cartComplaint(text)){this.quality(c,'CART_COMPLAINT');d.quote=undefined;d.stage=undefined;d.checkoutChoices=undefined;d.reviewingCart=true;d.pendingQuestion='O que está errado no pedido?';await this.save(c,d);return {text:'Desculpa! O que está errado no pedido? Vou corrigir.',source:'RULE'};}
   const checkoutEdit=['entrega','retirada','sem troco'].includes(command)||/^(?:pagamento |troco |(?:trocar|mudar|corrigir|alterar) (?:o )?endereco$)/.test(command)||skipLocation(text)&&d.stage==='location'||d.stage==='address'&&(/^(?:sem numero|s\/n|sn|sem numeracao)$/.test(command)||explicitAddressFragment(text));
   if(!checkoutEdit&&!d.pendingLine&&!conversationalQuestion(text)&&isCartEdit(text)&&!['cancelar o pedido','nao quero mais','nao quero'].includes(command)){
    const live=await this.catalog(c.restaurantId,text,d.items,[]);
    this.quality(c,'CART_EDIT');const edit=exactCartEdit(text,d.items,live);
    if(edit&&applyCartEdit(d.items,live,edit)!==null)return this.commitCartEdit(c,d,edit,live,store,'RULE');
    // Unknown language gets a real agent interpretation. Never fall through to adding a new product.
    const result=this.ready()?await this.infer(c,message,live,d.items,d):null;
    if(result?.intent==='EDIT_CART')return this.proposeCartEdit(c,d,result,live);
    d.quote=undefined;d.stage=undefined;d.checkoutChoices=undefined;d.reviewingCart=true;d.pendingQuestion='Qual item deseja alterar?';await this.save(c,d);
    return {text:result?.question||'Qual item do pedido você quer alterar e como?',source:result?'AI':'FALLBACK'};
   }
   if(finalizeRequest(text)&&(!d.quote||d.stage!=='confirm')){if(d.pendingLine)return {text:d.pendingQuestion||'Falta concluir a escolha do produto.',source:'RULE'};d.suggestionDone=true;d.offerId=undefined;d.offerPrice=undefined;return {text:await this.prepare(c,d,store),source:'RULE'};}
  }

  // A customer's explicit wish to order is not an unknown catalog query.
  if(!d.pendingKey&&!d.stage&&!d.items.length&&orderOpening(text))return {text:'Claro! 😊 O que você gostaria de pedir?',source:'RULE'};
  if(pilot&&!d.pendingKey&&d.stage==='choice'){
   // Respect the catalog that the customer was actually shown, not unrelated search results.
   const slice=pizzaSliceReply(text);
   if(slice!==undefined&&!d.pendingLine&&!d.pendingOfferId&&d.candidateIds?.length){
    const live=(await this.catalog(c.restaurantId,'',d.items,d.candidateIds)).filter(p=>d.candidateIds!.includes(p.id)&&isPizza(p));
    if(live.length){
     const choices=live.filter(p=>productSlices(p)===slice);
     if(choices.length){
      const variant=productVariant(choices[0]);
      d.pendingVariant=variant&&choices.every(p=>productVariant(p)===variant)?variant:undefined;
      const qty=/\b(?:uma|um)\b/.test(command)?1:quantityHint(d.pendingRequest||'');
      d.pendingRequest=redactAI([d.pendingRequest,`${qty} pizza ${text}`].filter(Boolean).join(' / ')).slice(-600);d.choicePurpose=d.choicePurpose==='purchase'||/\b(?:quero|queria|vou querer|prefiro|escolho|pode ser|vai ser)\b/.test(command)?'purchase':'browse';d.candidateIds=choices.map(p=>p.id);d.selectedChoiceId=undefined;d.pendingOfferId=undefined;
      if(choices.length===1&&d.choicePurpose==='purchase'){const p=choices[0];d.pendingLine={productId:p.id,quantity:qty,addons:[],doneGroups:[]};return this.advanceLine(c,d,p,store,botData.menuUrl);}
      d.shownChoices=numberedOptions(choices);
      const pair=choices.length===2&&new Set(choices.map(productPizzaType)).size===2&&choices.every(p=>!!productPizzaType(p));
      const answer=`Para ${slice} fatias, temos:\n${renderProductChoices(choices)}\n${pair?'Prefere a tradicional ou a doce?':productChoiceQuestion(choices)}`;
      d.pendingQuestion=answer.slice(0,500);await this.save(c,d);return {text:answer,source:'RULE'};
     }
     return {text:`Não encontrei pizza de ${slice} fatias entre essas opções. Qual dos tamanhos anteriores você prefere?`,source:'RULE'};
    }
   }
   const pizzaType=pizzaTypeReply(text);
   if(pizzaType&&!d.pendingLine&&!d.pendingOfferId&&d.pendingVariant&&d.candidateIds?.length){
    const live=(await this.catalog(c.restaurantId,'',d.items,d.candidateIds)).filter(p=>d.candidateIds!.includes(p.id)&&isPizza(p)&&productVariant(p)===d.pendingVariant);
    if(live.length>1&&live.every(p=>!!productPizzaType(p))){
     const matches=live.filter(p=>productPizzaType(p)===pizzaType);
     if(matches.length===1){
      const p=matches[0];d.selectedChoiceId=p.id;
      if(d.choicePurpose==='browse'&&!/\b(?:quero|queria|prefiro|escolho|pode ser|vai ser)\b/.test(command)){
       d.pendingOfferId=p.id;d.shownChoices=undefined;d.quote=undefined;await this.save(c,d);return {text:`${p.name} — ${aiMoney(p.priceCents)}. Quer incluir no pedido?`,source:'RULE'};
      }
      d.choicePurpose='purchase';d.pendingLine={productId:p.id,quantity:quantityHint(d.pendingRequest||''),addons:[],doneGroups:[]};return this.advanceLine(c,d,p,store,botData.menuUrl);
     }
    }
   }
   if(!d.pendingLine&&!d.pendingOfferId&&d.choicePurpose==='purchase'&&d.pendingVariant&&d.candidateIds?.length&&!conversationalQuestion(text)&&!isFixedBotCommand(text)&&!choiceNumbers(text)){
    const live=(await this.catalog(c.restaurantId,'',d.items,d.candidateIds)).filter(p=>d.candidateIds!.includes(p.id)&&isPizza(p)&&productVariant(p)===d.pendingVariant);
    // A named flavor identifies a pizza only if exactly one candidate and group support all requested flavors.
    const matches=live.flatMap(p=>p.groups.filter(g=>/sabor/i.test(g.name)).map(g=>({p,g,chosen:exactAddonChoices(text,g)})).filter(x=>x.chosen&&x.chosen.length>=x.g.min&&x.chosen.length<=x.g.max));
    if(matches.length===1&&matches[0].chosen){
     const {p,g,chosen}=matches[0];d.choicePurpose='purchase';d.pendingLine={productId:p.id,quantity:quantityHint(d.pendingRequest||''),addons:chosen!.map(a=>({groupId:g.id,addonId:a.id})),doneGroups:[g.id]};
     return this.advanceLine(c,d,p,store,botData.menuUrl);
    }
   }
   if(!d.pendingLine&&!d.pendingOfferId&&d.choicePurpose==='purchase'&&d.pendingVariant&&d.candidateIds?.length&&!conversationalQuestion(text)&&!isFixedBotCommand(text)){
    const live=(await this.catalog(c.restaurantId,'',d.items,d.candidateIds)).filter(p=>d.candidateIds!.includes(p.id)&&isPizza(p)&&productVariant(p)===d.pendingVariant);
    const matches=live.flatMap(p=>p.groups.map(g=>({p,g,chosen:requestedPizzaFlavors(text,g)})).filter(x=>x.chosen));
    if(matches.length===1){const {p,g,chosen}=matches[0];const addons=chosen!.map(a=>({groupId:g.id,addonId:a.id}));d.pendingLine={productId:p.id,quantity:quantityHint(d.pendingRequest||''),addons,doneGroups:addons.length>=g.min?[g.id]:[]};return this.advanceLine(c,d,p,store,botData.menuUrl);}
   }
   // Ask about flavors without forgetting the already chosen size or treating flavors as products.
   if(addonListRequest(text)&&!d.pendingOfferId){
    const ids=d.pendingLine?[d.pendingLine.productId]:d.candidateIds||[];
    if(ids.length){
     const live=(await this.catalog(c.restaurantId,'',d.items,ids)).filter(p=>ids.includes(p.id));
     if(flavorQuestion(text)){
      const seen=new Set<string>();const lines:string[]=[];
      for(const p of live){for(const g of p.groups.filter(g=>/sabor/i.test(g.name))){const key=g.addons.map(a=>a.name).join('|');if(!key||seen.has(key))continue;seen.add(key);lines.push(`${p.name}: ${g.addons.slice(0,6).map(a=>a.name).join(', ')}${g.addons.length>6?' e outros':''}.`);if(lines.length>=3)break;}if(lines.length>=3)break;}
      if(lines.length)return {text:lines.join('\n')+'\nQual sabor você gostaria? Posso mostrar mais opções depois de escolher a pizza.',source:'RULE'};
     }
    }
   }
  }
  // Side questions during checkout should not be stored as a street, customer name or chosen option.
  // Resolve them in a single read-only inference, keeping the draft untouched.
  if(!d.pendingKey&&d.stage&&conversationalQuestion(text)&&!explicitAddressFragment(text)&&!incomingMap(text)&&!isFixedBotCommand(text)&&!command.startsWith('pagamento ')&&!command.startsWith('troco ')&&!affirmative(text)){
   if(!this.ready())return {text:'Posso ajudar com essa dúvida assim que o atendimento estiver disponível. '+resumeQuestion(d),source:'FALLBACK'};
   const mentions=catalogMentions(text);
   if(mentions[0]?.purpose==='information'){
    const known=await this.namedProducts(c.restaurantId,mentions);
    const options=[...new Map(known.map(x=>[x.product.id,x.product])).values()];
    if(options.length)return {text:options.slice(0,4).map(p=>`${p.name} — ${aiMoney(p.priceCents)}`).join('\n')+'\n'+resumeQuestion(d),source:'RULE'};
   }
   const live=await this.catalog(c.restaurantId,text,d.items,[]);
   const result=await this.infer(c,message,live,d.items,d);
   if(result){
    const answer=await this.informationalReply(result.intent,c,d,botData,text,'AI',result.question,result.social);if(answer)return answer;
    if(result.intent==='MENU')return {...botReply('1',botData),source:'AI',sendRequestedMenu:true};
    if(result.intent==='SEARCH'){
     const selected=live.filter(p=>result.productIds.includes(p.id));
     const group=d.pendingLine?.groupId?selected.find(p=>p.id===d.pendingLine!.productId)?.groups.find(g=>g.id===d.pendingLine!.groupId):undefined;
     if(group)return {text:`${group.name}:\n${compactAddonText(group)}\nPode dizer o nome da opção que prefere.`,source:'AI'};
     if(selected.length)return {text:compactProductChoices(selected)+'\n'+resumeQuestion(d),source:'AI'};
    }
   }
   return {text:conversationalReply('CLARIFY',d)!,source:result?'AI':'FALLBACK'};
  }
  if(pilot&&d.stage==='offer'&&!d.pendingKey){
   const offerId=d.offerId,offerPrice=d.offerPrice;const nums=choiceNumbers(text);
   if(config.sales&&nums&&(nums.length!==1||![1,2].includes(nums[0])))return {text:'Escolha 1 para acrescentar ou 2 para seguir sem essa sugestão.',source:'RULE'};
   d.offerId=undefined;d.offerPrice=undefined;d.stage=undefined;d.quote=undefined;await this.save(c,d);
   if(config.sales&&offerId&&(acceptOffer(text)||unifiedEnabled()&&contextualYes(text)||nums?.[0]===1)){
    const live=await this.catalog(c.restaurantId,'',d.items,[offerId]);const item=live.find(p=>p.id===offerId);
    if(store.open&&item&&item.priceCents===offerPrice&&chooseSuggestion([item],d.items.map(i=>i.productId),pref,store.establishmentType,[],live,d.items)){
     const items=parseAiItems([...d.items,{productId:item.id,quantity:1,addons:[]}].map(i=>({...i,addons:i.addons||[]})),live);
     if(items){
      const budget=commercialEnabled()?c.aiDialogue?.budgetCents:undefined;
      if(budget!==undefined){let within=false;try{if(d.fulfillment&&d.paymentMethod&&(d.fulfillment!=='DELIVERY'||d.address)){const quote=await this.validatedQuote(String(c.restaurantId),{items,fulfillment:d.fulfillment,address:d.fulfillment==='DELIVERY'?d.address:undefined,paymentMethod:d.paymentMethod},'AI');within=Number.isSafeInteger(quote.totalCents)&&quote.totalCents>=0&&quote.totalCents<=budget;}}catch{/* budget cannot be verified */}if(!within)return {text:'Para respeitar seu orçamento, vou manter os itens atuais sem acrescentar essa sugestão. Se quiser, pode pedir o produto pelo nome. '+await this.prepare(c,d,store),source:'RULE'};}
      d.items=items;d.acceptedOfferId=item.id;await this.save(c,d);await this.saleEvent(c,'ACCEPTED',item.id);return {text:await this.prepare(c,d,store),source:'RULE'};
     }
    }
    await this.saleEvent(c,'UNAVAILABLE',offerId);return {text:'Essa sugestão mudou ou não está disponível. '+await this.prepare(c,d,store),source:'RULE'};
   }
   if(offerId&&(declineCommercialOffer(text)||unifiedEnabled()&&contextualNo(text)||nums?.[0]===2))await this.saleEvent(c,'DECLINED',offerId);
   if(declineCommercialOffer(text)||unifiedEnabled()&&contextualNo(text)||affirmative(text)||nums?.[0]===1||nums?.[0]===2||/^(?:finalizar|finalizar pedido|fecha|fechar pedido|pode finalizar)$/.test(command))return {text:await this.prepare(c,d,store),source:'RULE'};
  }
  if(pilot&&d.stage==='memoryAddress'&&!d.pendingKey){
   const nums=choiceNumbers(text);if(memory&&nums&&(nums.length!==1||![1,2].includes(nums[0])))return {text:'Escolha 1 para o endereço anterior ou 2 para informar outro.',source:'RULE'};
   const id=d.memoryOrderId;d.memoryOrderId=undefined;d.stage=undefined;d.memoryAddressAsked=true;await this.save(c,d);
   if(memory&&id&&(acceptOffer(text)||affirmative(text)||unifiedEnabled()&&contextualYes(text)||nums?.[0]===1||/^(?:mesmo endereco|endereco anterior|usar o anterior|usar endereco anterior|o mesmo|o de sempre|igual da ultima vez|igual da outra vez|mesmo de sempre|na minha casa de sempre|(?:manda|entrega|pode mandar) (?:no |pro |para o )?mesmo endereco)$/.test(command))){const row=await this.previousOrder(consent,pref.retentionDays,true);const a=row?.address;if(row&&String(row._id)===id&&a&&a.city===store.city&&a.state===store.state){d.address=this.rememberedAddress(a,store);d.memoryDerivedAddress=!!d.address;await this.save(c,d);}return {text:await this.prepare(c,d,store),source:'RULE'};}
   if(decline(text)||unifiedEnabled()&&(contextualNo(text)||newAddressRequest(text))||affirmative(text)||nums?.[0]===1||nums?.[0]===2||/^(?:novo endereco|outro endereco|informar outro endereco|vou informar outro)$/.test(command))return {text:await this.prepare(c,d,store),source:'RULE'};
   d.stage='address';await this.save(c,d);
  }
  if(d.stage==='historyChoice'&&d.repeatActiveId&&!d.pendingKey){
   const id=d.repeatActiveId;
   if(!memory||!pref.repeat||!canRememberHistory(consent)){await this.save(c,null);return {text:'A memória de pedidos não está disponível. O que gostaria de pedir?',source:'RULE'};}
   if(/^(?:outro igual|quero outro igual|mais um igual|quero mais um igual|repetir pedido em andamento)$/.test(command)){
    const row=await this.activeRepeat(consent,pref.retentionDays,id);if(!row){await this.save(c,null);return {text:'O pedido anterior mudou de situação. Podemos consultar o histórico novamente.',source:'RULE'};}
    return this.restoreHistory(c,row,store,botData.menuUrl,'Vamos montar outro pedido igual. Confira os itens antes de confirmar:');
   }
   if(/^(?:acompanhar|acompanhar pedido|status do pedido|onde esta meu pedido)$/.test(command)||decline(text)){const row=await this.activeRepeat(consent,pref.retentionDays,id);await this.save(c,null);return {text:row?`Seu pedido #${row.orderNumber} está ${statusLabel[row.status]||'em conferência'}. Nenhum novo pedido foi criado.`:'Não encontrei mais esse pedido em andamento. Consulte seu link de acompanhamento.',source:'RULE'};}
   return {text:'Você quer outro pedido igual ou acompanhar o que já foi enviado? Nenhum novo pedido foi criado.',source:'RULE'};
  }
  if(d.stage==='historyChoice'&&!d.pendingKey){
   const choices=d.historyChoices||[];const nums=choiceNumbers(text);
   if(memory&&pref.repeat&&canRememberHistory(consent)&&nums){
    if(nums.length!==1||nums[0]<1||nums[0]>choices.length)return {text:`Escolha um número de 1 a ${choices.length}.`,source:'RULE'};
    const rows=await this.recentHistory(consent,pref.retentionDays);const row=rows.find(r=>String(r._id)===choices[nums[0]-1]);
    d.historyChoices=undefined;d.stage=undefined;await this.save(c,d);
    if(row)return this.restoreHistory(c,row,store,botData.menuUrl,'Encontrei o pedido escolhido. Confira os itens:');
    return {text:'Esse pedido não está mais disponível para repetir. O que gostaria de pedir?',source:'RULE'};
   }
   d.historyChoices=undefined;d.stage=undefined;await this.save(c,d);
  }
  if(pilot&&d.stage==='payment'&&d.items.length&&!d.pendingKey&&memory&&canRememberHistory(consent)&&/^(?:mesmo pagamento|mesma forma de pagamento|igual da ultima vez|o mesmo da ultima vez|como da ultima vez|mesmo da ultima vez|o de sempre)$/.test(command)){
   const previous=await this.previousOrder(consent,pref.retentionDays);
   if(previous&&Object.hasOwn(paymentLabel,previous.paymentMethod)&&await this.payments.exists({restaurantId:c.restaurantId,active:true,method:previous.paymentMethod})){d.paymentMethod=previous.paymentMethod;d.needsChange=previous.paymentMethod==='CASH'?undefined:false;d.changeForCents=undefined;d.quote=undefined;await this.save(c,d);return {text:await this.prepare(c,d,store),source:'RULE'};}
   return {text:'Não encontrei uma forma de pagamento anterior disponível. Como prefere pagar?',source:'RULE'};
  }
  const timezone=botData.timezone||'America/Belem';const historicalRef=historyReference(text,timezone);
  const semanticRepeat=(c.aiFirstPlan?.plan.intent==='REPEAT_RECENT'&&/\b(?:repete|repetir|mesmo|igual|de sempre|anterior|ultimo)\b/.test(command)&&!/[?？]/u.test(text)&&!/\b(?:nao|cancelar|cancela|status|cade|onde|sem|mas|troca|tira|adiciona)\b/.test(command));
  const asksHistory=!!historicalRef||repeatRequest(text)||semanticRepeat||(/\b(?:mesmo|igual|repete|repetir)\b/.test(command)&&/\b(?:ontem|semana passada|mes passado|penultimo|de sempre|segunda|terca|quarta|quinta|sexta|sabado|domingo|dia \d)\b/.test(command));
  if(pilot&&asksHistory&&!d.pendingKey&&(!memory||!pref.repeat||!canRememberHistory(consent)))return {text:'Não tenho acesso ao histórico de compras para repetir esse pedido. Podemos montar um novo por aqui.'+menuHint(botData.menuUrl),source:'RULE'};
  if(pilot&&asksHistory&&!d.pendingKey&&d.items.length)return {text:'Você já tem itens no carrinho. Quer continuar esse pedido ou começar de novo para repetir outro?',source:'RULE'};
  if(pilot&&this.aiFirstEnabled()&&contextualCheckoutEnabled()&&memory&&pref.repeat&&canRememberHistory(consent)&&!d.pendingKey&&!d.items.length&&!d.pendingLine&&(historicalRef?.kind==='FAVORITE'||!historicalRef&&(repeatRequest(text)||semanticRepeat))&&!/[?？]/u.test(text)){
   const active=await this.activeRepeat(consent,pref.retentionDays);
   if(active){d.repeatActiveId=String(active._id);d.stage='historyChoice';d.historyChoices=undefined;d.quote=undefined;await this.save(c,d);return {text:`Você tem um pedido recente em andamento${active.orderNumber?' (#'+active.orderNumber+')':''}. Quer fazer outro igual ou acompanhar o que já foi enviado? Diga “outro igual” para montar um novo, ou “acompanhar”.`,source:'RULE'};}
  }
  if(pilot&&memory&&pref.repeat&&!d.pendingKey&&!d.items.length&&historicalRef){
   const rows=await this.recentHistory(consent,pref.retentionDays);const matches=matchHistory(rows,historicalRef,timezone);
   if(!matches.length&&historicalRef.kind==='FAVORITE'&&this.aiFirstEnabled()&&contextualCheckoutEnabled()&&rows.length>0)return this.restoreHistory(c,rows[0],store,botData.menuUrl,'Encontrei seu último pedido concluído. Ainda não tenho histórico suficiente para identificar um favorito. Confira os itens:');
   if(!matches.length){if(this.aiFirstEnabled()&&contextualCheckoutEnabled()){d.awaitingWebProof=true;await this.save(c,d);}return {text:'Não encontrei um pedido concluído correspondente no histórico da loja. Se comprou pelo cardápio digital, pode enviar o link privado de acompanhamento para eu conferir. Ou me diga o que gostaria de pedir hoje.'+menuHint(botData.menuUrl),source:'RULE'};}
   if(matches.length===1)return this.restoreHistory(c,matches[0],store,botData.menuUrl,'Encontrei seu pedido anterior. Confira os itens:');
   const shown=matches.slice(0,5);d.historyChoices=shown.map(r=>String(r._id));d.stage='historyChoice';d.quote=undefined;await this.save(c,d);
   const labels=shown.map((r,i)=>`${i+1}. ${r.completedAt?civilDay(r.completedAt,timezone).split('-').reverse().join('/'):''} — ${r.items.slice(0,4).map(item=>`${item.quantity}× ${String(item.productName||'Produto').slice(0,60)}`).join(', ')}${r.items.length>4?' e outros':''}`);
   return {text:'Encontrei alguns pedidos anteriores. Qual quer repetir?\n'+labels.join('\n')+(matches.length>5?'\nMostrei os cinco mais recentes; você pode indicar uma data mais específica.':''),source:'RULE'};
  }
  if(pilot&&memory&&pref.repeat&&!d.pendingKey&&!d.items.length&&(repeatRequest(text)||semanticRepeat)){
   const row=await this.previousOrder(consent,pref.retentionDays);
   if(!row){if(this.aiFirstEnabled()&&contextualCheckoutEnabled()){d.awaitingWebProof=true;await this.save(c,d);}return {text:'Não encontrei um pedido concluído disponível para repetir. Se comprou pelo cardápio digital, envie o link privado de acompanhamento ou me diga o que gostaria de pedir hoje.'+menuHint(botData.menuUrl),source:'RULE'};}
   return this.restoreHistory(c,row,store,botData.menuUrl,'Encontrei seu último pedido concluído. Confira os itens:');
  }
  if(pilot&&memory&&pref.repeat&&!d.pendingKey&&!d.items.length&&asksHistory)return {text:'Posso ajudar a repetir um pedido. Primeiro escolha o pedido anterior; depois podemos alterar os itens.',source:'RULE'};
  if(config.personalization&&!d.stage&&!d.items.length&&!d.pendingKey){const faq=faqReply(text,pref);if(faq&&!isFixedBotCommand(text))return {text:toneReply(faq,pref),source:'RULE'};}
  if(pilot&&d.items.length&&['fulfillment','payment'].includes(d.stage||'')&&d.checkoutChoices?.length&&!d.pendingKey){
   const nums=choiceNumbers(text);
   if(nums){if(nums.length!==1||nums[0]<1||nums[0]>d.checkoutChoices.length)return {text:`Escolha uma opção de 1 a ${d.checkoutChoices.length}, ou escreva como prefere. 😊`,source:'RULE'};command=d.checkoutChoices[nums[0]-1];text=command;message={...message,text};}
  }
  if(pilot&&d.stage==='choice'&&d.pendingOfferId&&!d.pendingKey){
   if(affirmative(text)){
    const products=await this.catalog(c.restaurantId,'',d.items,[d.pendingOfferId]);const product=products.find(p=>p.id===d.pendingOfferId);
    d.pendingOfferId=undefined;d.choicePurpose='purchase';
    if(!product){d.stage=undefined;d.selectedChoiceId=undefined;d.shownChoices=undefined;await this.save(c,d);return {text:`Essa opção não está mais disponível.${menuHint(botData.menuUrl)}`,source:'RULE'};}
    d.pendingLine={productId:product.id,quantity:1,addons:[],doneGroups:[]};return this.advanceLine(c,d,product,store,botData.menuUrl);
   }
   if(/^(?:nao|agora nao|so olhando|so queria saber|obrigado|obrigada)$/.test(command)){d.pendingOfferId=undefined;d.selectedChoiceId=undefined;d.shownChoices=undefined;d.pendingRequest=undefined;d.pendingQuestion=undefined;d.stage=undefined;await this.save(c,d);return {text:`Tudo bem! Se quiser conhecer outra opção, estou por aqui.${menuHint(botData.menuUrl)}`,source:'RULE'};}
   d.pendingOfferId=undefined;d.selectedChoiceId=undefined;d.shownChoices=undefined;d.pendingRequest=undefined;d.pendingQuestion=undefined;d.stage=undefined;await this.save(c,d);
  }
  let numbered:ShownChoice[]|null=null;
  if(d.stage==='choice'&&d.shownChoices?.length&&!d.pendingKey&&choiceNumbers(text)){
   numbered=resolveChoices(text,d.shownChoices);
   if(!numbered?.length)return {text:`Escolha um número de 1 a ${d.shownChoices.length}, ou diga o nome da opção. 😊`,source:'RULE'};
   const selected=numbered[0];
   const liveProducts=await this.catalog(c.restaurantId,'',d.items,[selected.productId]);
   const product=liveProducts.find(p=>p.id===selected.productId);
   if(!product||numbered.some(n=>n.groupId&&!product.groups.find(g=>g.id===n.groupId)?.addons.some(a=>a.id===n.addonId))){d.shownChoices=undefined;d.selectedChoiceId=undefined;d.stage=undefined;await this.save(c,d);return {text:`Essa opção não está mais disponível. Me diga o que gostaria de escolher.${menuHint(botData.menuUrl)}`,source:'RULE'};}
   d.selectedChoiceId=product.id;
   if(pilot){
    if(d.choicePurpose==='browse'&&!selected.groupId){d.pendingOfferId=product.id;d.shownChoices=undefined;d.quote=undefined;await this.save(c,d);return {text:`${product.name} — ${aiMoney(product.priceCents)}${product.description?'\n'+product.description:''}\nQuer incluir no pedido?${menuHint(botData.menuUrl)}`,source:'RULE'};}
    const line:PendingLine=d.pendingLine?.productId===product.id?d.pendingLine:{productId:product.id,quantity:quantityHint(d.pendingRequest||''),addons:[],doneGroups:[]};
    const group=selected.groupId?product.groups.find(g=>g.id===selected.groupId):undefined;
    if(group){const incoming=numbered.map(n=>n.addonId!);const selection=adaptiveEnabled()?progressiveGroup(group,line.addons,incoming):null;const ids=adaptiveEnabled()?selection?.ids:mergePartialGroup(group,line.addons,incoming);if(!ids)return {text:`Escolha de ${Math.max(1,group.min)} a ${group.max} opções de ${group.name.toLowerCase()}. 😊`,source:'RULE'};line.addons=[...line.addons.filter(a=>a.groupId!==group.id),...ids.map(id=>({groupId:group.id,addonId:id}))];line.doneGroups=[...line.doneGroups.filter(id=>id!==group.id),...(!adaptiveEnabled()||selection?.complete?[group.id]:[])];}
    d.choicePurpose='purchase';d.pendingLine=line;return this.advanceLine(c,d,product,store,botData.menuUrl);
   }
   text=numbered.map(n=>n.label).join(' e ');command=checkoutCommand(text);
   message={...message,text};
  }
  if(pilot&&d.pendingLine?.groupId&&d.stage==='choice'&&!d.pendingKey){
   const line=d.pendingLine;
   const live=await this.catalog(c.restaurantId,'',d.items,[line.productId]);const product=live.find(p=>p.id===line.productId);const group=product?.groups.find(g=>g.id===line.groupId);
   const reset=/^(?:novo pedido|quero fazer outro pedido|comecar de novo|quero comecar de novo|reiniciar pedido|cancelar carrinho|desistir|nao quero mais)$/.test(command);
   if(reset){d.agentProposal=undefined;d.pendingLine=undefined;d.shownChoices=undefined;d.selectedChoiceId=undefined;await this.save(c,null);return {text:`Tudo bem! O que gostaria de pedir?${menuHint(botData.menuUrl)}`,source:'RULE'};}
   if(!product||!group){d.agentProposal=undefined;d.pendingLine=undefined;d.shownChoices=undefined;d.selectedChoiceId=undefined;d.stage=undefined;await this.save(c,d);return {text:`Essa opção mudou no cardápio. Escolha novamente, por favor.${menuHint(botData.menuUrl)}`,source:'RULE'};}
   if(d.agentProposal){
    const proposal=d.agentProposal;
    if(operationalCoreEnabled()&&(casualGreeting(text)||casualThanks(text)||casualWait(text)||conversationalQuestion(text)||/[?？]/u.test(text))&&!contextualYes(text)&&!contextualNo(text))return {text:d.pendingQuestion||'Confirma a opção proposta?',source:'RULE'};
    d.agentProposal=undefined;
    if(affirmative(text)){
     const valid=proposal.productId===product.id&&proposal.groupId===group.id&&new Set(proposal.addonIds).size===proposal.addonIds.length&&proposal.addonIds.length>=group.min&&proposal.addonIds.length<=group.max&&proposal.addonIds.every(id=>group.addons.some(a=>a.id===id));
     if(valid){line.addons=[...line.addons.filter(a=>a.groupId!==group.id),...proposal.addonIds.map(id=>({groupId:group.id,addonId:id}))];line.doneGroups=[...new Set([...line.doneGroups,group.id])];return this.advanceLine(c,d,product,store,botData.menuUrl);}
     await this.save(c,d);return {text:'Essa opção mudou no cardápio. Qual você prefere agora?',source:'RULE'};
    }
    await this.save(c,d);
    if(/^(?:nao|nao e isso|nao foi isso|negativo|errado)$/.test(command))return {text:`Tudo bem! Qual ${group.name.toLowerCase()} você prefere?`,source:'RULE'};
   }
   if(!isFixedBotCommand(text)){
    const skip=/^(?:nao|sem|sem adicional|sem adicionais|sem borda|normal|nenhum|nenhuma|nao quero|nao precisa|pode ser normal)$/.test(command);
    const selected=skip&&group.min===0?[]:exactAddonChoices(text,group);
    const selection=adaptiveEnabled()&&selected?progressiveGroup(group,line.addons,selected.map(a=>a.id)):null;
    const merged=adaptiveEnabled()?selection?.ids:selected?mergePartialGroup(group,line.addons,selected.map(a=>a.id)):null;
    if(merged){line.addons=[...line.addons.filter(a=>a.groupId!==group.id),...merged.map(id=>({groupId:group.id,addonId:id}))];line.doneGroups=[...line.doneGroups.filter(id=>id!==group.id),...(!adaptiveEnabled()||selection?.complete?[group.id]:[])];return this.advanceLine(c,d,product,store,botData.menuUrl);}
    if(adaptiveEnabled()&&!message.aiSafetyReview&&!d.agentProposal){const typo=addonTypoProposal(text,group);if(typo){const proposal=progressiveGroup(group,line.addons,[typo]);if(proposal?.complete){d.agentProposal={productId:product.id,groupId:group.id,addonIds:proposal.ids,...(operationalCoreEnabled()&&c.aiMessageKey?{promptKey:`bot:${c.aiMessageKey}`}:{})};d.shownChoices=undefined;d.pendingQuestion=`Você quis ${proposal.ids.map(id=>group.addons.find(a=>a.id===id)!.name).join(' e ')}?`;await this.save(c,d);return {text:d.pendingQuestion,source:'RULE'};}}}
    // A clear alternative product request should start a new choice, not modify the selected add-on.
    if(/\b(?:trocar|outro produto|outra pizza|outro lanche|cancelar)\b/.test(command)){d.pendingLine=undefined;d.shownChoices=undefined;d.selectedChoiceId=undefined;d.pendingRequest=undefined;d.pendingVariant=undefined;d.stage=undefined;await this.save(c,d);}
    else {
     // Unknown free text may be a social or operational question. Interpret once, with the same quota.
     // Do not let this branch change the selected group or the cart based on an inferred choice.
     const result=this.ready()?await this.infer(c,message,live,d.items,d):null;
     if(result){
      if(result.intent==='SELECT_ADDONS'&&!isProductQuestion(text)&&!conversationalQuestion(text)){
       const proposed=validateConfiguration(result,product,group.id,line.quantity);
       if(proposed){const ids=proposed.addons.map(a=>a.addonId);d.agentProposal={productId:product.id,groupId:group.id,addonIds:ids,...(operationalCoreEnabled()&&c.aiMessageKey?{promptKey:`bot:${c.aiMessageKey}`}:{})};d.shownChoices=undefined;d.pendingQuestion=`Você quis ${ids.map(id=>group.addons.find(a=>a.id===id)!.name).join(' e ')}?`;await this.save(c,d);return {text:d.pendingQuestion,source:'AI'};}
      }
      const answer=await this.informationalReply(result.intent,c,d,botData,text,'AI',result.question,result.social);if(answer&&result.intent!=='CLARIFY')return answer;
     }
     this.quality(c,'ADDON_CLARIFICATION');return {text:`Não consegui identificar sua escolha de ${group.name.toLowerCase()}. Pode dizer o nome ou número?${group.min===0?' Se não quiser, é só dizer não.':''}`,source:result?'AI':'FALLBACK'};
    }
   }
  }
  if(!this.ready() && !d.pendingKey && !d.items.length){if(isFixedBotCommand(text))return botReply(text,botData);this.logger.warn(`IA: configuração ausente loja=${c.restaurantId}`);return {text:`O atendimento inteligente está indisponível agora. Consulte o cardápio: ${botData.menuUrl} ou peça um atendente.`,source:'FALLBACK'};}
  if(pilot&&newOrderCommand(command)&&!d.pendingKey){await this.save(c,null);return {text:`Vamos começar um novo pedido! 😊 O que gostaria de pedir?${menuHint(botData.menuUrl)}`,source:'RULE'};}
  if(pilot&&['cancelar carrinho','cancelar meu carrinho','desistir','nao quero mais','cancelar o pedido','cancela o pedido'].includes(command)&&!d.pendingKey&&d.items.length){if(d.pendingKey)return {text:'Já existe uma confirmação em processamento. Peça um atendente antes de iniciar outro pedido.',human:true};await this.save(c,null);return {text:'Carrinho descartado. Nenhum novo pedido foi criado.'};}
  if(pilot&&d.memoryDerivedAddress&&(!memory||!canRememberHistory(consent))&&!d.pendingKey){d.address=undefined;d.addressPartial=undefined;d.locationAsked=undefined;d.memoryDerivedAddress=undefined;d.quote=undefined;return {text:await this.prepare(c,d,store),source:'RULE'};}
  if(pilot&&d.stage==='confirm'&&d.quote&&!d.reviewingCart&&!d.pendingLine&&!d.cartEditProposal&&!/[?？]/u.test(text)&&(/^confirmar\s+[a-f0-9]{8}$/.test(command)||orderAuthorization(text))){
   // Speech recognition can drop a negation. A voice note can prepare a
   // purchase but only a typed confirmation can authorize the final submission.
   if(c.aiVoice)return {text:await this.prepare(c,d,store),source:'RULE'};
   const code=/^confirmar\s+([a-f0-9]{8})$/.exec(command)?.[1]?.toUpperCase()||d.quote?.code;if(!d.quote||d.quote.code!==code)return {text:'Confirmação inválida. Quer revisar o pedido?'};if(!d.pendingKey&&d.quote.expires<Date.now())return {text:'Vou atualizar os valores antes de enviar.\n'+await this.prepare(c,d,store)};
   const retryKey=current?.aiCheckoutRetryKey;
   const key=this.checkoutKeyFor(c,retryKey)?retryKey:`wa-ai:${c._id}:${d.quote.code}`;
   if(d.pendingKey)return this.recoverPendingOrder(c,d,message.key);
   // A quote from an older snapshot cannot turn an unanswered cash question into
   // "no change" merely because null is falsey. Ask before claiming any order.
   if(d.paymentMethod==='CASH'&&typeof d.needsChange!=='boolean')return {text:await this.ask(c,d,'change','Vai precisar de troco? Se sim, para quanto?'),source:'RULE'};
   let createAttempted=false;
   try{
    const products=await this.cartProducts(c,d);
    const pricing=await this.validatedQuote(String(c.restaurantId),this.checkoutInput(c,d),'AI');
    if(d.paymentMethod==='CASH'&&d.needsChange&&(!Number.isSafeInteger(d.changeForCents)||d.changeForCents!<pricing.totalCents)){d.needsChange=undefined;return {text:await this.ask(c,d,'change',`O total é ${aiMoney(pricing.totalCents)}. Para quanto precisa de troco?`),source:'RULE'};}
    if(this.quoteFingerprint(c,d,products,pricing)!==d.quote.fingerprint){
     d.quote=undefined;await this.save(c,d);
     return {text:'O pedido sofreu alterações. Revise o novo resumo:\n'+await this.prepare(c,d,store)};
    }
    await assertCheckoutActiveAiTurn(c);
    const attempt={_id:c._id,restaurantId:c.restaurantId,human:{$ne:true},optedOut:{$ne:true},
     'aiDraft.quote.code':code,'aiDraft.stage':'confirm',...(d.quote.promptKey?{'aiDraft.quote.promptKey':d.quote.promptKey}:{})};
    const started=new Date();
    const claimed=await this.mutateState(c,{...attempt,'aiDraft.pendingKey':{$exists:false}},
     {$set:{'aiDraft.pendingKey':key,'aiDraft.pendingPhase':'CLAIMED','aiDraft.pendingStartedAt':started}});
    if(!claimed.modifiedCount)return {text:'Confirmação já em processamento ou atendimento humano ativo.'};
    d.pendingKey=key;d.pendingPhase='CLAIMED';d.pendingStartedAt=started;
    if(!await this.enabled(c.restaurantId))return {text:'O atendimento automático foi alterado. Peça um atendente.',human:true};
    const submitting=await this.mutateState(c,{...attempt,'aiDraft.pendingKey':key,'aiDraft.pendingPhase':'CLAIMED'},
     {$set:{'aiDraft.pendingPhase':'SUBMITTING','aiDraft.pendingStartedAt':new Date()}});
    if(!submitting.modifiedCount)return {text:'A confirmação mudou. Confira a última mensagem ou peça um atendente.',source:'RULE'};
    d.pendingPhase='SUBMITTING';
    await assertCheckoutActiveAiTurn(c);
    createAttempted=true;
    const order=await this.checkout.create(String(c.restaurantId),this.checkoutInput(c,d),undefined,key,'AI');
    return await this.acknowledgeOrder(c,d,key,message.key,order);
   }catch(error){
    if(!createAttempted)await this.releaseUnsubmittedConfirmation(c,d,key);
    if(isAiTurnSuperseded(error))throw error;
    if(!operationalCoreEnabled())return {text:'Não consegui confirmar o resultado do pedido com segurança. A equipe poderá verificar antes de um novo pedido. Aguarde o atendimento.',human:true};
    // A failed claim response can be ambiguous as well. Only reset when there is
    // positive evidence from the order creator that it rejected before inserting.
    if(d.pendingKey===key&&isCheckoutPrewriteRejection(error))return this.reopenRejectedConfirmation(c,d,store,key);
    const live=await this.conversations.findOne({_id:c._id,restaurantId:c.restaurantId}).select('+aiDraft').lean();
    if(!live||live.human||live.optedOut)return null;
    const persisted=live.aiDraft as unknown as Draft|undefined;
    if(persisted?.pendingKey===key)return this.recoverPendingOrder(c,persisted,message.key);
    if(!d.pendingKey&&persisted?.quote?.code===code){persisted.quote=undefined;return {text:'Vamos revisar os valores antes de enviar.\n'+await this.prepare(c,persisted,store),source:'RULE'};}
    return {text:'Não consegui confirmar o resultado agora. Seus itens não serão enviados novamente sem conferência.',source:'FALLBACK'};
   }
  }
  if(/^confirmar\s+[a-f0-9]{8}$/.test(command)&&!d.pendingKey)return {text:'Confirmação inválida. Quer revisar o pedido?'};
  if(d.pendingKey)return {text:'Há uma confirmação em conferência. Peça um atendente para evitar pedidos duplicados.',human:true};
  if(pilot&&d.items.length){
   if(noMoreItems(text)&&!d.pendingLine&&d.stage==='confirm'&&d.quote){return {text:'Tudo certo. Posso enviar o pedido como está?',source:'RULE'};}
   if(noMoreItems(text)&&!d.pendingLine&&d.stage==='fulfillment'){return {text:'Certo! Vai ser para entrega ou retirada?',source:'RULE'};}
   // Do not discard the quote on an unrecognized response. Explicit rejection requires a new review.
   if(d.quote&&d.stage==='confirm'&&/^(nao|agora nao|ainda nao)$/.test(command)){d.quote=undefined;d.stage=undefined;d.reviewingCart=true;await this.save(c,d);return {text:'Tudo bem! O que você gostaria de alterar?'};}
   let changed=false;
   if(['entrega','retirada'].includes(command)){
    if(command==='entrega'&&!botData.deliveryEnabled)return {text:'Hoje a entrega não está disponível. Você prefere retirar na loja?'};
    if(command==='retirada'&&!botData.pickupEnabled)return {text:'A retirada não está disponível. Podemos combinar a entrega?'};
    const fulfillment=command==='entrega'?'DELIVERY':'PICKUP';if(d.fulfillment!==fulfillment){d.address=undefined;d.addressPartial=undefined;d.locationAsked=undefined;d.memoryAddressAsked=undefined;}d.fulfillment=fulfillment;changed=true;
   }
   else if(d.fulfillment==='DELIVERY'&&d.address&&((incomingMap(text)&&!/^endere[cç]o(?:\s|:)/i.test(text))||(d.stage==='location'&&skipLocation(text)))){
    const map=incomingMap(text);if(map){d.address.mapUrl=map;d.addressPartial={...d.address};}d.locationAsked=true;changed=true;
   }
   else if(d.fulfillment==='DELIVERY'&&/^(?:trocar|mudar|corrigir|alterar) (?:o )?endereco$/.test(command)){d.address=undefined;d.addressPartial=undefined;d.locationAsked=undefined;d.memoryAddressAsked=true;d.memoryDerivedAddress=undefined;changed=true;}
   else if(d.fulfillment==='DELIVERY'&&(d.stage==='address'||explicitAddressFragment(text)||text.includes('|'))&&(!dialogueContextEnabled()||!/[?？]/u.test(text)&&!conversationalQuestion(text))&&!isGreeting(text)&&(!isFixedBotCommand(text)||!!choiceNumbers(text)||explicitAddressFragment(text))&&!command.startsWith('pagamento ')&&!command.startsWith('nome ')&&!command.startsWith('troco ')&&command!=='sem troco'&&!['resumo','meu carrinho','ver carrinho','ver pedido','finalizar pedido','finalizar'].includes(command)){
    const newAddress=!!d.address&&/^endere[cç]o(?:\s|:)/i.test(text);
    const collected=collectAddress(text,newAddress?{}:(d.addressPartial||d.address||{}),store.city||'',store.state||'',await this.knownNeighborhoods(c));
    if(collected.error)return {text:collected.error+' '+(addressQuestions[nextAddressField(d.addressPartial)||'street']),source:'RULE'};
    const addressChanged=['street','number','neighborhood'].some(k=>d.address?.[k]!==collected.partial[k]);
    d.addressPartial=collected.partial;d.address=collected.address;if(addressChanged||newAddress)d.locationAsked=undefined;
    if(newAddress){d.memoryDerivedAddress=undefined;d.memoryAddressAsked=true;}
    // Collect fields without another catalog lookup or a paid model call; the final quote still revalidates the cart.
    const missing=nextAddressField(collected.partial);
    if(!d.address&&missing)return {text:await this.ask(c,d,'address',addressQuestions[missing]),source:'RULE'};
    if(!d.address)return {text:await this.ask(c,d,'address','Não consegui conferir o endereço. Podemos revisar a rua, o número e o bairro?'),source:'RULE'};
    if(!d.address.mapUrl&&!d.locationAsked)return {text:await this.ask(c,d,'location',locationQuestion),source:'RULE'};
    changed=true;
   }
   else if(d.stage==='location'&&d.fulfillment==='DELIVERY'&&!isFixedBotCommand(text)&&!command.startsWith('pagamento ')&&!command.startsWith('nome ')){
    // Preserve the checkout state instead of looking up products for an acknowledgement.
    return {text:locationQuestion,source:'RULE'};
   }
   else if(command.startsWith('nome ')||d.stage==='name'&&!isFixedBotCommand(text)&&(!unifiedEnabled()||!contextualYes(text)&&!contextualNo(text))&&naturalName(text)){const name=naturalName(text);if(!name)return {text:'Qual é seu nome, por favor?'};d.customerName=name;changed=true;}
   else if(d.stage==='payment'&&/^(?:cartao|no cartao|vou pagar no cartao|pago no cartao|maquininha)$/.test(command)){
    const available=(await this.payments.find({restaurantId:c.restaurantId,active:true}).select('method').lean()).map(p=>p.method).filter(m=>m==='CREDIT_CARD'||m==='DEBIT_CARD');
    if(!available.length)return {text:'A loja não aceita cartão no momento. Qual outra forma de pagamento prefere?',source:'RULE'};
    return {text:await this.ask(c,d,'payment','Qual tipo de cartão?\n'+available.map((m,i)=>`${i+1}. ${paymentLabel[m]}`).join('\n'),available.map(m=>'pagamento '+m)),source:'RULE'};
   }
   else if(command.startsWith('pagamento ')){const method=command.slice(10).toUpperCase();if(!Object.hasOwn(paymentLabel,method)||!await this.payments.exists({restaurantId:c.restaurantId,active:true,method}))return {text:'Essa forma de pagamento não está disponível. Qual outra forma de pagamento você prefere?'};if(d.stage==='location')d.locationAsked=true;d.paymentMethod=method;d.needsChange=method==='CASH'?undefined:false;d.changeForCents=undefined;changed=true;}
   else if(command==='sem troco'||/^troco \d{1,6}([,.]\d{1,2})?$/.test(command)){if(d.paymentMethod!=='CASH')return {text:'Troco só se aplica ao pagamento em dinheiro.'};d.needsChange=command!=='sem troco';d.changeForCents=d.needsChange?Math.round(Number(command.slice(6).replace(',','.'))*100):undefined;changed=true;}
   else if(d.stage==='change'&&/^\d{1,6}([,.]\d{1,2})?$/.test(command)){d.needsChange=true;d.changeForCents=Math.round(Number(command.replace(',','.'))*100);changed=true;}
   else if(d.stage==='change'&&command==='nao'){d.needsChange=false;d.changeForCents=undefined;changed=true;}
   else if(command==='resumo')return {text:await this.prepare(c,d,store)};
   if(d.stage==='name'&&!changed&&!isFixedBotCommand(text)&&!/\b(trocar|adicionar|remover|quero|pizza|esfiha|hamburguer)\b/.test(command))return {text:'Qual nome coloco no pedido? 😊'};
   if(changed){d.checkoutChoices=undefined;d.quote=undefined;d.pendingRequest=undefined;d.pendingQuestion=undefined;d.pendingVariant=undefined;await this.save(c,d);return {text:await this.prepare(c,d,store)};}
  }
  if(pilot&&['resumo','meu carrinho','ver carrinho','ver pedido','finalizar pedido','finalizar'].includes(command))return {text:await this.prepare(c,d,store)};
  if(pilot&&/^(endereco |pagamento |troco |sem troco$)/.test(command))return {text:'Adicione produtos ao carrinho antes de informar endereço ou pagamento.'};
  
  if(!numbered&&isMenuRequest(text)){if(pilot&&['pedido','pedir','fazer pedido','quero fazer um pedido'].includes(command))return {text:`Claro! 😊 Me diga o que gostaria de pedir.${menuHint(botData.menuUrl)}`,source:'RULE'};return {...botReply('1',botData),source:'RULE'};}
  if(!numbered&&isFixedBotCommand(text)){
   if(isGreeting(text)){
    if(d.items.length&&pilot)return {text:await this.prepare(c,d,store),source:'RULE'};
    if(config.personalization||memory){const old=memory?await this.previousOrder(consent,pref.retentionDays):null;const first=old?.customerName?.trim().split(/\s+/)[0];const prefix=config.personalization?greetingPrefix(pref,botData.name):`Oi! Sou a IA de atendimento de ${botData.name}.`;const welcome=first?`Que bom ter você de volta, ${first}! `:'';const repeat='';return {text:toneReply(`${prefix} ${welcome}${botData.open&&openingStatus(botData.openingHours,botData.timezone||'America/Belem').isOpen!==false?'Como posso ajudar?':'Estamos sem receber pedidos no momento.'}${repeat}${menuHint(botData.menuUrl)}\nSe preferir, é só pedir um atendente.`,pref),source:'RULE',sendGreetingMenu:true};}
    return {text:greetingReply(botData,true,pilot),source:'RULE',sendGreetingMenu:true};
   }
   return botReply(text,botData);
  }
  if(pilot&&d.items.length&&d.reviewingCart&&!d.cartEditProposal&&(affirmative(text)||shortYes(text)))return {text:'Qual alteração você quer fazer? Se estiver tudo certo, diga que deseja finalizar para eu mostrar o resumo.',source:'RULE'};
  if(pilot&&d.items.length&&d.reviewingCart&&!d.cartEditProposal&&!/\b(?:adiciona|acrescenta|coloca|inclui|bota|mais um|mais uma)\b/.test(command)){
   const live=await this.catalog(c.restaurantId,text,d.items,[]);const plan=this.ready()?await this.infer(c,message,live,d.items,d):null;
   if(plan?.intent==='EDIT_CART')return this.proposeCartEdit(c,d,plan,live);
   if(plan?.intent==='REVIEW_ORDER'&&!d.pendingLine)return {text:await this.prepare(c,d,store),source:'AI'};
   return {text:plan?.question||'Me diga o que você quer corrigir no pedido.',source:plan?'AI':'FALLBACK'};
  }
  if(pilot&&d.items.length&&d.stage==='confirm'&&d.quote&&!/\b(?:adiciona|acrescenta|coloca|mais um|mais uma|inclui|bota|quero (?:um|uma|dois|duas|outro|outra))\b/.test(command)){
   this.quality(c,'CONFIRMATION_REVIEW');
   // A question about a requested change must not turn the next yes into consent to the old summary.
   const live=await this.catalog(c.restaurantId,text,d.items,[]);
   const result=this.ready()?await this.infer(c,message,live,d.items,d):null;
   if(result?.intent==='EDIT_CART')return this.proposeCartEdit(c,d,result,live);
   if(result?.intent==='REVIEW_ORDER')return {text:await this.prepare(c,d,store),source:'AI'};
   if(result?.intent==='CLARIFY'&&unclearPurchase(text))
    return this.askForCorrection(c,d,'O que você quer mudar ou acrescentar ao pedido?');
   if(result?.intent==='CLARIFY'&&result.question)return {text:result.question,source:'AI'};
   return {text:'O pedido está pronto para revisão. Posso enviar como está ou quer corrigir algo?',source:result?'AI':'FALLBACK'};
  }
  if(!this.ready())return {text:'Não consegui consultar o cardápio agora. Você pode pedir um resumo ou falar com a equipe.',source:'FALLBACK'};
  if(affirmative(text)&&!d.items.length&&d.stage!=='choice')return {text:'Quer fazer um novo pedido? Me diga o que gostaria de pedir.'};
  const namedRequest=catalogMentions(text);
  if(!numbered&&!isCartEdit(text)&&namedRequest.length){const grounded=await this.groundedProductReply(c,d,store,botData,text,namedRequest,pilot);if(grounded)return grounded;}

  if(pilot&&!numbered&&!d.pendingLine&&!d.pendingKey&&!d.cartEditProposal&&!d.reviewingCart&&(!d.stage||d.stage==='fulfillment')&&process.env.WHATSAPP_AI_CONTEXTUAL_CHECKOUT!=='false'){
   const combined=orderWithCheckout(text);
   const fullMatches=combined?await this.namedProducts(c.restaurantId,catalogMentions(combined.order)):[];
   const clauses=fullMatches.length?[combined!.order]:explicitOrderClauses(combined?.order||text)||(combined?[combined.order]:null);
   if(clauses){
    const resolved=await Promise.all(clauses.map(clause=>this.namedProducts(c.restaurantId,catalogMentions(clause))));
    if(resolved.every(rows=>rows.length===1&&rows[0].mention.purpose==='purchase'&&!rows[0].product.groups.length)){
     const additions=resolved.map(([row])=>({productId:row.product.id,quantity:row.mention.quantity,addons:[],observation:''}));
     const live=[...new Map([...await this.cartProducts(c,d),...resolved.map(rows=>rows[0].product)].map(p=>[p.id,p])).values()];
     const items=parseAiItems([...d.items,...additions].map(i=>({...i,addons:i.addons||[]})),live);
     if(items){if(combined){const error=await this.applyCheckoutFacts(c,d,combined.facts,botData,store,consent,memory,pref.retentionDays,text,false);if(error)return {text:error+' Seus novos itens ainda não foram adicionados.',source:'RULE'};}d.items=items;d.quote=undefined;d.pendingRequest=undefined;d.pendingQuestion=undefined;d.shownChoices=undefined;d.candidateIds=items.map(i=>i.productId);await this.save(c,d);return {text:await this.prepare(c,d,store),source:'RULE'};}
    }
   }
  }
  const correction=splitCategoryCorrection(commerceLanguage(text));
  const inChoice=d.stage==='choice'&&!!d.pendingRequest&&!correction.negative;
  const shortVariant=inChoice?shortVariantReply(text):undefined;
  const queryText=inChoice?`${d.pendingRequest} ${shortVariant?variantSearchTerm(shortVariant):text}`:text;
  const multiRequest=splitOrderRequest(text).length>1;
  let products=await this.catalog(c.restaurantId,queryText,d.items,d.candidateIds||[]);if(numbered?.length&&!products.some(p=>p.id===numbered![0].productId)){const extra=await this.catalog(c.restaurantId,'',d.items,[numbered[0].productId]);products=[...products,...extra.filter(p=>!products.some(q=>q.id===p.id))];}
  // Explicit correction (pizza, not esfiha): remove only the rejected category, never unrelated items.
  if(pilot&&correction.negative&&correction.positive){const rejected=new Set(products.filter(p=>p.category&&categoryMatch(correction.negative,p.category)&&!categoryMatch(correction.positive,p.category)).map(p=>p.id));if(d.items.some(i=>rejected.has(i.productId))){d.items=d.items.filter(i=>!rejected.has(i.productId));d.quote=undefined;d.stage=undefined;d.pendingRequest=undefined;d.pendingQuestion=undefined;d.pendingVariant=undefined;d.candidateIds=[];await this.save(c,d);products=products.filter(p=>!rejected.has(p.id));}}
  const currentScope=products.filter(p=>p.category&&categoryMatch(correction.positive,p.category));
  const priorScope=d.stage==='choice'&&d.pendingRequest?products.filter(p=>p.category&&categoryMatch(d.pendingRequest!,p.category)):[];
  const explicitNewRequest=/\b(?:quero|adiciona|acrescenta|trocar|outro|outra|em vez)\b/.test(command)&&!numbered;
  const scoped=multiRequest?[]:currentScope.length?currentScope:explicitNewRequest?[]:priorScope;
  const explicitFamily=/\b(pizzas?|esfihas?|hamburguer(?:es)?)\b/.exec(expandCatalogAliases(correction.positive))?.[1];
  const family=explicitFamily?.startsWith('pizza')?'pizza':explicitFamily?.startsWith('esfiha')?'esfiha':explicitFamily?'hamburguer':'';
  const explicitNew=explicitNewRequest;
  if(explicitNew||correction.negative){d.agentProposal=undefined;d.selectedChoiceId=undefined;d.pendingLine=undefined;d.pendingOfferId=undefined;}
  const locked=numbered?.[0]?.productId||d.selectedChoiceId;
  const baseChoices=locked?products.filter(p=>p.id===locked):multiRequest?products:scoped.length?scoped:family?products.filter(p=>categoryMatch(family,p.category||'')||categoryMatch(family,p.name)):products;
  // Exact variant selection is based on current catalog context, never on a guessed ID.
  const candidateScope=baseChoices.filter(p=>d.candidateIds?.includes(p.id));
  // A full request can specify the real number of pizza slices before any menu was shown.
  const requestedSlices=!multiRequest&&(family==='pizza'||inChoice&&baseChoices.length>0&&baseChoices.every(isPizza))?sliceCount(text):undefined;
  const sliceMatches=requestedSlices!==undefined?baseChoices.filter(p=>isPizza(p)&&productSlices(p)===requestedSlices):[];
  const sliceVariants=[...new Set(sliceMatches.map(productVariant).filter((v):v is string=>!!v))];
  if(requestedSlices!==undefined&&!sliceMatches.length&&baseChoices.some(p=>productSlices(p)!==undefined)){
   const answer=this.catalogReply(baseChoices,botData.menuUrl,`Não encontrei pizza de ${requestedSlices} fatias. Temos estes tamanhos:`,false);d.choicePurpose=isProductQuestion(text)?'browse':'purchase';d.shownChoices=this.shownOptions(baseChoices,false,text);d.candidateIds=baseChoices.slice(0,20).map(p=>p.id);d.pendingRequest=redactAI(text);d.pendingQuestion=answer.slice(0,500);d.pendingVariant=undefined;d.stage='choice';d.quote=undefined;await this.save(c,d);return {text:answer,source:'RULE'};
  }
  const explicitSize=multiRequest?undefined:shortVariant||(sliceVariants.length===1?sliceVariants[0]:undefined)||((currentScope.length||family||inChoice||baseChoices.length===1)?variantKey(text):undefined);
  const newCategory=currentScope.length>0&&priorScope.length>0&&!currentScope.some(p=>priorScope.some(q=>q.id===p.id));
  const requestedSize=multiRequest?undefined:numbered&&!numbered[0].groupId?productVariant(baseChoices[0]||{name:text} as AiProduct):explicitSize||(!newCategory&&inChoice?d.pendingVariant:undefined);
  // Allow changing an already selected size; narrow to prior category, not a stale one-item candidate list.
  const variantScope=sliceMatches.length?sliceMatches:inChoice&&shortVariant&&candidateScope.some(p=>productVariant(p)===requestedSize)?candidateScope:baseChoices;
  const sizeChoices=requestedSize?variantScope.filter(p=>productVariant(p)===requestedSize):[];
  const hasNamedVariants=variantScope.some(p=>!!productVariant(p));
  const missingVariant=!!requestedSize&&hasNamedVariants&&!sizeChoices.length&&(!inChoice||!variantScope.some(p=>p.groups.some(g=>g.addons.some(a=>variantKey(a.name)===requestedSize))));
  if(missingVariant){const answer=this.catalogReply(variantScope,botData.menuUrl,'Não encontrei esse tamanho ou variante. Temos estas opções:',false);d.choicePurpose=isProductQuestion(text)?'browse':'purchase';d.shownChoices=this.shownOptions(variantScope,false,queryText);d.candidateIds=variantScope.slice(0,20).map(p=>p.id);d.pendingRequest=redactAI(queryText);d.pendingQuestion=answer.slice(0,500);d.pendingVariant=undefined;d.stage='choice';d.quote=undefined;await this.save(c,d);return {text:answer,source:'RULE'};}
  const choicesForRequest=variantOptions([...(sizeChoices.length?sizeChoices:baseChoices)].sort((a,b)=>catalogRelevance(b,queryText)-catalogRelevance(a,queryText)));
  const groupVariant=!!requestedSize&&choicesForRequest.some(p=>p.groups.some(g=>g.addons.some(a=>variantKey(a.name)===requestedSize)));
  const requiresVariant=!multiRequest&&!requestedSize&&!sliceMatches.length&&hasVariantChoices(choicesForRequest)&&!isProductQuestion(text)&&(!inChoice||shortVariantReply(text)===undefined);

  const rankedChoices=[...choicesForRequest].sort((a,b)=>catalogRelevance(b,queryText)-catalogRelevance(a,queryText));
  const firstScore=rankedChoices.length?catalogRelevance(rankedChoices[0],queryText):0;
  const approximateChoice=choicesForRequest.some(p=>p.approximate);
  const ambiguousChoice=approximateChoice||(!multiRequest&&!locked&&!requestedSize&&!sliceMatches.length&&rankedChoices.length>1&&firstScore===catalogRelevance(rankedChoices[1],queryText)&&!d.pendingLine);
  // Keep the already accepted cart available to the model, but don't offer unrelated items as choices.
  // Remove unrelated variants from the model context, preserving already accepted items for edits.
  const allowedContextIds=new Set([...choicesForRequest.map(p=>p.id),...d.items.map(i=>i.productId)]);
  // If lexical retrieval found nothing, allow a bounded tenant-only semantic sample.
  // Never use this sample as a cart mutation or display it wholesale on ambiguity/failure.
  const semanticSearch=(!choicesForRequest.length||choicesForRequest.every(p=>p.approximate)&&firstScore===0)&&!family&&!locked&&!inChoice&&!d.items.length&&!d.stage;
  const semanticSample=semanticSearch?[...new Map([...choicesForRequest,...await this.catalog(c.restaurantId,'quais produtos tem?',[],[])].map(p=>[p.id,p])).values()].slice(0,20):[];
  const modelProducts=semanticSample.length?semanticSample:products.filter(p=>allowedContextIds.has(p.id));
  // A complete, explicit flavor choice on one unambiguous size can be honored without asking the model again.
  if(pilot&&!multiRequest&&!requiresVariant&&!approximateChoice&&!semanticSample.length&&!correction.negative&&!d.pendingLine&&!isProductQuestion(text)&&!conversationalQuestion(text)&&(/\b(?:quero|queria|vou querer|gostaria|manda|prefiro|escolho|pode ser)\b/.test(command)||/^pizza\b/.test(command))){
   const matches=choicesForRequest.filter(isPizza).flatMap(p=>p.groups.map(g=>({p,g,chosen:requestedPizzaFlavors(text,g)})).filter(x=>x.chosen&&x.chosen.length>=x.g.min));
   if(matches.length===1){const {p,g,chosen}=matches[0];d.choicePurpose='purchase';d.pendingLine={productId:p.id,quantity:quantityHint(text),addons:chosen!.map(a=>({groupId:g.id,addonId:a.id})),doneGroups:[g.id]};d.quote=undefined;return this.advanceLine(c,d,p,store,botData.menuUrl);}
  }
  const result=await this.infer(c,message,modelProducts,d.items,d,sizeChoices.length||groupVariant?requestedSize:undefined,!!semanticSample.length);
  if(pilot&&d.items.length&&!d.pendingLine&&result?.intent==='EDIT_CART'&&!isProductQuestion(text)&&!conversationalQuestion(text))return this.proposeCartEdit(c,d,result,modelProducts);
  if(result?.intent==='REVIEW_ORDER'){if(!pilot||!d.items.length)return {text:'Me diga o que gostaria de pedir primeiro.',source:'AI'};if(d.pendingLine)return {text:d.pendingQuestion||'Falta concluir a escolha do produto.',source:'AI'};return {text:await this.prepare(c,d,store),source:'AI'};}
  const explicitCatalogRequest=namedRequest[0]?.purpose==='purchase'&&!/^(?:(?:um|uma|o|a) )?(?:algo|coisa|negocio|opcao|sugestao|qualquer)\b/.test(namedRequest[0].name)&&!multiRequest&&!correction.negative&&!inChoice&&!d.stage&&!d.items.length&&!d.pendingLine;
  if(explicitCatalogRequest&&(!result||result.intent==='CLARIFY'||result.intent==='ASK'&&!result.productIds.length)){
   // Never substitute on a weak match. Offer real nearby candidates or an actionable recovery.
   const likely=choicesForRequest.filter(p=>catalogRelevance(p,queryText)>=6).slice(0,6);
   this.quality(c,'CLARIFICATION');
   if(likely.length){const answer=`Encontrei estas opções no cardápio:\n${renderProductChoices(likely)}\nQual você prefere?`;d.stage='choice';d.choicePurpose='purchase';d.candidateIds=likely.map(p=>p.id);d.shownChoices=numberedOptions(likely);d.pendingRequest=redactAI(text);d.pendingQuestion=answer.slice(0,500);d.pendingVariant=undefined;await this.save(c,d);return {text:answer,source:result?'AI':'FALLBACK'};}
   this.logger.warn(`IA: produto não localizado no catálogo elegível loja=${c.restaurantId} candidatos=${products.length} piloto=${pilot}`);
   return {text:'Não consegui localizar esse produto no cardápio cadastrado. Você pode me dizer outro nome ou pedir um atendente para conferir.',source:result?'AI':'FALLBACK'};
  }
  if(result?.intent==='CLARIFY'&&pilot&&d.stage==='confirm'&&d.quote&&unclearPurchase(text))
   return this.askForCorrection(c,d,'O que você quer mudar ou acrescentar ao pedido?');
  if(result){const answer=await this.informationalReply(result.intent,c,d,botData,text,'AI',result.question,result.social);if(answer)return answer;}
  if(!result){
   if(choicesForRequest.length&&(isCatalogBrowse(text)||firstScore>0||!!requestedSize||!!locked)){const answer=this.catalogReply(choicesForRequest,inChoice&&pilot?'':botData.menuUrl,'Posso mostrar algumas opções.',!isProductQuestion(text)&&!isCatalogBrowse(text)&&!!sizeChoices.length,queryText);d.choicePurpose=isProductQuestion(text)||isCatalogBrowse(text)?'browse':'purchase';d.shownChoices=this.shownOptions(choicesForRequest,d.choicePurpose!=='browse'&&!!sizeChoices.length,queryText);d.candidateIds=choicesForRequest.slice(0,20).map(p=>p.id);d.pendingVariant=sizeChoices.length||groupVariant?requestedSize:undefined;d.pendingRequest=redactAI(queryText);d.pendingQuestion=answer.slice(0,500);d.stage='choice';d.quote=undefined;await this.save(c,d);return {text:answer,source:'FALLBACK'};}
   return {text:conversationalReply('CLARIFY',d)!+(!d.stage&&!d.items.length?menuHint(botData.menuUrl):''),source:'FALLBACK'};
  }
  if(pilot&&result.intent==='CONFIGURE_ITEM'&&!semanticSample.length&&!requiresVariant&&!ambiguousChoice&&!multiRequest&&!isProductQuestion(text)&&!conversationalQuestion(text)&&!d.pendingLine&&!/\b(?:trocar|remover|retirar|tirar|cancelar|corrigir|mudar|diminuir|nao quero|substituir)\b/.test(command)){
   const product=choicesForRequest.find(p=>p.id===result.productIds[0]&&!p.approximate);
   const line=product?validateConfiguration(result,product,undefined,inChoice&&d.pendingRequest&&!/\b(?:quero|vou querer|gostaria|manda|me ve)\s+(?:\d+|um|uma|dois|duas|tres|quatro|cinco)\b/.test(command)?quantityHint(d.pendingRequest):undefined):null;
   const evidence=' '+expandCatalogAliases([inChoice?d.pendingRequest:'',text].filter(Boolean).join(' ')).replace(/[^a-z0-9]+/g,' ').trim()+' ';
   const grounded=line&&product&&line.addons.every(a=>{const option=product.groups.find(g=>g.id===a.groupId)?.addons.find(x=>x.id===a.addonId);const name=option?expandCatalogAliases(option.name).replace(/[^a-z0-9]+/g,' ').trim():'';return !!name&&evidence.includes(' '+name+' ');});
   const chosenNames=line&&product?line.addons.map(a=>product.groups.find(g=>g.id===a.groupId)?.addons.find(x=>x.id===a.addonId)?.name||''):[];
   const type=product?productPizzaType(product):undefined;
   const explicitType=type==='sweet'?/\bdoce\b/.test(command):type==='traditional'?/\b(?:tradicional|salgada)\b/.test(command):false;
   const distinguishes=!!product&&(choicesForRequest.length===1||!!locked||explicitType||chosenNames.length>0&&!choicesForRequest.some(q=>q.id!==product.id&&chosenNames.every(n=>q.groups.some(g=>g.addons.some(a=>expandCatalogAliases(a.name)===expandCatalogAliases(n))))));
   // This is a provisional line, never an order. Only a clearly requested product in the verified scope is eligible.
   if(product&&line&&grounded&&distinguishes&&(/\b(?:quero|queria|vou querer|gostaria|manda|me ve|arruma|bota|coloca|adiciona|acrescenta|prefiro|escolho|pode ser)\b/.test(command)||inChoice&&d.choicePurpose==='purchase')&&(!locked||product.id===locked)&&(!requestedSize||productVariant(product)===requestedSize||groupVariant&&product.groups.some(g=>g.addons.some(a=>variantKey(a.name)===requestedSize&&line.addons.some(x=>x.groupId===g.id&&x.addonId===a.id))))){
    d.choicePurpose='purchase';d.pendingLine=line;d.agentProposal=undefined;d.quote=undefined;return this.advanceLine(c,d,product,store,botData.menuUrl);
   }
  }
  // Newly discovered items may be displayed, but cannot be added by a model tool result without a subsequent customer choice.
  const discovered=(result.discoveredProducts||[]).filter(p=>result.productIds.includes(p.id)&&(!family||categoryMatch(family,p.category||'')||categoryMatch(family,p.name))&&(!requestedSize||productVariant(p)===requestedSize)&&(!currentScope.length||currentScope.some(q=>q.category===p.category)));
  if(discovered.length&&!d.stage&&!d.items.length&&['SEARCH','ASK','CART','CONFIGURE_ITEM'].includes(result.intent)){
   const offered=[...new Map([...modelProducts.filter(p=>result.productIds.includes(p.id)),...discovered].map(p=>[p.id,p])).values()].slice(0,20);
   const answer=this.catalogReply(offered,botData.menuUrl,'Encontrei estas opções:',false,queryText);d.choicePurpose='browse';d.shownChoices=this.shownOptions(offered,false,queryText);d.candidateIds=offered.map(p=>p.id);d.pendingRequest=redactAI(text);d.pendingQuestion=answer.slice(0,500);d.stage='choice';d.quote=undefined;await this.save(c,d);return {text:answer,source:'AI'};
  }
  switch(result.intent){case 'MENU':if(requestedSize||requiresVariant||isCatalogBrowse(text)||numbered)break;return {...botReply('1',botData),source:'AI',sendRequestedMenu:!choiceNumbers(text)&&!['pedido','pedir','fazer pedido','quero fazer um pedido'].includes(command)};case 'CART':{if(requiresVariant||ambiguousChoice||isProductQuestion(text)||conversationalQuestion(text))break;if(!pilot)break;const items=parseAiItems(result.items,products);const requestedClauses=splitOrderRequest(text);const coversClauses=!multiRequest||requestedClauses.every(clause=>items?.some(i=>choicesForRequest.some(p=>p.id===i.productId&&catalogRelevance(p,clause)>0)));const allowedNewIds=new Set([...choicesForRequest.map(p=>p.id),...d.items.map(i=>i.productId)]);if(items&&coversClauses&&items.every(i=>allowedNewIds.has(i.productId))&&preservesCart(d.items,items)&&(!numbered||items.some(i=>i.productId===numbered![0].productId&&numbered!.every(n=>!n.groupId||i.addons?.some(a=>a.groupId===n.groupId&&a.addonId===n.addonId))))&&(!groupVariant||!requestedSize||items.some(i=>choicesForRequest.some(p=>p.id===i.productId&&p.groups.some(g=>g.addons.some(a=>variantKey(a.name)===requestedSize&&i.addons?.some(x=>x.groupId===g.id&&x.addonId===a.id))))))){d={...d,items,agentProposal:undefined,acceptedOfferId:items.some(i=>i.productId===d.acceptedOfferId)?d.acceptedOfferId:undefined,quote:undefined,pendingRequest:undefined,pendingQuestion:undefined,pendingVariant:undefined,shownChoices:undefined,selectedChoiceId:undefined,pendingLine:undefined,candidateIds:items.map(i=>i.productId)};await this.save(c,d);const answer=await this.prepare(c,d,store);const ack=safeAgentAck(result.social);return {text:ack?`${ack}\n${answer}`:answer,source:'AI'};}break;}}
  const selected=Array.isArray(result.productIds)?(semanticSample.length?semanticSample:choicesForRequest).filter(p=>result.productIds.includes(p.id)):[];
  const choices=semanticSample.length?selected:requiresVariant||ambiguousChoice||sizeChoices.length||hasVariantChoices(choicesForRequest)?choicesForRequest:selected.length?selected:choicesForRequest;
  if(!selected.length&&!isCatalogBrowse(text)&&firstScore<=0&&!requestedSize&&!locked)return {text:result.intent==='ASK'&&result.question?result.question:conversationalReply('CLARIFY',d)!,source:'AI'};
  const browseOnly=isProductQuestion(text)||isCatalogBrowse(text)||(semanticSample.length>0&&result.intent==='SEARCH');
  const clarify=!browseOnly&&(result.intent==='ASK'||result.intent==='CART'||!!sizeChoices.length);
  if(!choices.length){return {text:conversationalReply('CLARIFY',d)!+(!d.stage&&!d.items.length?menuHint(botData.menuUrl):''),source:'AI'};}
  const answer=this.catalogReply(choices,inChoice&&pilot?'':botData.menuUrl,approximateChoice?'Encontrei opções parecidas. Qual você quis dizer? 😊':clarify?'Claro! 😊':'Temos estas opções! 😊',clarify&&!approximateChoice,queryText);
  d.choicePurpose=browseOnly?'browse':'purchase';d.shownChoices=this.shownOptions(choices,clarify&&!approximateChoice,queryText);d.candidateIds=choices.slice(0,20).map(p=>p.id);d.pendingVariant=sizeChoices.length||groupVariant?requestedSize:undefined;d.pendingRequest=redactAI([inChoice&&!newCategory?d.pendingRequest:undefined,text].filter(Boolean).join(' / ')).slice(-600);d.pendingQuestion=answer.slice(0,500);d.stage='choice';d.quote=undefined;await this.save(c,d);
  return {text:answer,source:'AI'};
 }
 private readOnlyConfirmation(d:Draft):string|undefined {
  const decision=confirmationDecision(d);
  return decision?.kind==='ORDER_CONFIRMATION'?decision.promptKey??undefined:undefined;
 }
 private async informationalReply(intent:string,c:any,d:Draft,botData:Parameters<typeof botReply>[1],text:string,source:'AI'|'RULE',question?:string,generatedSocial?:string){
  if(intent==='CLARIFY')this.quality(c,'CLARIFICATION');
  const idle=!d.stage&&!d.items.length;if(intent==='WAIT'&&!explicitWait(text)&&!idle)return {text:d.stage==='confirm'?'Posso enviar o pedido como está?':'O que você gostaria de ajustar ou acrescentar?',source};const checkedQuestion=safeAgentQuestion(question);const checkedSocial=safeAgentSocial(intent,generatedSocial);const social=intent==='CLARIFY'&&checkedQuestion?checkedQuestion:(idle||intent==='THANKS'||intent==='WAIT')&&['GREETING','THANKS','WAIT'].includes(intent)&&checkedSocial?checkedSocial:conversationalReply(intent,d);
  if(social)return {text:social+(intent==='GREETING'&&idle?menuHint(botData.menuUrl):''),source,...(intent==='GREETING'&&idle?{sendGreetingMenu:true}:{})};
  const relatedConfirmation=this.readOnlyConfirmation(d);
  if(intent==='HOURS')return {...botReply('2',botData),source,relatedConfirmation};
  if(intent==='DELIVERY'){
   const r=botReply('3',botData);const status=openingStatus(botData.openingHours,botData.timezone||'America/Belem');
   const closed=(!botData.open||status.isOpen===false)?' No momento não estamos recebendo pedidos.':'';
   const zones=await this.zones.find({restaurantId:c.restaurantId,active:true}).select('name fee feeCents').limit(5).lean();const matching=zones.filter(z=>categoryMatch(text,z.name));
   return {text:r.text+closed+(matching.length?'\n'+matching.map(z=>`${z.name}: ${aiMoney(z.feeCents??Math.round(z.fee*100))}`).join('\n'):''),source,relatedConfirmation};
  }
  if(intent==='PAYMENT_INFO'){
   const rows=await this.payments.find({restaurantId:c.restaurantId,active:true}).select('method').lean();
   const labels=[...new Set(rows.map(p=>p.method).filter(m=>Object.hasOwn(paymentLabel,m)).map(m=>paymentLabel[m]))];
   return {text:(labels.length?'Aceitamos '+labels.join(', ')+'.':'Não há formas de pagamento cadastradas no momento. Consulte a equipe.')+(d.stage==='payment'?' Como prefere pagar?':''),source,relatedConfirmation};
  }
  if(intent==='TRACK')return {text:await this.track(c),source,relatedConfirmation};
  if(intent==='HUMAN')return wantsHuman(text)?{...botReply('atendente',botData),source}:{text:`Posso ajudar com a escolha. ${resumeQuestion(d)}`,source};
  return undefined;
 }
 private choiceGroup(p:AiProduct,context:string){return p.groups.find(g=>g.min>0&&!g.addons.some(a=>categoryMatch(context,a.name)))||p.groups.find(g=>g.min>0);}
 private shownOptions(products:AiProduct[],details:boolean,context:string){const display=displayedProducts(products);const group=details&&display.length===1?this.choiceGroup(display[0],context):undefined;return numberedOptions(display,group?compactGroup(group):undefined);}
 private catalogReply(products:AiProduct[],url:string,intro='Temos estas opções! 😊',details=false,context=''){
  const display=displayedProducts(products);if(!display.length)return `Não encontrei essa opção. O que você gostaria de pedir?${menuHint(url)}`;
  if(details&&display.length===1){const p=display[0];const group=this.choiceGroup(p,context);if(group){const options=compactAddonText(group);const label=group.name.toLowerCase();const question=/sabores?|sabor/.test(label)?'Qual sabor você prefere?':/borda/.test(label)?'Qual borda você prefere?':`Qual opção de ${label} você prefere?`;return `${p.name} — ${aiMoney(p.priceCents)}\n${question} ${group.max>1?`Pode escolher até ${group.max}. `:''}\n${options}${menuHint(url)}`;}return `1. ${p.name} — ${aiMoney(p.priceCents)}\nQuer incluir no pedido?${menuHint(url)}`;}
  return `${intro}\n${this.aiFirstEnabled()&&display.every(isPizza)?renderProductChoices(display):compactProductChoices(display)}\n${productChoiceQuestion(display)}${products.length>display.length?'\nHá outras opções no cardápio. Você também pode dizer o nome do produto.':''}${menuHint(url)}`;
 }
 private async saleEvent(c:any,event:'OFFERED'|'ACCEPTED'|'DECLINED'|'UNAVAILABLE',productId:string){
  if(!c.aiMessageKey)return;
  try{await this.messages.updateOne({restaurantId:c.restaurantId,conversationId:c._id,key:c.aiMessageKey,direction:'IN',aiSaleEvent:{$exists:false}},{$set:{aiSaleEvent:event,aiSaleProductId:productId}});}catch{this.logger.warn('IA: falha ao registrar indicador comercial');}
 }
 async salesStats(rid:Types.ObjectId){
  const start=new Date(Date.now()-30*86400000);const [events,orders,sessions,simulation]=await Promise.all([
   this.messages.aggregate([{$match:{restaurantId:rid,direction:'IN',createdAt:{$gte:start},aiSaleEvent:{$in:['OFFERED','ACCEPTED','DECLINED','UNAVAILABLE']}}},{$group:{_id:'$aiSaleEvent',count:{$sum:1}}}]),
   this.orders.aggregate([{$match:{restaurantId:rid,checkoutSource:'AI',createdAt:{$gte:start}}},{$project:{status:1,totalCents:1,hasSuggestion:{$ne:[{$ifNull:['$aiSuggestedProductId',null]},null]},suggestionValue:{$sum:{$map:{input:{$slice:[{$filter:{input:'$items',as:'i',cond:{$eq:[{$toString:'$$i.productId'},'$aiSuggestedProductId']}}},1]},as:'i',in:'$$i.unitPriceCents'}}}}},{$group:{_id:null,orders:{$sum:1},completed:{$sum:{$cond:[{$eq:['$status','COMPLETED']},1,0]}},cancelled:{$sum:{$cond:[{$in:['$status',['CANCELLED','REJECTED']]},1,0]}},completedTotalCents:{$sum:{$cond:[{$eq:['$status','COMPLETED']},'$totalCents',0]}},suggestedCompleted:{$sum:{$cond:[{$and:[{$eq:['$status','COMPLETED']},'$hasSuggestion']},1,0]}},suggestedGrossCents:{$sum:{$cond:[{$and:[{$eq:['$status','COMPLETED']},'$hasSuggestion']},'$suggestionValue',0]}}}}]),
   this.messages.aggregate([{$match:{restaurantId:rid,direction:'IN',aiSessionStartedAt:{$gte:start}}},{$group:{_id:{conversation:'$conversationId',started:'$aiSessionStartedAt'},cart:{$max:{$cond:[{$in:['CART',{$ifNull:['$aiMilestones',[]]}]},1,0]}},checkout:{$max:{$cond:[{$in:['CHECKOUT',{$ifNull:['$aiMilestones',[]]}]},1,0]}},confirmed:{$max:{$cond:[{$in:['CONFIRMED',{$ifNull:['$aiMilestones',[]]}]},1,0]}},abandoned:{$max:{$cond:[{$in:['ABANDONED',{$ifNull:['$aiMilestones',[]]}]},1,0]}}}},{$group:{_id:'$_id.conversation',sessions:{$sum:1},cart:{$sum:'$cart'},checkout:{$sum:'$checkout'},confirmed:{$sum:'$confirmed'},abandoned:{$sum:{$cond:[{$and:[{$eq:['$abandoned',1]},{$eq:['$confirmed',0]}]},1,0]}}}},{$group:{_id:null,clients:{$sum:1},sessions:{$sum:'$sessions'},cart:{$sum:'$cart'},checkout:{$sum:'$checkout'},confirmed:{$sum:'$confirmed'},abandoned:{$sum:'$abandoned'}}}]),
   this.usage.aggregate([{$match:{restaurantId:rid,kind:'SIMULATION',createdAt:{$gte:start}}},{$group:{_id:null,requests:{$sum:1},tokens:{$sum:{$add:['$inputTokens','$outputTokens']}},cost:{$sum:'$estimatedCostBrl'},unknown:{$sum:{$cond:[{$or:[{$ne:['$status','OK']},{$eq:['$estimatedCostBrl',null]}]},1,0]}}}}])
  ]);const counts=Object.fromEntries(events.map((x:{_id:string;count:number})=>[x._id,x.count]));const o=orders[0]||{};const f=sessions[0]||{};const sim=simulation[0]||{};return {days:30,funnel:{sessions:f.sessions||0,clients:f.clients||0,cart:f.cart||0,checkout:f.checkout||0,confirmed:f.confirmed||0,abandoned:f.abandoned||0,conversion:f.sessions?f.confirmed/f.sessions:null},simulation:{requests:sim.requests||0,tokens:sim.tokens||0,estimatedCostBrl:sim.unknown?null:sim.cost||0},offered:counts.OFFERED||0,accepted:counts.ACCEPTED||0,declined:counts.DECLINED||0,unavailable:counts.UNAVAILABLE||0,orders:o.orders||0,completed:o.completed||0,cancelled:o.cancelled||0,ticketCents:o.completed?Math.round(o.completedTotalCents/o.completed):null,suggestedCompleted:o.suggestedCompleted||0,suggestedGrossCents:o.suggestedGrossCents||0};
 }
 async stats(rid?:string){
  const month=dateKey().slice(0,7),start=new Date(`${month}-01T03:00:00.000Z`);const match:any={month,kind:{$ne:'SIMULATION'}};if(rid)match.restaurantId=new Types.ObjectId(rid);
  const [usage,orders]=await Promise.all([
   this.usage.aggregate([{$match:match},{$group:{_id:{restaurant:'$restaurantId',conversation:'$conversationId'},requests:{$sum:1},audioRequests:{$sum:{$cond:[{$eq:['$kind','AUDIO']},1,0]}},audioSeconds:{$sum:'$audioSeconds'},inputTokens:{$sum:'$inputTokens'},outputTokens:{$sum:'$outputTokens'},estimatedCostBrl:{$sum:'$estimatedCostBrl'},unconfirmed:{$sum:{$cond:[{$eq:['$status','OK']},0,1]}},unpriced:{$sum:{$cond:[{$eq:['$estimatedCostBrl',null]},1,0]}}}},{$group:{_id:'$_id.restaurant',conversations:{$sum:1},requests:{$sum:'$requests'},audioRequests:{$sum:'$audioRequests'},audioSeconds:{$sum:'$audioSeconds'},inputTokens:{$sum:'$inputTokens'},outputTokens:{$sum:'$outputTokens'},estimatedCostBrl:{$sum:'$estimatedCostBrl'},unconfirmed:{$sum:'$unconfirmed'},unpriced:{$sum:'$unpriced'}}},{$lookup:{from:'restaurants',localField:'_id',foreignField:'_id',as:'store'}},{$project:{requests:1,audioRequests:1,audioSeconds:1,conversations:1,inputTokens:1,outputTokens:1,estimatedCostBrl:1,unconfirmed:1,unpriced:1,restaurantName:{$arrayElemAt:['$store.name',0]}}},{$sort:{requests:-1}},{$limit:200}]),
   this.orders.aggregate([{$match:{checkoutSource:'AI',createdAt:{$gte:start},...(rid?{restaurantId:new Types.ObjectId(rid)}:{})}},{$group:{_id:'$restaurantId',orders:{$sum:1},completed:{$sum:{$cond:[{$eq:['$status','COMPLETED']},1,0]}},receivedFeeCents:{$sum:{$cond:[{$and:[{$ne:[{$ifNull:['$developmentFeeReceivedAt',null]},null]},{$eq:[{$ifNull:['$developmentFeeRefundedAt',null]},null]}]},'$developmentFeeCents',0]}}}}])
  ]);
  const map=new Map(orders.map((o:any)=>[String(o._id),o]));return usage.map((u:any)=>{const o=map.get(String(u._id))||{};const complete=o.completed||0;return {...u,orders:o.orders||0,completed:complete,receivedFeeCents:o.receivedFeeCents||0,averageCostBrl:complete>0&&!u.unconfirmed&&!u.unpriced?u.estimatedCostBrl/complete:null,estimatedMarginBrl:!u.unconfirmed&&!u.unpriced?(o.receivedFeeCents||0)/100-u.estimatedCostBrl:null};});
 }
}
