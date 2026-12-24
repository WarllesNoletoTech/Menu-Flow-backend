import { splitWhatsappText, whatsappTextLimit } from './whatsapp-text';
import { whatsappMetrics } from './whatsapp-observability';
import { queueEnabled, queueLimit, queueLeaseMs, queueHeartbeatMs, queueRetryDelay, queueMaxAttempts, retryAfterMilliseconds, messageRetention, rotateQueue, interruptedTurnText } from './whatsapp-queue';
import { whatsappHistoryCursor, whatsappHistorySince } from './whatsapp-history-sync';
import { operationalCoreEnabled } from './whatsapp-operational-state';
import { unifiedEnabled, contextualYes } from './whatsapp-orchestrator';
import { configuredGreetingMenu, parseGreetingMenu, greetingMenuKey, greetingMenuLabel, greetingMenuPayload, greetingDelivered, GreetingMenuType, GreetingAttachment, GreetingUpload, UploadedGreetingMenu, greetingLimit, validateGreetingLimit, listGreetingMenus, activeGreetingMenus, attachmentId, sameAttachment, isUploaded, uploadedTotal, ensureGreetingCapacity, validateGreetingUpload, uploadedGreetingPayload, MAX_GREETING_TOTAL_BYTES } from './whatsapp-greeting-menu';
import { randomUUID } from 'node:crypto';
import { burstWindow, burstStage, burstText, selectBurst, joinBurst, arrivedBeforePrompt, MAX_BURST_MESSAGES } from './whatsapp-turn-context';
import { incomingLocation, locationRecoveryReply } from './whatsapp-location';
import { closeReason, isIdle, SESSION_IDLE_MS } from './whatsapp-session';
import { audioPolicy, orderAuthorization } from './whatsapp-quality';
import { privacyCommand } from './whatsapp-personalization';
import { audioConfig, downloadVoice, safeVoiceError } from './whatsapp-audio';
import { choiceNumbers, voiceRecoveryMessage } from './whatsapp-choice';
import { WhatsappAiService } from './whatsapp-ai.service';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Order, Restaurant, RestaurantSettings } from '../common/schemas';
import { WhatsappConnection, WhatsappConversation, WhatsappMessage } from './whatsapp.schemas';
import { botReply, decryptToken, encryptToken, normalize, withinWindow, messageTemplates, MESSAGE_STYLE_VERSION, shortMessage, publicMenuUrl, DEFAULT_MESSAGES, isGreeting, requestedMenuKind, menuHint, wantsHuman } from './whatsapp.logic';
import { isExplicitRecipientRejection, sendWithTestRecipientFallback, testSenderIds } from './whatsapp.recipient';

class MetaRecipientNotAllowedException extends BadRequestException {}
class MetaRateLimitException extends BadRequestException {
  constructor(message:string,readonly retryAfterMs:number){super(message);}
}
class AiTurnSupersededError extends Error {
  constructor(){super('Turno automático invalidado; estado preservado.');this.name='AiTurnSupersededError';}
}

type QueueMessage = WhatsappMessage & { _id: Types.ObjectId; aiTurnOwner?: string };
type QueueHeads = Record<'oldest' | 'urgentInput' | 'urgentReply' | 'manual' | 'outgoing', QueueMessage[]>;

@Injectable()
export class WhatsappService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WhatsappService.name);
  private timer?: ReturnType<typeof setInterval>;
  private wakeTimer?: ReturnType<typeof setTimeout>;
  private wakeDueAt=0;
  private wakeRefillActive=false;
  private stopping=false;
  private busy = false;
  private scheduling?:Promise<void>;
  private nextSessionSweep = 0;
  private nextSendingSweep = 0;
  private queueCursor = 0;
  private readonly activeTenants = new Map<string,Promise<void>>();
  private readonly activeTenantRefills = new Map<string,()=>void>();
  constructor(
    @InjectModel(WhatsappConnection.name) private readonly connections: Model<WhatsappConnection>,
    @InjectModel(WhatsappConversation.name) private readonly conversations: Model<WhatsappConversation>,
    @InjectModel(WhatsappMessage.name) private readonly messages: Model<WhatsappMessage>,
    @InjectModel(Restaurant.name) private readonly restaurants: Model<Restaurant>,
    @InjectModel(RestaurantSettings.name) private readonly settings: Model<RestaurantSettings>,
    private readonly ai: WhatsappAiService,
    @InjectModel(Order.name) private readonly orders?: Model<Order>,
  ) {}
  async onModuleInit() {
    // Unique indexes are a correctness requirement for tenant isolation and deduplication.
    await Promise.all([this.connections.init(), this.conversations.init(), this.messages.init()]);
    this.timer = setInterval(() => { void this.tick(false).catch(() => this.logger.error('Falha no processamento WhatsApp; consulte o banco e a configuração.')); }, 2000);
    this.timer.unref();
  }
  async onModuleDestroy() { this.stopping=true;if (this.timer) clearInterval(this.timer);if(this.wakeTimer)clearTimeout(this.wakeTimer);await this.scheduling;await Promise.allSettled([...this.activeTenants.values()]); }
  /** Coalesced wakeup after a durable inbox write/completed batch; the periodic sweep stays as fallback. */
  private wakeQueue(delay=25,refillActive=true){
    if(!this.timer||this.stopping)return;
    this.wakeRefillActive ||= refillActive;
    const boundedDelay=Number.isFinite(delay)?Math.max(25,delay):25;
    const due=Date.now()+boundedDelay;
    if(this.wakeTimer&&this.wakeDueAt<=due)return;
    if(this.wakeTimer)clearTimeout(this.wakeTimer);
    this.wakeDueAt=due;
    this.wakeTimer=setTimeout(()=>{
      this.wakeTimer=undefined;this.wakeDueAt=0;
      const refill=this.wakeRefillActive;
      this.wakeRefillActive=false;
      void this.tick(false,refill).catch(()=>this.logger.warn('WhatsApp: fila aguardando nova tentativa.'));
    },boundedDelay);this.wakeTimer.unref();
  }
  private oid(value: string) {
    if (!/^[a-f0-9]{24}$/i.test(value || '')) throw new BadRequestException('Identificador inválido.');
    return new Types.ObjectId(value);
  }
  readiness() {
    const missing = ['WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_ENCRYPTION_KEY', 'WHATSAPP_GRAPH_VERSION', 'WHATSAPP_PUBLIC_MENU_URL'].filter(key => !process.env[key]?.trim());
    if (process.env.WHATSAPP_ENCRYPTION_KEY && !/^[a-f0-9]{64}$/i.test(process.env.WHATSAPP_ENCRYPTION_KEY)) missing.push('WHATSAPP_ENCRYPTION_KEY (formato inválido)');
    if (process.env.WHATSAPP_GRAPH_VERSION && !/^v\d+\.0$/.test(process.env.WHATSAPP_GRAPH_VERSION)) missing.push('WHATSAPP_GRAPH_VERSION (formato inválido)');
    try { if (!['https:', ...(process.env.NODE_ENV !== 'production' ? ['http:'] : [])].includes(new URL(process.env.WHATSAPP_PUBLIC_MENU_URL || '').protocol)) throw Error(); } catch { if (!missing.includes('WHATSAPP_PUBLIC_MENU_URL')) missing.push('WHATSAPP_PUBLIC_MENU_URL (URL inválida)'); }
    return { ready: missing.length === 0, missing };
  }
  private ensureReady() { if (!this.readiness().ready) throw new ServiceUnavailableException('O administrador precisa concluir a configuração do WhatsApp no servidor.'); }
  private publicConnection(c: any) {
    return { connected: Boolean(c?.phoneNumberId && c?.verifiedAt), coexistence: c?.coexistence === true, connectionSource: c?.connectionSource || 'manual', wabaId: c?.wabaId || '', phoneNumberId: c?.phoneNumberId || '', displayPhone: c?.displayPhone || '', enabled: c?.enabled === true, ...messageTemplates(c), greetingMenuType:configuredGreetingMenu(c)?.type||'none', greetingMenuUrl:configuredGreetingMenu(c)?.url||'', ...this.greetingConfig(c), defaultMessages: DEFAULT_MESSAGES, verifiedAt: c?.verifiedAt, lastReceivedAt: c?.lastReceivedAt, lastError: c?.lastError || '' };
  }
  private greetingConfig(c:any){return {greetingMenuLimit:greetingLimit(c?.greetingMenuLimit),greetingMenus:listGreetingMenus(c),greetingMenuBytes:uploadedTotal(listGreetingMenus(c)),greetingMenuTotalLimit:MAX_GREETING_TOTAL_BYTES};}
  private greetingRevision(c:any){return c.greetingMenuRevision===undefined?{greetingMenuRevision:{$exists:false}}:{greetingMenuRevision:c.greetingMenuRevision};}
  async setGreetingLimit(id:string,value:unknown){
    const rid=this.oid(id);if(!await this.restaurants.exists({_id:rid}))throw new NotFoundException('Loja não encontrada.');
    let limit:number;try{limit=validateGreetingLimit(value);}catch(error){throw new BadRequestException((error as Error).message);}
    await this.connections.updateOne({restaurantId:rid},{$set:{greetingMenuLimit:limit},$inc:{greetingMenuRevision:1},$setOnInsert:{restaurantId:rid,enabled:false}},{upsert:true,setDefaultsOnInsert:false});
    return this.greetingConfig(await this.connections.findOne({restaurantId:rid}).lean());
  }
  async uploadGreetingFile(id:string,file:GreetingUpload){
    const rid=this.oid(id);const c=await this.connections.findOne({restaurantId:rid}).lean();if(!c?.verifiedAt)throw new BadRequestException('Conecte o WhatsApp primeiro.');
    const menus=listGreetingMenus(c);let menu:UploadedGreetingMenu;
    try{menu=validateGreetingUpload(file,randomUUID().replace(/-/g,''));ensureGreetingCapacity(menus,greetingLimit(c.greetingMenuLimit),menu);}catch(error){throw new BadRequestException((error as Error).message);}
    const result=await this.connections.updateOne({_id:c._id,restaurantId:rid,...this.greetingRevision(c)},{$set:{greetingMenus:[...menus,menu],[`greetingMenuBlobs.${menu.fileId}`]:file.buffer.toString('base64')},$inc:{greetingMenuRevision:1}});
    if(!result.modifiedCount)throw new ConflictException('Configuração alterada. Atualize a página e tente novamente.');
    return this.greetingConfig(await this.connections.findOne({restaurantId:rid}).lean());
  }
  async removeGreetingFile(id:string,fileId:string){
    const rid=this.oid(id);if(!/^(?:legacy|[a-f0-9]{32})$/.test(fileId))throw new BadRequestException('Arquivo inválido.');
    const c=await this.connections.findOne({restaurantId:rid}).lean();if(!c)throw new NotFoundException('Loja não encontrada.');
    const menus=listGreetingMenus(c);if(!menus.some(m=>attachmentId(m)===fileId))throw new NotFoundException('Arquivo não encontrado.');
    const result=await this.connections.updateOne({_id:c._id,restaurantId:rid,...this.greetingRevision(c)},{$set:{greetingMenus:menus.filter(m=>attachmentId(m)!==fileId),...(fileId==='legacy'?{greetingMenuType:'none',greetingMenuUrl:''}:{})},$inc:{greetingMenuRevision:1},...(fileId==='legacy'?{}:{$unset:{[`greetingMenuBlobs.${fileId}`]:1}})});
    if(!result.modifiedCount)throw new ConflictException('Configuração alterada. Atualize a página e tente novamente.');
    return this.greetingConfig(await this.connections.findOne({restaurantId:rid}).lean());
  }
  private async uploadGreetingToMeta(connection:any,menu:UploadedGreetingMenu,token:string){
    // Recheck tenant/number/current quota and file membership before accessing private bytes.
    const current=await this.connections.findOne({_id:connection._id,restaurantId:connection.restaurantId,phoneNumberId:connection.phoneNumberId}).select('+greetingMenuBlobs').lean();
    if(!current?.enabled||!activeGreetingMenus(current).some(m=>sameAttachment(m,menu)))throw new BadRequestException('Cardápio alterado ou desativado.');
    const encoded=current.greetingMenuBlobs?.[menu.fileId];if(typeof encoded!=='string')throw new BadRequestException('Arquivo não encontrado.');
    const bytes=Buffer.from(encoded,'base64');if(bytes.length!==menu.size)throw new BadRequestException('Arquivo inválido.');
    const body=new FormData();body.set('messaging_product','whatsapp');body.set('type',menu.mime);body.set('file',new Blob([new Uint8Array(bytes)],{type:menu.mime}),menu.name);
    let response:Response;try{response=await fetch(`https://graph.facebook.com/${process.env.WHATSAPP_GRAPH_VERSION}/${connection.phoneNumberId}/media`,{method:'POST',headers:{Authorization:`Bearer ${token}`},body,signal:AbortSignal.timeout(20000),redirect:'error'});}catch{throw new BadRequestException('Não foi possível carregar o cardápio na Meta.');}
    const result=await response.json().catch(()=>({})) as {id?:unknown};if(!response.ok||typeof result.id!=='string'||!/^\d{1,40}$/.test(result.id))throw new BadRequestException('A Meta recusou o arquivo de cardápio.');return result.id;
  }
  async getSettings(id: string) {
    const rid = this.oid(id); const [c, store] = await Promise.all([this.connections.findOne({ restaurantId: rid }).lean(), this.restaurants.findById(rid).lean()]);
    if (!store) throw new NotFoundException('Loja não encontrada.');
    return { ...this.publicConnection(c), serverReady: this.readiness().ready, aiEnabled: await this.ai.enabled(rid), aiReady: this.ai.ready(), aiOrderPilot: this.ai.orderPilot(), menuUrl: this.menuUrl(store.slug) };
  }
  private menuUrl(slug: string) { return publicMenuUrl(slug); }
  async updateSettings(id: string, input: { enabled?: boolean; greeting?: string; deliveryText?: string; handoffText?: string; greetingMenuType?: GreetingMenuType; greetingMenuUrl?: string }) {
    const rid = this.oid(id); const c = await this.connections.findOne({ restaurantId: rid }).lean();
    if (!c) throw new BadRequestException('Solicite a conexão do número ao administrador.');
    if (input.enabled) { this.ensureReady(); if (!c.verifiedAt || !c.phoneNumberId) throw new BadRequestException('Conecte um número primeiro.'); }
    const next: Record<string,unknown> = {...input};
    if(input.greetingMenuType!==undefined||input.greetingMenuUrl!==undefined){
      if(Array.isArray(c.greetingMenus))throw new ConflictException('Atualize a página para gerenciar os arquivos do cardápio.');
      try { const menu=parseGreetingMenu(input.greetingMenuType??c.greetingMenuType??'none',input.greetingMenuUrl??c.greetingMenuUrl); next.greetingMenuType=menu?.type||'none';next.greetingMenuUrl=menu?.url||''; }
      catch(error){throw new BadRequestException(error instanceof Error?error.message:'Cardápio inválido.');}
    }
    if (input.greeting !== undefined || input.deliveryText !== undefined || input.handoffText !== undefined) {
      const defaults = messageTemplates(c);
      Object.assign(next, {messageStyleVersion:MESSAGE_STYLE_VERSION, greeting:shortMessage(input.greeting ?? defaults.greeting,DEFAULT_MESSAGES.greeting), deliveryText:shortMessage(input.deliveryText ?? defaults.deliveryText,DEFAULT_MESSAGES.deliveryText), handoffText:shortMessage(input.handoffText ?? defaults.handoffText,DEFAULT_MESSAGES.handoffText)});
    }
    const legacyEdit=input.greetingMenuType!==undefined||input.greetingMenuUrl!==undefined;
    const result=await this.connections.updateOne({restaurantId:rid,...(legacyEdit?this.greetingRevision(c):{})},{$set:next,...(legacyEdit?{$inc:{greetingMenuRevision:1}}:{})});
    if(legacyEdit&&!result.matchedCount)throw new ConflictException('Configuração alterada. Atualize a página.');return this.getSettings(id);
  }
  async aiPreview(id:string,text:string,input:unknown,simulation?:Record<string,unknown>){const rid=this.oid(id);const store=await this.restaurants.findById(rid).lean();if(!store)throw new NotFoundException('Loja não encontrada.');return this.ai.preview(rid,text,input,store,this.menuUrl(store.slug),simulation);}
  async salesStats(id:string){return this.ai.salesStats(this.oid(id));}
  async aiBudget(id:string){const rid=this.oid(id);if(!await this.restaurants.exists({_id:rid}))throw new NotFoundException('Loja não encontrada.');return this.ai.budget(rid);}
  async aiBudgetUpdate(id:string,input:unknown){const rid=this.oid(id);if(!await this.restaurants.exists({_id:rid}))throw new NotFoundException('Loja não encontrada.');return this.ai.setBudget(rid,input);}
  async recoveryCandidates(id:string){const rid=this.oid(id);if(!(await this.ai.config(rid)).sales)return [];return this.ai.recoveryCandidates(rid);}
  async aiProducts(id:string){return this.ai.preferencesProducts(this.oid(id));}
  async aiPreferences(id:string){const rid=this.oid(id);if(!await this.restaurants.exists({_id:rid}))throw new NotFoundException('Loja não encontrada.');return this.ai.config(rid);}
  async aiPreferencesUpdate(id:string,input:unknown){const rid=this.oid(id);if(!await this.restaurants.exists({_id:rid}))throw new NotFoundException('Loja não encontrada.');return this.ai.setPreferences(rid,input);}
  async aiFeaturesUpdate(id:string,input:unknown){const rid=this.oid(id);if(!await this.restaurants.exists({_id:rid}))throw new NotFoundException('Loja não encontrada.');return this.ai.setFeatures(rid,input);}
  async aiDiagnose() { return this.ai.diagnose(); }
  async aiAudioDiagnose() { return this.ai.diagnoseAudio(); }
  async aiStats() { return { model: process.env.WHATSAPP_AI_MODEL || null, ready: this.ai.ready(), orderPilot: this.ai.orderPilot(), rows: await this.ai.stats() }; }
  async adminStores() {
    const [stores, connections] = await Promise.all([this.restaurants.find().select('name slug blocked').sort({ name: 1 }).lean(), this.connections.find().lean()]);
    const map = new Map(connections.map(c => [c.restaurantId.toString(), c]));
    return { ...this.readiness(), stores: stores.map(s => ({ restaurantId: s._id.toString(), name: s.name, blocked: s.blocked, ...this.publicConnection(map.get(s._id.toString())) })) };
  }
  private async graph(path: string, token: string, body?: unknown) {
    let response: Response;
    try {
      response = await fetch(`https://graph.facebook.com/${process.env.WHATSAPP_GRAPH_VERSION}/${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(12000) });
    } catch { throw new ServiceUnavailableException('Sem confirmação da Meta. Verifique a conversa antes de reenviar.'); }
    if(body && path.endsWith('/messages') && response.status>=500){
      await response.body?.cancel();
      throw new ServiceUnavailableException('A Meta não confirmou o envio. Confira a conversa antes de reenviar.');
    }
    const data = await response.json().catch(() => ({})) as any;
    if(!data || typeof data!=='object')throw new ServiceUnavailableException('Resposta da Meta sem confirmação.');
    if (!response.ok || data.error) {
      const reason = `Meta recusou a operação (código ${Number(data.error?.code) || response.status}). Verifique token, permissões e número no painel da Meta.`;
      if (isExplicitRecipientRejection(response.status, data.error?.code)) throw new MetaRecipientNotAllowedException(reason);
      // Retry only explicit quota rejections. A timeout/uncertain transport stays for reconciliation.
      if(response.status===429||[130429,131048,131056].includes(Number(data.error?.code)))throw new MetaRateLimitException('Limite temporário da Meta; envio preservado na fila.',retryAfterMilliseconds(response.headers.get('retry-after')));
      throw new BadRequestException(reason);
    }
    return data;
  }
  async connect(id: string, input: { phoneNumberId: string; accessToken: string }) {
    this.ensureReady(); const rid = this.oid(id);
    if (!await this.restaurants.exists({ _id: rid })) throw new NotFoundException('Loja não encontrada.');
    const existing = await this.connections.findOne({ restaurantId: rid }).lean();
    if (existing?.leaseUntil && new Date(existing.leaseUntil).getTime() > Date.now()) throw new ConflictException('Conexão ocupada. Tente novamente em instantes.');
    if (existing?.phoneNumberId && existing.phoneNumberId !== input.phoneNumberId) throw new ConflictException('Desconecte o número atual antes de trocar.');
    const meta = await this.graph(`${input.phoneNumberId}?fields=id,display_phone_number`, input.accessToken);
    if (meta.id !== input.phoneNumberId || !meta.display_phone_number) throw new BadRequestException('Número não validado pela Meta.');
    try {
      await this.connections.findOneAndUpdate({ restaurantId: rid, $and: [{ $or: [{ phoneNumberId: input.phoneNumberId }, { phoneNumberId: { $exists: false } }] }, { $or: [{ leaseUntil: { $lte: new Date() } }, { leaseUntil: { $exists: false } }] }] }, { $set: { phoneNumberId: input.phoneNumberId, displayPhone: meta.display_phone_number, encryptedToken: encryptToken(input.accessToken, process.env.WHATSAPP_ENCRYPTION_KEY!), verifiedAt: new Date(), connectionSource: 'manual', lastError: '' }, $setOnInsert: { restaurantId: rid, enabled: false } }, { upsert: true, runValidators: true });
    } catch (error: any) { if (error.code === 11000) throw new ConflictException('Este número já está vinculado a outra loja.'); throw error; }
    return this.getSettings(id);
  }
  async disconnect(id: string) {
    const rid = this.oid(id);
    const c = await this.connections.findOneAndUpdate({ restaurantId: rid, $or: [{ leaseUntil: { $lte: new Date() } }, { leaseUntil: { $exists: false } }] }, { $set: { enabled: false }, $unset: { phoneNumberId: 1, displayPhone: 1, encryptedToken: 1, verifiedAt: 1, wabaId: 1, coexistence: 1, connectionSource: 1 } });
    if (!c) throw new ConflictException('Conexão ocupada ou inexistente. Tente novamente em alguns segundos.');
    await this.messages.updateMany({ restaurantId: rid, status: 'pending' }, { $set: { status: 'cancelled', ...messageRetention('cancelled'), error: 'Número desconectado.' } });
    return { disconnected: true };
  }
  async inbox(id: string) { return this.conversations.find({ restaurantId: this.oid(id) }).sort({ updatedAt: -1 }).limit(100).lean(); }
  async pendingHandoffs(id: string) {
    const rid = this.oid(id);
    const connection = await this.connections.findOne({restaurantId:rid}).select('phoneNumberId verifiedAt').lean();
    if (!connection?.phoneNumberId || !connection.verifiedAt) return [];
    return this.conversations.find({restaurantId:rid,phoneNumberId:connection.phoneNumberId,human:true,optedOut:false,sessionClosedAt:{$exists:false},handoffRequestedAt:{$exists:true},lastIncomingAt:{$gte:new Date(Date.now()-86400000)}}).select('_id handoffRequestedAt').sort({handoffRequestedAt:-1}).limit(100).lean();
  }
  async conversation(id: string, cid: string) {
    const c = await this.conversations.findOne({ _id: this.oid(cid), restaurantId: this.oid(id) }).lean();
    if (!c) throw new NotFoundException('Conversa não encontrada.'); return c;
  }
  // A lease arbitrates between authenticated operators, never between stores.
  // Expiration permits another operator to take over, without waking the bot.
  private operatorFilter(operatorId?: string) {
    return { $or: [
      { human: false }, { operatorId: { $exists: false } }, { operatorUntil: { $lte: new Date() } },
      ...(operatorId ? [{ operatorId }] : []),
    ] };
  }
  private reserveOperator(operatorId?: string) {
    return operatorId ? { operatorId, operatorUntil: new Date(Date.now() + 15 * 60_000) } : {};
  }
  async history(id: string, cid: string, actorId?: string, since?: string) {
    // Capture the cursor before reads to avoid losing updates made in-flight.
    const cursor = whatsappHistoryCursor();
    const row = await this.conversations.findOne({ _id: this.oid(cid), restaurantId: this.oid(id) })
      .select('+operatorId +operatorUntil').lean();
    if (!row) throw new NotFoundException('Conversa não encontrada.');
    const { operatorId, operatorUntil, ...conversation } = row;
    const reserved = !!(row.human && operatorId && operatorUntil && operatorUntil > new Date());
    const assignedElsewhere = reserved && operatorId !== actorId;
    const needsOperator = row.human && !reserved && !row.optedOut && !row.sessionClosedAt;
    const common = {conversation, assignedElsewhere, needsOperator,
      canReply: !assignedElsewhere && withinWindow(row.lastIncomingAt) && !row.optedOut && !row.sessionClosedAt, cursor};
    const scope = {restaurantId:row.restaurantId, conversationId:row._id};
    const after = whatsappHistorySince(since);
    if(after){
      // Includes status changes to old messages; too many changes get a full snapshot.
      const changes = await this.messages.find({...scope, updatedAt:{$gte:after}})
        .sort({updatedAt:-1,_id:-1}).limit(101).lean();
      if(changes.length<=100)return {...common, incremental:true, messages:changes.reverse()};
    }
    const messages = await this.messages.find(scope).sort({ createdAt: -1, _id: -1 }).limit(100).lean();
    return {...common, incremental:false, messages:messages.reverse()};
  }
  async mode(id: string, cid: string, human: boolean, actorId?: string) {
    const c = await this.conversation(id, cid);
    if(c.sessionClosedAt)throw new BadRequestException('Atendimento encerrado. Aguarde uma nova mensagem do cliente.');
    const result = await this.conversations.updateOne({
      _id: c._id, restaurantId: c.restaurantId, sessionClosedAt: { $exists: false }, ...this.operatorFilter(actorId),
    }, {
      $set: { human, ...(human ? this.reserveOperator(actorId) : { automationResumedAt: new Date() }) },
      $inc: { automationRevision: 1 },
      $unset: { handoffRequestedAt: 1, audioPromptKey: 1, ...(!human && { operatorId: 1, operatorUntil: 1 }) },
    });
    if (!result.modifiedCount) throw new ConflictException('Outro atendente assumiu a conversa ou a sessão foi encerrada. Atualize o atendimento.');
    return { human };
  }
  async reply(id: string, cid: string, text: string, requestId: string, actorId?: string) {
    this.ensureReady();
    const rid=this.oid(id),conversationId=this.oid(cid),body=text.trim(),key=`manual:${rid}:${requestId}`;
    if(!body)throw new BadRequestException('Digite uma mensagem.');
    const replay=(row:any)=>{
      if(!row)return false;
      if(String(row.restaurantId)!==String(rid)||String(row.conversationId)!==String(conversationId)||row.direction!=='OUT'||row.source!=='MANUAL'||row.text!==body)
        throw new ConflictException('Esta solicitação já foi usada para outra mensagem. Atualize a conversa antes de enviar.');
      return true;
    };
    // A retry acknowledges the original accepted operation, including after a later resume.
    if(replay(await this.messages.findOne({key}).lean()))return {queued:true};
    try{
      await this.messages.db.transaction(async session=>{
        if(replay(await this.messages.findOne({key}).session(session).lean()))return;
        const c=await this.conversations.findOne({_id:conversationId,restaurantId:rid}).session(session).lean();
        if(!c)throw new NotFoundException('Conversa não encontrada.');
        if(c.sessionClosedAt)throw new BadRequestException('Atendimento encerrado. Aguarde uma nova mensagem do cliente.');
        if(!withinWindow(c.lastIncomingAt))throw new BadRequestException('Janela de 24 horas encerrada. Aguarde nova mensagem do cliente.');
        if(c.optedOut)throw new BadRequestException('Cliente pausou as mensagens. Aguarde ele enviar MENU.');
        const connection=await this.connections.findOne({restaurantId:rid,phoneNumberId:c.phoneNumberId}).session(session).lean();
        if(!connection?.verifiedAt)throw new BadRequestException('Esta conversa não pertence ao número atualmente conectado.');
        // The output and takeover commit together. A failed write cannot pause the bot alone.
        await this.messages.create([{restaurantId:c.restaurantId,conversationId:c._id,key,direction:'OUT',text:body,status:'pending',source:'MANUAL'}],{session});
        const changed=await this.conversations.updateOne({_id:conversationId,restaurantId:rid,sessionClosedAt:{$exists:false},...this.operatorFilter(actorId)},
          {$set:{human:true,...this.reserveOperator(actorId)},$inc:{automationRevision:1},$unset:{handoffRequestedAt:1,audioPromptKey:1}},{session});
        if(!changed.matchedCount&&!changed.modifiedCount)throw new ConflictException('Outro atendente assumiu a conversa ou a sessão mudou. Atualize antes de enviar.');
      },{readPreference:'primary',readConcern:{level:'snapshot'},writeConcern:{w:'majority',j:true,wtimeoutMS:10_000}});
    }catch(error){
      // A concurrent insert can finish first; it is a replay only if its payload is identical.
      if((error as {code?:unknown})?.code!==11000||!replay(await this.messages.findOne({key}).lean()))throw error;
    }
    this.wakeQueue();
    return { queued: true };
  }
  async receive(payload: any) {
    const receivedAt=Date.now();
    if (payload?.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) return;
    for (const entry of payload.entry) for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (!change || typeof change !== 'object') continue;
      if (!['messages', 'smb_message_echoes'].includes(change.field)) continue;
      const value = change.value; const phoneNumberId = value?.metadata?.phone_number_id;
      if (typeof phoneNumberId !== 'string') continue;
      const connection = await this.connections.findOne({ phoneNumberId }).lean();
      if (!connection?.verifiedAt || (connection.wabaId && connection.wabaId !== entry.id)) continue;
      if (change.field === 'smb_message_echoes') {
        // The signed Meta event and verified phone binding identify coexistence traffic,
        // including numbers connected manually. Never route echoes through the bot.
        await this.receiveEchoes(connection, value);
        continue;
      }
      for (const status of Array.isArray(value.statuses) ? value.statuses : []) {
        if (typeof status?.id !== 'string' || !['sent','delivered','read','failed'].includes(status.status)) continue;
        const previous = status.status === 'read' ? ['sending','sent','delivered','unknown'] : status.status === 'delivered' ? ['sending','sent','unknown'] : status.status === 'sent' ? ['sending','unknown'] : ['sending','sent','unknown'];
        const error = `Falha de entrega Meta (${Number(status.errors?.[0]?.code) || 'sem código'}).`;
        const failed = status.status === 'failed';
        const outbound = { restaurantId: connection.restaurantId, direction: 'OUT' };
        await this.messages.updateOne({ ...outbound, metaId: status.id, status: { $in: previous } }, failed
          ? { $set: { status: 'failed', error }, $unset: { retentionExpiresAt: 1 } }
          : { $set: { status: status.status, ...messageRetention(status.status) }, $unset: { error: 1 } });
        if (failed) {
          await this.messages.updateOne({ ...outbound, acceptedTextParts: status.id, status: { $in: ['pending','sending','sent','delivered','read','unknown'] } }, { $set: { status: 'failed', error },$unset:{retentionExpiresAt:1} });
        }
      }
      for (const message of Array.isArray(value.messages) ? value.messages : []) {
        if (typeof message?.id !== 'string' || !message.id || message.id.length > 500 || !/^\d{8,15}$/.test(message.from || '')) continue;
        const at = new Date(Number(message.timestamp) * 1000);
        if (!withinWindow(at) || !Number.isFinite(at.getTime())) continue;
        const audio = message.type === 'audio';
        const mediaId = audio && connection.enabled && audioConfig().ready && typeof message.audio?.id==='string' && /^\d{1,40}$/.test(message.audio.id) ? message.audio.id : undefined;
        const location = incomingLocation(message);
        const text = (location?.text || (audio ? '[Áudio recebido]' : message.type === 'text' ? message.text?.body : message.interactive?.button_reply?.id || message.interactive?.list_reply?.id)) || '[Mensagem não textual: consulte o atendimento humano]';
        if (typeof text !== 'string') continue;
        let c;
        const filter = { restaurantId: connection.restaurantId, phoneNumberId, customerPhone: message.from };
        try { c = await this.conversations.findOneAndUpdate(filter, { $setOnInsert: filter }, { upsert: true, returnDocument: 'after' }); }
        catch (error: any) { if (error.code !== 11000) throw error; c = await this.conversations.findOne(filter); }
        if (!c) throw new ServiceUnavailableException();
        const command=normalize(text).replace(/[!?.,]+$/g,'').trim();
        // The legacy shortcut 4 may be a quantity, address or option. Resolve it
        // in queue order against the actual prompt, never cancel an earlier turn.
        const controlIntent=['sair','parar','stop'].includes(command)?'stop':command!=='4'&&wantsHuman(text)?'handoff':privacyCommand(text)==='FORGET'?'forget':undefined;
        const key = `in:${phoneNumberId}:${message.id}`;
        try { await this.messages.create({ restaurantId: connection.restaurantId, conversationId: c._id, key, direction: 'IN', text: text.slice(0,4000), metaId: message.id, sentAt: at, status: 'pending', ...(controlIntent?{controlIntent}:{}), ...(location?.incomingKind?{incomingKind:location.incomingKind}:message.type==='text'?{incomingKind:'text'}:text.startsWith('[Mensagem não textual')?{incomingKind:'non_text'}:{}), ...(audio?{mediaKind:'audio',mediaId}:{}) }); }
        catch (error: any) {
          if (error.code !== 11000) throw error;
          whatsappMetrics.increment('duplicate_incoming');
          // An inbox insert may have committed immediately before a crash.
          // Recover the preview from the original row, never from a replay.
          const saved = await this.messages.findOne({
            key, restaurantId: connection.restaurantId, conversationId: c._id, direction: 'IN',
          }).select('sentAt text').lean();
          if (saved?.sentAt) await this.conversations.updateOne({
            _id: c._id, restaurantId: connection.restaurantId,
            $or: [{ lastIncomingAt: { $lt: saved.sentAt } }, { lastIncomingAt: { $exists: false } }],
          }, { $set: { lastIncomingAt: saved.sentAt, lastText: saved.text.slice(0, 300) } });
          continue;
        }
        whatsappMetrics.increment('incoming');
        const name = (Array.isArray(value.contacts) ? value.contacts : []).find((item: any) => item?.wa_id === message.from)?.profile?.name;
        // An old webhook may refresh neither the visible preview nor the profile of a later message.
        await this.conversations.updateOne({ _id: c._id, $or:[{lastIncomingAt:{$lte:at}},{lastIncomingAt:{$exists:false}}] }, { $max: { lastIncomingAt: at }, $set: { lastText: text.slice(0,300), ...(typeof name === 'string' ? { customerName: name.slice(0,100) } : {}) } });
        await this.connections.updateOne({ _id: connection._id }, { $set: { lastReceivedAt: new Date() } });
      }
    }
    this.wakeQueue();
    whatsappMetrics.observe('webhook',Date.now()-receivedAt);
  }
  private async receiveEchoes(connection: any, value: any) {
    for (const echo of Array.isArray(value.message_echoes) ? value.message_echoes : []) {
      if (typeof echo?.id !== 'string' || !echo.id || echo.id.length > 500 || !/^\d{8,15}$/.test(echo.to || '')) continue;
      const at = new Date(Number(echo.timestamp) * 1000);
      if (!Number.isFinite(at.getTime()) || !withinWindow(at)) continue;
      const text = echo.type === 'text' && typeof echo.text?.body === 'string' ? echo.text.body : '[Mensagem enviada pelo WhatsApp Business]';
      const filter = { restaurantId: connection.restaurantId, phoneNumberId: connection.phoneNumberId, customerPhone: echo.to };
      let c;
      try { c = await this.conversations.findOneAndUpdate(filter, { $setOnInsert: filter }, { upsert: true, returnDocument: 'after' }).select('+automationRevision').lean(); }
      catch (error: any) { if (error.code !== 11000) throw error; c = await this.conversations.findOne(filter).select('+automationRevision').lean(); }
      if (!c) continue;
      const key = `echo:${connection.phoneNumberId}:${echo.id}`;
      try {
        await this.messages.updateOne({ key }, { $setOnInsert: { restaurantId: connection.restaurantId, conversationId: c._id, key, direction: 'OUT', text: text.slice(0,4000), status: 'sent', ...messageRetention('sent'), source: 'MANUAL', metaId: echo.id, sentAt: at,sourceAutomationRevision:c.automationRevision??0 } }, { upsert: true });
      } catch (error: any) { if (error.code !== 11000) throw error; }
      const recorded=await this.messages.findOne({key,restaurantId:connection.restaurantId,conversationId:c._id}).select('+echoAppliedAt +sourceAutomationRevision').lean();
      if(!recorded)throw new ServiceUnavailableException('Eco de atendimento aguardando persistência.');
      if(recorded.echoAppliedAt)continue;
      const revision=recorded.sourceAutomationRevision??0;
      const revisionFilter=revision===0?{$or:[{automationRevision:0},{automationRevision:{$exists:false}}]}:{automationRevision:revision};
      // The checkpoint and epoch increment share one conversation write. If the worker crashes
      // before echoAppliedAt, redelivery cannot apply the same takeover twice or undo a later resume.
      await this.conversations.updateOne({ _id:c._id,restaurantId:connection.restaurantId,sessionClosedAt:{$exists:false},lastHumanEchoKey:{$ne:key},$and:[revisionFilter,{$or:[{automationResumedAt:{$exists:false}},{automationResumedAt:{$lte:new Date(+at+999)}}]}] }, { $set: { human:true,lastHumanEchoKey:key,lastText:text.slice(0,300) },$inc:{automationRevision:1}, $unset: { handoffRequestedAt:1,audioPromptKey:1 } });
      await this.messages.updateOne({_id:recorded._id,restaurantId:connection.restaurantId,echoAppliedAt:{$exists:false}},{$set:{echoAppliedAt:new Date()}},{timestamps:false});
    }
  }
  private sessionDue(now=Date.now()){
    return {sessionClosedAt:{$exists:false},lastIncomingAt:{$exists:true},$and:[{$or:[{sessionCheckedAt:{$exists:false}},{sessionCheckedAt:{$lte:new Date(now-60000)}}]},{$or:[{'activeOrderKeys.0':{$exists:true}},{lastIncomingAt:{$lte:new Date(now-SESSION_IDLE_MS)}},{sessionCheckedAt:{$exists:false}}]}]};
  }
  private async sweepSessions(rid:Types.ObjectId){
    const now=Date.now();
    const candidates=await this.conversations.find({restaurantId:rid,...this.sessionDue(now)}).select('+aiDraft').sort({sessionCheckedAt:1,_id:1}).limit(10).lean();
    for(const c of candidates){
      const filter={_id:c._id,restaurantId:rid,sessionClosedAt:{$exists:false},lastIncomingAt:c.lastIncomingAt,'aiDraft.pendingKey':{$exists:false}};
      const draft=c.aiDraft as any;
      // Do not close a confirmation in flight or discard a message queued for delivery.
      if(draft?.pendingKey||await this.messages.exists({restaurantId:rid,conversationId:c._id,status:{$in:['pending','sending']}})){await this.conversations.updateOne({_id:c._id,restaurantId:rid},{$set:{sessionCheckedAt:new Date(now)}},{timestamps:false});continue;}
      const orders=await this.ai.linkedOrders(c);
      const hasDraft=!!(draft?.items?.length||draft?.pendingRequest||draft?.stage);
      const reason=closeReason({lastIncomingAt:c.lastIncomingAt,activeOrders:orders,hasDraft,pendingConfirmation:false},now);
      if(reason){const closed=await this.conversations.updateOne(filter,{$set:{sessionClosedAt:new Date(now),sessionClosedReason:reason,sessionCheckedAt:new Date(now),human:false},$unset:{operatorId:1,operatorUntil:1,aiDraft:1,aiTurnMemory:1,handoffRequestedAt:1,activeOrderKeys:1,audioPromptKey:1}});
        if(closed.modifiedCount&&reason==='INACTIVITY'&&!orders.length&&draft?.items?.length&&c.sessionStartedAt){try{await this.messages.updateOne({restaurantId:rid,conversationId:c._id,direction:'IN',aiSessionStartedAt:c.sessionStartedAt,aiMilestones:'CART'},{$addToSet:{aiMilestones:'ABANDONED'}});}catch{this.logger.warn('IA: falha ao registrar abandono');}}
      }
      else{await this.conversations.updateOne(filter,{$set:{sessionCheckedAt:new Date(now)}},{timestamps:false});}
    }
  }
  async tick(waitForBatch=true,refillActive=true) {
    if (queueEnabled()) return this.tickParallel(waitForBatch,refillActive);
    return this.tickLegacy();
  }
  private async tickParallel(waitForBatch:boolean,refillActive:boolean) {
    const capacity=queueEnabled()?queueLimit(process.env.WHATSAPP_QUEUE_TENANTS,12,12):1;
    if(this.stopping||!this.readiness().ready)return;
    // A durable arrival can use an idle lane without acquiring a second tenant lease.
    // The periodic tick also sees arrivals accepted by another application process.
    // A slot freed by an unrelated store doesn't make deferred conversations ready.
    if(refillActive) for(const refill of this.activeTenantRefills.values())refill();
    if(this.busy||this.activeTenants.size>=capacity)return;
    this.busy=true;
    let endScan!:()=>void;
    this.scheduling=new Promise(resolve=>{endScan=resolve;});
    const launched:Promise<void>[]=[];
    try{
      if(Date.now()>=this.nextSendingSweep){
        await this.messages.updateMany({direction:'OUT',status:'sending',updatedAt:{$lt:new Date(Date.now()-90000)}},{$set:{status:'unknown',error:'Envio interrompido; confirme no WhatsApp antes de reenviar.'}});
        this.nextSendingSweep=Date.now()+2000;
      }
      const ids=await this.messages.distinct('restaurantId',{status:'pending'});
      const sweep=Date.now()>=this.nextSessionSweep;
      const sweepIds=sweep?await this.conversations.distinct('restaurantId',this.sessionDue()):[];
      if(sweep)this.nextSessionSweep=Date.now()+30000;
      const tenants=Array.from(new Map([...ids,...sweepIds].map(id=>[String(id),id])).values()).sort((a,b)=>String(a).localeCompare(String(b)));
      const available=capacity-this.activeTenants.size;
      const selected=rotateQueue(tenants,this.queueCursor,tenants.length).filter(rid=>!this.activeTenants.has(String(rid))).slice(0,Math.max(0,available));
      if(selected.length){const last=tenants.findIndex(rid=>String(rid)===String(selected.at(-1)));this.queueCursor=(last+1)%tenants.length;}
      if(this.stopping)return;
      const due=new Set(sweepIds.map(String));
      for(const rid of selected){
        const id=String(rid);
        let madeProgress=false;
        // A slow store keeps only its own slot. The next timer tick may fill other slots.
        const job=Promise.resolve().then(()=>this.processTenant(rid,due.has(id))).then(progress=>{madeProgress=progress===true;}).catch(()=>{this.logger.warn('WhatsApp: falha na fila de estabelecimento.');}).finally(()=>{this.activeTenants.delete(id);if(madeProgress)this.wakeQueue(25,false);});
        this.activeTenants.set(id,job);launched.push(job);
      }
    }finally{this.busy=false;endScan();this.scheduling=undefined;}
    if(waitForBatch)await Promise.all(launched);
  }
  private async processTenant(rid:Types.ObjectId,sweep:boolean):Promise<boolean|undefined>{
    const owner=randomUUID();
    let deadline=Date.now()+queueLeaseMs;
    const storedConnection=await this.connections.findOneAndUpdate({restaurantId:rid,phoneNumberId:{$exists:true},verifiedAt:{$exists:true},$or:[{leaseUntil:{$lte:new Date()}},{leaseUntil:{$exists:false}}]},{$set:{leaseUntil:new Date(deadline),leaseOwner:owner}},{returnDocument:'after'}).select('+encryptedToken').lean();
    if(!storedConnection)return;
    const connection:any={...storedConnection};
    let lost=false,renewing=false;
    let madeProgress=false;
    const activeTurns=new Map<string,Types.ObjectId>();
    const valid=()=>!lost&&!this.stopping&&Date.now()<deadline;
    connection._queueLease={owner,valid,expires:()=>new Date(deadline),activeTurns};
    let renewal:Promise<void>=Promise.resolve();
    const timer=setInterval(()=>{
      if(lost||renewing)return;
      renewing=true;
      renewal=(async()=>{try{
        const renewedDeadline=Date.now()+queueLeaseMs;
        const result=await this.connections.updateOne({_id:connection._id,leaseOwner:owner,leaseUntil:{$gt:new Date()}},{$set:{leaseUntil:new Date(renewedDeadline)}},{timestamps:false});
        if(!result.matchedCount)lost=true;
        else {
          deadline=renewedDeadline;
          await Promise.all([...activeTurns].map(async([turnOwner,cid])=>{
            const extended=await this.conversations.updateOne({_id:cid,restaurantId:rid,aiTurnOwner:turnOwner,aiTurnExpiresAt:{$gt:new Date()}},{$set:{aiTurnExpiresAt:new Date(deadline)}},{timestamps:false});
            if(!extended.matchedCount&&activeTurns.has(turnOwner))lost=true;
          }));
        }
      }catch{lost=true;this.logger.warn('WhatsApp: não foi possível renovar a reserva da fila.');}finally{renewing=false;}})();
    },queueHeartbeatMs);timer.unref();
    try{
      if(sweep)await this.sweepSessions(rid);
      // Oldest pending conversation first; one head per conversation, not one message per store.
      const limit=queueEnabled()?queueLimit(process.env.WHATSAPP_QUEUE_CONVERSATIONS,4,8):1;
      const pageSize=limit*4;
      const running=new Map<string,{cid:Types.ObjectId;job:Promise<void>}>();
      const deferred=new Map<string,Types.ObjectId>();
      const original=new Set<string>();
      let available:Types.ObjectId[]=[];
      let rescan=true,version=0,generation=0;
      let wake:undefined|(()=>void);
      const signal=()=>{version++;const resolve=wake;wake=undefined;resolve?.();};
      const refill=()=>{generation++;deferred.clear();rescan=true;signal();};
      const fetchPage=async()=>{
        const excluded=[...running.values()].map(row=>row.cid).concat([...deferred.values()]);
        const now=new Date();
        const heads=await this.messages.aggregate<{_id:Types.ObjectId}>([
          {$match:{restaurantId:rid,status:'pending',...(excluded.length?{conversationId:{$nin:excluded}}:{})}},
          {$sort:{createdAt:1,_id:1}},
          {$group:{_id:'$conversationId',first:{$first:'$createdAt'},retryAt:{$first:'$turnRetryAt'},control:{$max:'$controlIntent'},
            manualReady:{$max:{$cond:[{$and:[{$eq:['$direction','OUT']},{$eq:['$source','MANUAL']},{$lte:[{$ifNull:['$turnRetryAt',new Date(0)]},now]}]},1,0]}}}},
          {$match:{$or:[{retryAt:null},{retryAt:{$lte:now}},{control:{$in:['stop','handoff','forget']}},{manualReady:1}]}},
          {$sort:{first:1,_id:1}},{$limit:pageSize}
        ]);
        return heads.map(head=>head._id).filter(cid=>!running.has(String(cid))&&!deferred.has(String(cid)));
      };
      this.activeTenantRefills.set(String(rid),refill);
      try{
        available=await fetchPage();
        for(const cid of available)original.add(String(cid));
        // This initial cohort is finite. New arrivals may fill free lanes while it runs,
        // but cannot extend the reservation after its last original conversation finishes.
        while(valid()&&original.size){
          const observed=version;
          while(available.length&&running.size<limit&&valid()&&original.size){
            const cid=available.shift()!,id=String(cid);
            if(running.has(id)||deferred.has(id))continue;
            const admittedAt=generation;
            const job=Promise.resolve().then(async()=>{
              let awaitingWake=false;
              try{
                for(let i=0;i<4&&valid();i++){
                  const progress = await this.processConversation(connection,cid,valid);
                  if(!progress){awaitingWake=true;break;}
                  madeProgress=true;
                  // A new durable arrival can still wake the queue while the slot is released.
                  if(progress==='sent-last-pending')break;
                }
              }catch{awaitingWake=true;this.logger.warn('WhatsApp: falha na fila de conversa.');}
              finally{
                // Debounce/backoff must wait for a new wake, not spin in another page.
                if(awaitingWake&&generation===admittedAt)deferred.set(id,cid);
                running.delete(id);original.delete(id);rescan=true;signal();
              }
            });
            running.set(id,{cid,job});
          }
          if(!original.size||!valid())break;
          if(!available.length&&running.size<limit&&rescan){
            rescan=false;available=await fetchPage();
            continue;
          }
          if(!running.size)break;
          if(version!==observed)continue;
          await new Promise<void>(resolve=>{wake=resolve;});
        }
      }finally{
        if(this.activeTenantRefills.get(String(rid))===refill)this.activeTenantRefills.delete(String(rid));
        await Promise.allSettled([...running.values()].map(row=>row.job));
      }
    }finally{
      clearInterval(timer);await renewal;
      // A stale worker can never release another worker's reservation.
      await this.connections.updateOne({_id:connection._id,leaseOwner:owner},{$unset:{leaseUntil:1,leaseOwner:1}});
    }
    return madeProgress;
  }
  private async processConversation(connection:any,cid:Types.ObjectId,leaseValid:()=>boolean=()=>true){
    const scope={restaurantId:connection.restaurantId,conversationId:cid,status:'pending'};
    // Read the priority heads together, using the conversation's pending index.
    // The oldest branch returns a second row only to detect more pending work.
    const [heads] = await this.messages.aggregate<QueueHeads>([
      { $match: scope },
      { $sort: { createdAt: 1, _id: 1 } },
      { $facet: {
        oldest: [{ $limit: 2 }],
        urgentInput: [{ $match: { direction: 'IN', controlIntent: { $in: ['stop', 'handoff', 'forget'] } } }, { $limit: 1 }],
        urgentReply: [{ $match: { direction: 'OUT', controlReply: { $in: ['stop', 'handoff'] } } }, { $limit: 1 }],
        manual: [{ $match: { direction: 'OUT', source: 'MANUAL' } }, { $limit: 1 }],
        outgoing: [{ $match: { direction: 'OUT' } }, { $limit: 1 }],
      } },
    ]);
    const oldest = heads?.oldest[0];
    if(!oldest)return;
    // An interrupted input must finish its journal/control effects first. Otherwise send queued
    // replies before interpreting later inbound messages, even if those arrived during the AI call.
    const control=oldest.direction==='IN'&&(oldest.controlIntent||(wantsHuman(oldest.text)&&!choiceNumbers(oldest.text))||['sair','parar','stop','menu','inicio'].includes(normalize(oldest.text).replace(/[!?.,]+$/g,'').trim())||privacyCommand(oldest.text)==='FORGET');
    // An operator takeover may reply while an interrupted input waits for recovery.
    // Keep manual FIFO and its own provider backoff; revocations still take precedence.
    const manual = !control && oldest.source !== 'MANUAL' ? heads.manual[0] : undefined;
    const message = heads.urgentInput[0] ?? heads.urgentReply[0] ?? manual ??
      (oldest.direction === 'IN' && (oldest.turnStartedAt || control) ? oldest : heads.outgoing[0] ?? oldest);
    if(message.turnRetryAt&&new Date(message.turnRetryAt).getTime()>Date.now())return;
    if(!leaseValid())return;
    let turnOwner:string|undefined;
    const processingStarted=Date.now();
    try{
      if(connection._queueLease&&message.direction==='IN'){
        turnOwner=randomUUID();
        const reserved=await this.conversations.updateOne({_id:cid,restaurantId:connection.restaurantId,$or:[{aiTurnExpiresAt:{$lte:new Date()}},{aiTurnExpiresAt:{$exists:false}}]},{$set:{aiTurnOwner:turnOwner,aiTurnExpiresAt:connection._queueLease.expires()}},{timestamps:false});
        if(!reserved.matchedCount&&!reserved.modifiedCount){turnOwner=undefined;return;}
        connection._queueLease.activeTurns.set(turnOwner,cid);
        message.aiTurnOwner=turnOwner;
      }
      if(message.direction==='IN'&&message.turnStartedAt){await this.recoverTurn(connection,message);return true;}
      const turn=await this.prepareBurst(connection,message);if(!turn||!leaseValid())return;
      if(turn.direction==='IN'){
        whatsappMetrics.observe('queue_wait',Math.max(0,Date.now()-new Date(turn.createdAt).getTime()));
        const start=new Date();
        const claim=await this.messages.updateOne({...scope,_id:turn._id,turnStartedAt:{$exists:false}},{$set:{turnStartedAt:start}});
        if(!claim.modifiedCount)return;
        turn.turnStartedAt=start;
        message.turnStartedAt=start;
      }
      if(!leaseValid())return;
      const outcome = await this.process(connection,{...turn,...(turnOwner?{aiTurnOwner:turnOwner}:{})});
      if(turn.direction==='IN')whatsappMetrics.increment('processed');
      if(turn.direction==='IN'){
        const completed=await this.messages.updateOne({restaurantId:connection.restaurantId,conversationId:cid,_id:turn._id,status:{$ne:'pending'}},{$unset:{turnReply:1,turnRetryAt:1,mediaId:1}},{timestamps:false});
        if((completed.matchedCount||completed.modifiedCount)&&turn.batchMemberKeys?.length)await this.messages.updateMany({restaurantId:connection.restaurantId,conversationId:cid,batchedInto:turn.key,status:'received'},{$set:messageRetention('received')},{timestamps:false});
      }
      return outcome==='sent'&&heads.oldest.length===1?'sent-last-pending':true;
    }catch(error){
      if(!await this.ownsQueueTurn(connection,cid,turnOwner)){whatsappMetrics.increment('stale_turn');return;}
      if(error instanceof AiTurnSupersededError||(error as Error)?.name==='AiTurnSupersededError'){
        whatsappMetrics.increment('stale_turn');
        // An expired owner cannot complete the journal or overwrite another worker's recovery.
        if(message.direction==='IN'&&leaseValid())await this.messages.updateOne({...scope,_id:message._id},{$set:{status:'received',...messageRetention('received'),error:'automatic_turn_superseded'},$unset:{turnRetryAt:1,turnReply:1,mediaId:1}});
        return true;
      }
      const reason=error instanceof BadRequestException||error instanceof ServiceUnavailableException?error.message:'Erro interno ao processar mensagem. Contate o administrador.';
      // The input journal may already exist even if its write acknowledgement was lost.
      // Do not mark it failed or retry the business operation blindly.
      if(message.direction==='IN'){
        if(!message.turnStartedAt&&error instanceof BadRequestException){
          const failed=await this.messages.updateOne({...scope,_id:message._id,turnStartedAt:{$exists:false}},{$set:{status:'failed',error:reason}});
          if(failed.modifiedCount&&Array.isArray(message.batchMemberKeys)&&message.batchMemberKeys.length<MAX_BURST_MESSAGES)await this.messages.updateMany({...scope,direction:'IN',key:{$in:message.batchMemberKeys},turnStartedAt:{$exists:false}},{$set:{status:'failed',error:'Agrupamento inválido; confira a conversa.'}});
        }else {
          const attempts=(message.turnAttempts||0)+1;
          if(attempts>=queueMaxAttempts){
            const current=await this.conversations.findOne({_id:cid,restaurantId:connection.restaurantId,
              ...(turnOwner?{aiTurnOwner:turnOwner,aiTurnExpiresAt:{$gt:new Date()}}:{})}).select('+automationRevision').lean();
            if(!current||!leaseValid())return;
            const revision=current.automationRevision??0;
            whatsappMetrics.increment('dead_letter');
            await this.messages.updateOne({...scope,_id:message._id},{$set:{status:'failed',turnAttempts:attempts,error:'Recuperação esgotada; equipe deve conferir o atendimento.'},$unset:{turnRetryAt:1,retentionExpiresAt:1}},{timestamps:false});
            await this.conversations.updateOne({...this.handoffWriteFilter(connection,current,message,revision),human:{$ne:true}},
              {$set:{human:true,handoffRequestedAt:new Date(),automationRevision:revision+1}});
          }else {whatsappMetrics.increment('retry');await this.messages.updateOne({...scope,_id:message._id},{$set:{turnAttempts:attempts,turnRetryAt:new Date(Date.now()+queueRetryDelay(attempts)),error:reason}},{timestamps:false});}
        }
      }else{
        await this.recordSendFailure(connection,message,error,reason);
      }
      await this.connections.updateOne({_id:connection._id},{$set:{lastError:reason}});
    }finally{
      whatsappMetrics.observe('turn',Date.now()-processingStarted);
      if(turnOwner){
        connection._queueLease.activeTurns.delete(turnOwner);
        await this.conversations.updateOne({_id:cid,restaurantId:connection.restaurantId,aiTurnOwner:turnOwner},{$unset:{aiTurnOwner:1,aiTurnExpiresAt:1}},{timestamps:false});
      }
    }
  }
  private async recordSendFailure(connection:any,message:any,error:unknown,reason:string){
    const attempts=(message.sendAttempts||0)+1;
    const retry=error instanceof MetaRateLimitException&&attempts<queueMaxAttempts;
    whatsappMetrics.increment(retry?'retry':'failed');
    await this.messages.updateOne({_id:message._id,restaurantId:connection.restaurantId,status:{$in:['pending','sending']}},{$set:{status:retry?'pending':error instanceof ServiceUnavailableException?'unknown':'failed',sendAttempts:attempts,error:reason,...(retry?{turnRetryAt:new Date(Date.now()+queueRetryDelay(attempts,(error as MetaRateLimitException).retryAfterMs))}:{})},$unset:{retentionExpiresAt:1,...(!retry?{turnRetryAt:1}:{})}},{timestamps:false});
  }
  private sameAutomationRevision(message:any,conversation:any){return (message.sourceAutomationRevision??0)===(conversation.automationRevision??0);}
  private async ownsQueueTurn(connection:any,cid:Types.ObjectId,turnOwner?:string){
    if(!connection._queueLease)return true;
    if(!connection._queueLease.valid())return false;
    const [bound,owned]=await Promise.all([
      this.connections.exists({_id:connection._id,restaurantId:connection.restaurantId,leaseOwner:connection._queueLease.owner,leaseUntil:{$gt:new Date()}}),
      turnOwner?this.conversations.exists({_id:cid,restaurantId:connection.restaurantId,aiTurnOwner:turnOwner,aiTurnExpiresAt:{$gt:new Date()}}):Promise.resolve(true),
    ]);
    return !!bound&&!!owned;
  }
  private handoffWriteFilter(connection:any,c:any,message:any,revision=message.sourceAutomationRevision??c.automationRevision??0){
    const epoch=revision===0?{automationRevision:{$in:[0,null]}}:{automationRevision:revision};
    const received=message.createdAt?new Date(message.createdAt):undefined;
    // A delayed control, audio fallback or recovery cannot undo a later operator resume.
    // The epoch also fences a resume that races the outbound journal write.
    return {_id:c._id,restaurantId:connection.restaurantId,optedOut:{$ne:true},sessionClosedAt:{$exists:false},
      ...(message.aiTurnOwner?{aiTurnOwner:message.aiTurnOwner,aiTurnExpiresAt:{$gt:new Date()}}:{}),
      $and:[epoch,...(received&&Number.isFinite(+received)?[{$or:[{automationResumedAt:{$exists:false}},{automationResumedAt:{$lt:received}}]}]:[])]};
  }
  private async applyHandoff(connection:any,c:any,message:any,revision=message.sourceAutomationRevision??c.automationRevision??0){
    if(!await this.ownsQueueTurn(connection,c._id,message.aiTurnOwner))throw new AiTurnSupersededError();
    const result=await this.conversations.updateOne(this.handoffWriteFilter(connection,c,message,revision),{$set:{human:true,handoffRequestedAt:new Date()}});
    if(!result.matchedCount&&!result.modifiedCount){
      if(!await this.ownsQueueTurn(connection,c._id,message.aiTurnOwner))throw new AiTurnSupersededError();
      await this.messages.updateOne({restaurantId:connection.restaurantId,conversationId:c._id,key:`bot:${message.key}`,status:'pending',controlReply:'handoff'},
        {$set:{status:'cancelled',...messageRetention('cancelled'),error:'Encaminhamento automático invalidado pelo estado atual do atendimento.'}});
    }
  }
  private guardedConversation(connection:any,c:any,message:any){
    if(!message.aiTurnOwner)return c;
    const owner=message.aiTurnOwner,revision=c.automationRevision??0;
    const guarded={...c,aiTurnOwner:owner,aiStateRevision:c.aiStateRevision??0,automationRevision:revision,aiReceivedAt:message.createdAt};
    guarded.aiAssertActive=async()=>{
      if(!connection._queueLease?.valid())throw new AiTurnSupersededError();
      const revisionFilter=revision===0?{$or:[{automationRevision:0},{automationRevision:{$exists:false}}]}:{automationRevision:revision};
      const [live,bound,control]=await Promise.all([
        this.conversations.findOne({_id:c._id,restaurantId:connection.restaurantId,aiTurnOwner:owner,aiTurnExpiresAt:{$gt:new Date()},...revisionFilter}).select('human optedOut sessionClosedAt').lean(),
        this.connections.exists({_id:connection._id,restaurantId:connection.restaurantId,phoneNumberId:connection.phoneNumberId,enabled:true,leaseOwner:connection._queueLease.owner,leaseUntil:{$gt:new Date()}}),
        this.messages.exists({restaurantId:connection.restaurantId,conversationId:c._id,direction:'IN',status:'pending',key:{$ne:message.key},controlIntent:{$in:['stop','handoff','forget']},createdAt:{$gte:message.createdAt||new Date(0)}}),
      ]);
      if(!live||live.human||live.optedOut||live.sessionClosedAt||!bound||control)throw new AiTurnSupersededError();
    };
    guarded.aiAssertCheckoutActive=async()=>{
      await guarded.aiAssertActive();
      // A newer message may change consent. Defer the irreversible step until that input is interpreted.
      if(await this.messages.exists({restaurantId:connection.restaurantId,conversationId:c._id,direction:'IN',status:'pending',key:{$ne:message.key},createdAt:{$gte:message.createdAt||new Date(0)}}))throw new AiTurnSupersededError();
    };
    return guarded;
  }
  /** Revalidate immediately before the external send; an accepted HTTP request cannot be recalled. */
  private async canSend(connection:any,message:any):Promise<boolean>{
    if(!connection._queueLease)return true;
    if(!connection._queueLease.valid())throw new AiTurnSupersededError();
    const automated=message.key.startsWith('bot:')||!!message.greetingMenuParentKey;
    const [live,bound,control]=await Promise.all([
      this.conversations.findOne({_id:message.conversationId,restaurantId:connection.restaurantId}).select('phoneNumberId human optedOut +automationRevision').lean(),
      this.connections.exists({_id:connection._id,restaurantId:connection.restaurantId,phoneNumberId:connection.phoneNumberId,verifiedAt:{$exists:true},leaseOwner:connection._queueLease.owner,leaseUntil:{$gt:new Date()},...(automated?{enabled:true}:{})}),
      this.messages.exists({restaurantId:connection.restaurantId,conversationId:message.conversationId,direction:'IN',status:'pending',controlIntent:{$in:automated?['stop','handoff','forget']:['stop']}}),
    ]);
    const invalid=!live||!bound||control||live.phoneNumberId!==connection.phoneNumberId||(live.optedOut&&message.controlReply!=='stop')||(automated&&live.human&&!message.controlReply)||(automated&&!this.sameAutomationRevision(message,live));
    if(invalid){await this.messages.updateOne({_id:message._id,restaurantId:connection.restaurantId,status:{$in:['pending','sending']}},{$set:{status:'cancelled',...messageRetention('cancelled'),error:'Resposta automática invalidada pelo estado atual do atendimento.'}});return false;}
    return true;
  }
  // The journal is written before materializing the outbound row. It is not a transaction with
  // aiDraft: the earlier crash window is deliberately quarantined instead of replayed.
  private async queueTurnReply(message:any,payload:Record<string,unknown> & Pick<WhatsappMessage, 'key' | 'restaurantId' | 'conversationId'>){
    if(message.sourceAutomationRevision!==undefined)payload={...payload,sourceAutomationRevision:message.sourceAutomationRevision};
    if(message.createdAt)payload={...payload,sourceReceivedAt:new Date(message.createdAt)};
    if(message.turnStartedAt){
      const result=await this.messages.updateOne({_id:message._id,restaurantId:payload.restaurantId,conversationId:payload.conversationId,direction:'IN',status:'pending',turnStartedAt:message.turnStartedAt},{$set:{turnReply:payload}});
      if(!result.matchedCount&&!result.modifiedCount)throw new ServiceUnavailableException('Registro de resposta interrompido.');
    }
    await this.messages.updateOne({key:payload.key},{$setOnInsert:payload},{upsert:true});
  }
  private async recoverTurn(connection:any,message:any){
    const scope={restaurantId:connection.restaurantId,conversationId:message.conversationId};
    if(withinWindow(message.sentAt))await this.conversations.updateOne({_id:message.conversationId,restaurantId:connection.restaurantId},{$max:{lastIncomingAt:message.sentAt}},{timestamps:false});
    let c:any=await this.conversations.findOne({_id:message.conversationId,restaurantId:connection.restaurantId}).select('+aiTurnOwner +aiTurnExpiresAt +aiStateRevision +automationRevision').lean();
    const store=await this.restaurants.findById(connection.restaurantId).lean();
    const done=async()=>{await this.messages.updateOne({...scope,_id:message._id,status:'pending'},{$set:{status:'received',...messageRetention('received')},$unset:{turnRetryAt:1,error:1,turnReply:1,mediaId:1}});if(message.batchMemberKeys?.length)await this.messages.updateMany({...scope,batchedInto:message.key,status:'received'},{$set:messageRetention('received')},{timestamps:false});};
    if(!c||!store||store.blocked||c.phoneNumberId!==connection.phoneNumberId||!withinWindow(c.lastIncomingAt)||!withinWindow(message.sentAt)){await done();return;}
    const key=`bot:${message.key}`;
    let existing=await this.messages.findOne({...scope,key,direction:'OUT'}).select('+sourceAutomationRevision').lean();
    const journal=message.turnReply;
    if(existing&&!this.sameAutomationRevision(existing,c)||journal&&!this.sameAutomationRevision(journal,c)){await done();return;}
    const validJournal=journal&&journal.key===key&&String(journal.restaurantId)===String(scope.restaurantId)&&String(journal.conversationId)===String(scope.conversationId)&&journal.direction==='OUT'&&journal.status==='pending'&&typeof journal.text==='string'&&this.sameAutomationRevision(journal,c);
    const command=normalize(message.text).replace(/[!?.,]+$/g,'').trim();
    const stop=['sair','parar','stop'].includes(command);
    const forget=privacyCommand(message.text)==='FORGET';
    const resume=['menu','inicio'].includes(command);
    const handoff=message.controlIntent==='handoff'||(wantsHuman(message.text)&&(command!=='4'||!await this.ai.expectsNumber(c)));
    // Resume is an idempotent control operation, not a replay of a purchase.
    // Never override a human takeover during recovery; the customer can send MENU again.
    if(resume&&connection.enabled&&c.optedOut&&!c.human&&!c.sessionClosedAt){
      await this.conversations.updateOne({_id:c._id,restaurantId:scope.restaurantId,human:{$ne:true},optedOut:true,sessionClosedAt:{$exists:false}},{$set:{optedOut:false},$unset:{handoffRequestedAt:1,audioPromptKey:1}});
      c=await this.conversations.findOne({_id:message.conversationId,restaurantId:connection.restaurantId}).select('+aiTurnOwner +aiTurnExpiresAt +aiStateRevision +automationRevision').lean();
      if(!c){await done();return;}
    }
    if(forget)await this.conversations.updateOne({_id:c._id,restaurantId:scope.restaurantId},{$set:{memoryForgotAt:new Date()},$unset:{memoryAllowedAt:1,aiTurnMemory:1}});
    if(!existing&&connection.enabled&&(!c.human||stop)&&(!c.optedOut||stop)&&!c.sessionClosedAt){
      c=this.guardedConversation(connection,c,message);
      if(!stop&&!forget&&!resume&&!handoff&&c.aiAssertActive)await c.aiAssertActive();
      const orderReply=!validJournal&&!stop&&!forget&&!resume&&!handoff?await this.ai.recoverInterruptedOrder(c,message.key):null;
      const payload=validJournal?{...journal,...scope,key}: {...scope,key,direction:'OUT',text:stop?'Atendimento automático pausado. Envie MENU para retomar.':resume?'Atendimento automático retomado. Como posso ajudar?':handoff?messageTemplates(connection).handoffText:orderReply?.text||interruptedTurnText,status:'pending',source:handoff?'RULE':orderReply?.source||'FALLBACK',controlReply:stop?'stop':handoff?'handoff':'',sourceAutomationRevision:c.automationRevision??0,...(message.createdAt?{sourceReceivedAt:new Date(message.createdAt)}:{})};
      await this.messages.updateOne({key},{$setOnInsert:payload},{upsert:true});
      existing=await this.messages.findOne({...scope,key,direction:'OUT'}).select('+sourceAutomationRevision').lean();
    }
    if(stop||existing?.controlReply==='stop'&&this.sameAutomationRevision(existing,c))await this.conversations.updateOne({_id:c._id,restaurantId:scope.restaurantId},{$set:{optedOut:true},$unset:{handoffRequestedAt:1,aiTurnMemory:1}});
    else if(existing?.controlReply==='handoff'&&this.sameAutomationRevision(existing,c)&&connection.enabled&&!c.optedOut)await this.applyHandoff(connection,c,message,existing.sourceAutomationRevision??0);
    await done();
  }
  private async tickLegacy() {
    // Compatibility flag keeps serial scheduling, without bypassing journals, leases and recovery.
    return this.tickParallel(true,true);
  }
  // Called only while holding the existing restaurant lease. Persist membership on the oldest
  // message before consuming any member. A restart resumes that exact turn, not a new batch.
  private async prepareBurst(connection:any,message:any):Promise<any|null>{
    const scope={restaurantId:connection.restaurantId,conversationId:message.conversationId};
    if(message.batchedInto){
      // A partially consumed member must never become a second AI request.
      await this.messages.updateOne({...scope,_id:message._id,status:'pending'},{$set:{status:'received'}});return null;
    }
    let keys:string[]|undefined=message.batchMemberKeys;
    if(!keys?.length){
      const window=burstWindow(process.env.WHATSAPP_AI_BURST_MS);
      if(!window||!connection.enabled||!burstText(message)||!withinWindow(message.sentAt))return message;
      const c=await this.conversations.findOne({_id:message.conversationId,restaurantId:connection.restaurantId}).select('+aiDraft').lean();
      if(!c||c.human||c.optedOut||c.sessionClosedAt||c.phoneNumberId!==connection.phoneNumberId||!burstStage(c.aiDraft)||!await this.ai.enabled(connection.restaurantId))return message;
      const rows=await this.messages.find({...scope,status:'pending'}).select('+batchedInto +turnStartedAt').sort({createdAt:1,_id:1}).limit(MAX_BURST_MESSAGES+1).lean();
      if(rows[0]?.key!==message.key)return message;
      const plan=selectBurst(rows,window,Date.now());if(plan.wait){const last=new Date(plan.rows.at(-1)?.createdAt as any).getTime();const first=new Date(plan.rows[0]?.createdAt as any).getTime();this.wakeQueue(Math.max(25,Math.min(window-(Date.now()-last),4500-(Date.now()-first))));return null;}
      if(plan.rows.length<2)return message;
      keys=plan.rows.slice(1).map(r=>r.key);
      const claim=await this.messages.updateOne({...scope,_id:message._id,status:'pending',batchMemberKeys:{$exists:false}},{$set:{batchMemberKeys:keys}});
      if(!claim.modifiedCount)return null;
      message.batchMemberKeys=keys;
    }
    if(!Array.isArray(keys)||keys.length>=MAX_BURST_MESSAGES||new Set(keys).size!==keys.length||keys.includes(message.key))throw new BadRequestException('Agrupamento de mensagens inválido. Consulte a conversa.');
    const found=await this.messages.find({...scope,key:{$in:keys},direction:'IN'}).select('+batchedInto').lean();
    const members=keys.map(key=>found.find(r=>r.key===key));
    if(members.some(r=>!r||!(r.status==='pending'&&!r.batchedInto||r.status==='received'&&r.batchedInto===message.key)))throw new BadRequestException('Agrupamento incompleto. Confira as mensagens antes de continuar.');
    // Original text and Meta IDs remain intact in the chat history. Members are consumed
    // before the anchor so a crash cannot replay them as independent purchases.
    for(const member of members){if(member!.status==='received')continue;const marked=await this.messages.updateOne({...scope,_id:member!._id,status:'pending',batchedInto:{$exists:false}},{$set:{status:'received',batchedInto:message.key}});if(!marked.modifiedCount)throw new BadRequestException('Agrupamento em conferência. Consulte a conversa.');}
    const all=[message,...members];const text=joinBurst(all);
    return {...message,text,fragments:all.map(r=>r.text),sentAt:members.at(-1)!.sentAt};
  }
  private async readAudio(connection:any,c:any,message:any):Promise<string|undefined>{
    const scope={_id:message._id,restaurantId:connection.restaurantId,conversationId:c._id,direction:'IN'};
    const audioSettings=audioConfig();
    let code=audioSettings.code||'missing_media_id';
    if(connection.enabled&&!c.human&&!c.optedOut&&audioSettings.ready&&message.mediaId){
      try{
        const result=await this.ai.transcribeAudio(this.guardedConversation(connection,c,message),message.key,()=>{
          const token=decryptToken(connection.encryptedToken,process.env.WHATSAPP_ENCRYPTION_KEY!);
          return downloadVoice(message.mediaId,connection.phoneNumberId,process.env.WHATSAPP_GRAPH_VERSION!,token);
        });
        const saved=await this.messages.updateOne({...scope,status:'pending'},{
          $set:{text:result.text,audioSeconds:result.seconds,transcriptionStatus:'TRANSCRIBED'},
          $unset:{mediaId:1,error:1},
        });
        if(!saved.matchedCount&&!saved.modifiedCount)throw new AiTurnSupersededError();
        return result.text;
      }catch(error){
        if((error as Error)?.name==='AiTurnSupersededError')throw error;
        const failure=safeVoiceError(error);code=failure.code;
        if(!['audio_disabled','audio_quota','invalid_transcript','audio_too_long','audio_too_large'].includes(code))
          this.logger.warn('WhatsApp: falha de áudio '+code+(failure.reason?' reason='+failure.reason:''));
      }
    }else if(audioSettings.ready&&!message.mediaId&&connection.enabled&&!c.human&&!c.optedOut){
      this.logger.warn('WhatsApp: áudio recebido sem mediaId válido.');
    }
    await this.messages.updateOne(scope,{$set:{transcriptionStatus:'UNAVAILABLE',error:code},$unset:{mediaId:1}});
    if(connection.enabled&&!c.human&&!c.optedOut){
      const reply=audioPolicy(c.audioPromptKey,message.key);
      if(!reply.human){
        if(code==='invalid_transcript')reply.text='Não consegui entender o áudio com segurança. Pode repetir mais devagar ou escrever? Mantive seu pedido como estava.';
        else if(code==='audio_too_long'||code==='audio_too_large')reply.text='Pode enviar um áudio menor, de até '+audioConfig().maxSeconds+' segundos e 4 MB, ou escrever a mensagem?';
        else if(code!=='audio_text_only'&&code!=='audio_disabled')reply.text=voiceRecoveryMessage(code);
        await this.conversations.updateOne({_id:c._id,restaurantId:connection.restaurantId,human:{$ne:true},optedOut:{$ne:true}},{$set:{audioPromptKey:message.key}});
      }
      const live=await this.conversations.findOne({_id:c._id,restaurantId:connection.restaurantId}).lean();
      if(live&&!live.human&&!live.optedOut){
        await this.queueTurnReply(message,{restaurantId:connection.restaurantId,conversationId:c._id,key:'bot:'+message.key,direction:'OUT',text:reply.text,source:'RULE',controlReply:reply.human?'handoff':'',status:'pending'});
        if(reply.human)await this.applyHandoff(connection,c,message);
      }
    }
    await this.messages.updateOne(scope,{$set:{status:'received',...messageRetention('received')}});
    return undefined;
  }
  private async process(connection: any, message: any) {
    if(connection._queueLease&&!connection._queueLease.valid())throw new AiTurnSupersededError();
    const conversationScope = { _id: message.conversationId, restaurantId: connection.restaurantId };
    const conversationFields = '+audioPromptKey +aiTurnOwner +aiTurnExpiresAt +aiStateRevision +automationRevision';
    const [initial, store] = await Promise.all([
      this.conversations.findOne(conversationScope).select(conversationFields).lean(),
      this.restaurants.findById(connection.restaurantId).lean(),
    ]);
    let c: any = initial;
    // Recover a missing inbox timestamp after a partial write. The normal
    // webhook path has already stored this timestamp or a more recent one.
    if (c && message.direction === 'IN' && message.sentAt &&
        (!c.lastIncomingAt || +new Date(c.lastIncomingAt) < +new Date(message.sentAt))) {
      c = await this.conversations.findOneAndUpdate(conversationScope, { $max: { lastIncomingAt: message.sentAt } },
        { returnDocument: 'after' }).select(conversationFields).lean();
    }
    if ((message.direction === 'IN' && !withinWindow(message.sentAt)) || !c || !store || store.blocked || c.phoneNumberId !== connection.phoneNumberId || !withinWindow(c.lastIncomingAt)) {
      await this.messages.updateOne({ _id: message._id }, { $set: { status: 'cancelled', ...messageRetention('cancelled'), error: 'Conversa indisponível, loja bloqueada ou janela encerrada.' } }); return;
    }
    if (message.direction === 'OUT') {
      // Media preparation can write follow-up rows or upload to Meta. A plain
      // text reply only needs the final ownership check just before sending.
      const hasGreetingMedia = message.greetingMenuParentKey ||
        (message.key.startsWith('bot:') && (message.greetingMenu || message.greetingMenus?.length));
      if(hasGreetingMedia&&!await this.canSend(connection,message))return;
      const arrivalMatch = /^rappidex-arrival:([a-f0-9]{24})$/i.exec(message.key || '');
      if (arrivalMatch) {
        // Do not reopen a bot session or send an obsolete notice after completion/cancellation.
        const order = this.orders && await this.orders.findOne({ _id: arrivalMatch[1], restaurantId: connection.restaurantId, fulfillment: 'DELIVERY', status: 'OUT_FOR_DELIVERY', rappidexStatus: { $in: ['CHEGOU_DESTINO','AGUARDANDO_CODIGO'] }, rappidexArrivalAt: { $gt: new Date(Date.now()-15*60000) } }).select('_id').lean();
        if (!connection.enabled || c.optedOut || !order) {
          await this.messages.updateOne({ _id: message._id }, { $set: { status: 'cancelled', ...messageRetention('cancelled'), error: 'Aviso de chegada indisponível ou desatualizado.' } }); return;
        }
      }
      if ((!arrivalMatch && c.sessionClosedAt) || (c.optedOut && message.controlReply !== 'stop') || ((message.key.startsWith('bot:') || message.greetingMenuParentKey) && (!connection.enabled || (c.human && !message.controlReply)))) { await this.messages.updateOne({ _id: message._id }, { $set: { status: 'cancelled', ...messageRetention('cancelled') } }); return; }
      // Media is its own durable outbound row. It is sent only after Meta accepted the greeting.
      const scope={restaurantId:connection.restaurantId,conversationId:c._id};
      const menus=activeGreetingMenus(connection);
      const attachment=message.greetingMenu as GreetingAttachment|undefined;
      const followupKeys:string[]=[];
      if(message.greetingMenuParentKey){
        const parent=await this.messages.findOne({...scope,key:message.greetingMenuParentKey,direction:'OUT'}).lean();
        if(!parent||!greetingDelivered(parent.status)||!attachment||!menus.some(m=>sameAttachment(m,attachment))){
          await this.messages.updateOne({_id:message._id},{$set:{status:'cancelled',...messageRetention('cancelled'),error:'Saudação não confirmada ou cardápio alterado.'}});return;
        }
      }else if(message.key.startsWith('bot:')){
        const snapshots:GreetingAttachment[]=Array.isArray(message.greetingMenus)?message.greetingMenus:attachment?[attachment]:[];
        for(const [index,item] of snapshots.entries()){
          if(!menus.some(m=>sameAttachment(m,item)))continue;
          const key=greetingMenuKey(message.key)+(index?`:${index}`:'');
          try{await this.messages.updateOne({...scope,key},{$setOnInsert:{...scope,key,direction:'OUT',text:isUploaded(item)?`📎 Cardápio: ${item.name}`:greetingMenuLabel(item),source:'RULE',status:'pending',greetingMenu:item,greetingMenuParentKey:message.key,...(message.sourceAutomationRevision!==undefined?{sourceAutomationRevision:message.sourceAutomationRevision}:{}),...(message.sourceReceivedAt?{sourceReceivedAt:message.sourceReceivedAt}:{})}},{upsert:true});followupKeys.push(key);}
          catch{this.logger.warn('WhatsApp: não foi possível enfileirar um arquivo do cardápio.');}
        }
      }
      const claim = await this.messages.updateOne({ _id: message._id, status: 'pending' }, { $set: { status: 'sending' } });
      if (!claim.modifiedCount) return;
      const token = decryptToken(connection.encryptedToken, process.env.WHATSAPP_ENCRYPTION_KEY!);
      const mediaPayload=message.greetingMenuParentKey&&attachment?(isUploaded(attachment)?uploadedGreetingPayload(attachment,await this.uploadGreetingToMeta(connection,attachment,token)):greetingMenuPayload(attachment)):undefined;
      const parts = !mediaPayload && message.text.length > whatsappTextLimit ? splitWhatsappText(message.text) : null;
      const partIndex = message.acceptedTextParts?.length ?? 0;
      const body = parts ? parts[partIndex] : message.text;
      if (!mediaPayload && !body) throw new BadRequestException('Parte da mensagem indisponível.');
      // Uploading a file can take seconds; a human may take over during that wait.
      if(!await this.canSend(connection,message))return;
      const sendStarted=Date.now();
      const data = await sendWithTestRecipientFallback(
        connection.phoneNumberId, c.customerPhone,
        testSenderIds(process.env.WHATSAPP_TEST_PHONE_NUMBER_IDS, process.env.WHATSAPP_TEST_BR_RECIPIENTS),
        (recipient) => this.graph(`${connection.phoneNumberId}/messages`, token, { messaging_product: 'whatsapp', recipient_type: 'individual', to: recipient, ...(mediaPayload || {type:'text',text:{preview_url:false,body}}) }),
        (error) => error instanceof MetaRecipientNotAllowedException,
        () => this.logger.log('WhatsApp: erro 131030; tentando uma vez o formato brasileiro alternativo no remetente de teste.'),
      );
      whatsappMetrics.observe('send',Date.now()-sendStarted);
      if (!data.messages?.[0]?.id) throw new ServiceUnavailableException('Meta não confirmou o identificador da mensagem.');
      const metaId = data.messages[0].id;
      if (parts && partIndex < parts.length - 1) {
        await this.messages.updateOne({ _id: message._id, status: 'sending' }, { $set: { status: 'pending' }, $push: { acceptedTextParts: metaId } });
        return;
      }
      const sent = await this.messages.updateOne({ _id: message._id, status: 'sending' }, { $set: { status: 'sent', ...messageRetention('sent'), metaId, sentAt: new Date() },$unset:{turnRetryAt:1,error:1} });
      if(sent.matchedCount||sent.modifiedCount)whatsappMetrics.increment('sent');
      if((sent.matchedCount||sent.modifiedCount)&&message.sourceReceivedAt)whatsappMetrics.observe('end_to_end',Math.max(0,Date.now()-new Date(message.sourceReceivedAt).getTime()));
      if (parts && sent.matchedCount === 0) return;
      await this.connections.updateOne({ _id: connection._id }, { $set: { lastError: '' } });
      const followupStart=Date.now();
      for(const followupKey of followupKeys){
        if(Date.now()-followupStart>25000)break;
        // Try immediately, preserving ordering; the durable pending row survives a restart.
        // A media failure must never relabel the already accepted greeting as failed.
        try {
          const child=await this.messages.findOne({...scope,key:followupKey,status:'pending'}).select('+greetingMenu +greetingMenus +greetingMenuParentKey +sourceAutomationRevision +sourceReceivedAt +sendAttempts').lean();
          if(child){try{await this.process(connection,child);}catch(error){
            const reason=error instanceof BadRequestException||error instanceof ServiceUnavailableException?error.message:'Não foi possível enviar o cardápio da saudação.';
            await this.recordSendFailure(connection,child,error,reason);
          }}
        }catch{this.logger.warn('WhatsApp: falha no envio do cardápio; consulte o histórico.');}
      }
      if ((sent.matchedCount || sent.modifiedCount) && followupKeys.length === 0) return 'sent';
      return;
    }
    if (await this.messages.exists({key:`bot:${message.key}`,restaurantId:connection.restaurantId})) {
      if(connection.enabled&&!c.human&&!c.optedOut){const queued=await this.messages.findOne({key:`bot:${message.key}`,restaurantId:connection.restaurantId,conversationId:c._id,controlReply:'handoff'}).select('+sourceAutomationRevision').lean();if(queued&&this.sameAutomationRevision(queued,c))await this.applyHandoff(connection,c,message,queued.sourceAutomationRevision??0);}
      await this.messages.updateOne({_id:message._id},{$set:{status:'received',...messageRetention('received')}}); return; }
    // Reopen only on a new customer message; explicit opt-out remains respected.
    const sentMs=new Date(message.sentAt).getTime();
    if(c.sessionClosedAt&&sentMs<Math.floor(new Date(c.sessionClosedAt).getTime()/1000)*1000){
      await this.messages.updateOne({_id:message._id},{$set:{status:'received',...messageRetention('received')}});return;
    }
    message.sourceAutomationRevision=c.automationRevision??0;
    const priorProcessed=new Date(c.lastProcessedIncomingAt).getTime();
    const incomingCommand=normalize(message.text).replace(/[!?.,]+$/g,'').trim();
    const safetyControl=['sair','parar','stop'].includes(incomingCommand)||(incomingCommand!=='4'&&wantsHuman(message.text))||privacyCommand(message.text)==='FORGET';
    if(Number.isFinite(priorProcessed)&&Math.floor(sentMs/1000)<Math.floor(priorProcessed/1000)&&!safetyControl){
      // Meta can deliver late webhooks. Replaying old changes over a newer cart is unsafe.
      // Keep the original text without expiry and surface the reconciliation to the staff.
      if(connection.enabled&&!c.human&&!c.optedOut&&!c.sessionClosedAt){
        await this.queueTurnReply(message,{restaurantId:connection.restaurantId,conversationId:c._id,key:`bot:${message.key}`,direction:'OUT',text:'Uma mensagem anterior chegou com atraso. Vou preservar seu pedido atual e encaminhar à equipe para conferir os detalhes.',source:'FALLBACK',controlReply:'handoff',status:'pending'});
        await this.applyHandoff(connection,c,message);
      }
      await this.messages.updateOne({_id:message._id,restaurantId:connection.restaurantId},{$set:{status:'failed',error:'out_of_order_requires_review'},$unset:{retentionExpiresAt:1}});return;
    }
    if(c.sessionClosedAt){
      await this.conversations.updateOne({_id:c._id,restaurantId:connection.restaurantId,sessionClosedAt:c.sessionClosedAt},{$set:{human:false,sessionStartedAt:new Date()},$unset:{operatorId:1,operatorUntil:1,sessionClosedAt:1,sessionClosedReason:1,aiTurnMemory:1,handoffRequestedAt:1,sessionCheckedAt:1,audioPromptKey:1}});
      c=await this.conversations.findOne({_id:c._id,restaurantId:connection.restaurantId}).select('+audioPromptKey +aiTurnOwner +aiTurnExpiresAt +aiStateRevision +automationRevision').lean();if(!c)return;
    }else if(!c.activeOrderKeys?.length&&isIdle(c.lastProcessedIncomingAt,sentMs)&&!(await this.ai.linkedOrders(c)).length){
      // Catch a new message after a gap even if the periodic sweep hasn't run yet.
      const reset=await this.conversations.updateOne({_id:c._id,restaurantId:connection.restaurantId,'aiDraft.pendingKey':{$exists:false}},{$set:{human:false,sessionStartedAt:new Date()},$unset:{operatorId:1,operatorUntil:1,aiDraft:1,aiTurnMemory:1,handoffRequestedAt:1,audioPromptKey:1}});
      if(reset.modifiedCount){c=await this.conversations.findOne({_id:c._id,restaurantId:connection.restaurantId}).select('+audioPromptKey +aiTurnOwner +aiTurnExpiresAt +aiStateRevision +automationRevision').lean();if(!c)return;}
    }
    if(!c.sessionStartedAt){const started=new Date();await this.conversations.updateOne({_id:c._id,restaurantId:connection.restaurantId,sessionStartedAt:{$exists:false}},{$set:{sessionStartedAt:started}},{timestamps:false});c={...c,sessionStartedAt:started};}
    await this.conversations.updateOne({_id:c._id,restaurantId:connection.restaurantId},{$max:{lastProcessedIncomingAt:message.sentAt}},{timestamps:false});
    if(message.mediaKind==='audio'){
      const text=await this.readAudio(connection,c,message);
      if(!text)return;
      message.text=text;
    }
    if(c.audioPromptKey&&(message.incomingKind==='text'||!message.text.startsWith('[')))await this.conversations.updateOne({_id:c._id,restaurantId:connection.restaurantId},{$unset:{audioPromptKey:1}});
    const command = normalize(message.text).replace(/[!?.,]+$/g,'').trim();
    // Revocation is honored even if the bot was disabled or a human took over. No automatic reply is forced in these cases.
    if(privacyCommand(message.text)==='FORGET')await this.conversations.updateOne({_id:c._id,restaurantId:connection.restaurantId},{$set:{memoryForgotAt:new Date()},$unset:{memoryAllowedAt:1,aiTurnMemory:1}});
    const resume = message.mediaKind!=='audio'&&['menu','inicio'].includes(command);
    const stop = ['sair','parar','stop'].includes(command);
    const eligible = connection.enabled && (resume || stop || (!c.human && !c.optedOut));
    if (resume && connection.enabled) {
      await this.conversations.updateOne({ _id: c._id }, { $set: { human: false, optedOut: false,automationResumedAt:new Date() },$inc:{automationRevision:1}, $unset: { operatorId:1,operatorUntil:1,handoffRequestedAt: 1, audioPromptKey: 1 } });
      c=await this.conversations.findOne({_id:c._id,restaurantId:connection.restaurantId}).select('+audioPromptKey +aiTurnOwner +aiTurnExpiresAt +aiStateRevision +automationRevision').lean();if(!c)return;
    }
    c=this.guardedConversation(connection,c,message);
    message.sourceAutomationRevision=c.automationRevision??0;
    if (eligible) {
      const setting = await this.settings.findOne({ restaurantId: connection.restaurantId }).lean();
      const botData = { name: store.name, customerName: c.customerName, menuUrl: this.menuUrl(store.slug), ...messageTemplates(connection), address: store.address, mapUrl: store.mapUrl, openingHours: setting?.openingHours || [], timezone: store.timezone, open: store.open, deliveryEnabled: setting?.deliveryEnabled === true, pickupEnabled: setting?.pickupEnabled !== false };
      const nonText = message.text.startsWith('[Mensagem não textual');
      let locationReply: string|undefined;
      if(message.incomingKind==='location_unavailable'||message.incomingKind==='unsupported'||(nonText&&!message.incomingKind)){
        const saved=await this.conversations.findOne({_id:c._id,restaurantId:connection.restaurantId}).select('+aiDraft').lean();
        locationReply=locationRecoveryReply(message,saved?.aiDraft);
      }
      const effectiveText = nonText ? 'atendente' : message.text;
      const fixed = botReply(effectiveText, botData);
      const menuRequest = requestedMenuKind(effectiveText);
      const numericCheckout = !!choiceNumbers(command) && await this.ai.expectsNumber(c);
      const confirming = !numericCheckout&&(orderAuthorization(effectiveText)||unifiedEnabled()&&contextualYes(effectiveText)||(!/[?？]/u.test(effectiveText)&&/^confirmar\s+[a-f0-9]{8}$/.test(command)))&&await this.ai.expectsConfirmation(c);
      const outboundScope={restaurantId:connection.restaurantId,conversationId:c._id,direction:'OUT'};
      const promptFields='key status sentAt createdAt +acceptedTextParts +relatedConfirmation';
      const latestPrompt = numericCheckout||confirming ? await this.messages.findOne({...outboundScope,key:{$regex:'^bot:'}}).sort({createdAt:-1,_id:-1}).select(promptFields).lean() : null;
      const expectedPrompt=confirming?await this.ai.confirmationPromptKey(c):undefined;
      const prompt=expectedPrompt&&latestPrompt?.relatedConfirmation===expectedPrompt
        ? await this.messages.findOne({...outboundScope,key:expectedPrompt}).select(promptFields).lean()
        : latestPrompt;
      const wrongPrompt=expectedPrompt===null||!!expectedPrompt&&prompt?.key!==expectedPrompt;
      const staleNumber = numericCheckout && (operationalCoreEnabled()&&!prompt || arrivedBeforePrompt(message,prompt,true));
      const staleConfirmation=confirming&&(operationalCoreEnabled()&&!prompt||arrivedBeforePrompt(message,prompt));
      const track = ['5','acompanhar pedido','status do pedido','onde esta meu pedido'].includes(command);
      let reply: {text:string;human?:boolean;optedOut?:boolean;source?:'AI'|'RULE'|'FALLBACK';sendGreetingMenu?:boolean;sendRequestedMenu?:boolean;relatedConfirmation?:string} = {...fixed,source:'RULE',sendGreetingMenu:isGreeting(effectiveText)};
      if(locationReply)reply={text:locationReply,source:'RULE'};
      else if(wrongPrompt&&(!staleConfirmation||operationalCoreEnabled()&&!prompt)){const review=await this.ai.respond(c,{...message,text:'resumo',aiSafetyReview:true},store,botData);reply=review?{...review,source:review.source||'RULE'}:{text:'Vamos revisar o pedido antes de enviar.',source:'RULE'};}
      else if (staleConfirmation) reply={text:'Recebi sua resposta antes de enviar a revisão do pedido. Confira a última mensagem e confirme novamente, por favor.',source:'RULE'};
      else if (staleNumber) reply = {text:'Só para não confundir as opções: responda à última pergunta pelo nome ou envie o número novamente. 😊',source:'RULE'};
      else if(menuRequest){
        // Explicit file requests reuse the same durable, tenant-scoped media queue as the greeting.
        // No model call or cart mutation is needed to deliver configured files.
        const files=activeGreetingMenus(connection);
        const sendFiles=menuRequest!=='digital'&&files.length>0;
        const text=menuRequest==='files'?(sendFiles?'Claro! 😊 Segue o cardápio em anexo.':`Ainda não temos um cardápio em arquivo cadastrado. Você pode consultar o digital:${menuHint(botData.menuUrl)}`):
          `Claro! 😊 Confira nosso cardápio:${menuHint(botData.menuUrl)}${sendFiles?' Vou enviar os arquivos por aqui também.':''}`;
        reply={text,source:'RULE',sendGreetingMenu:sendFiles};
      }
      else if (track && !numericCheckout && (command==='5' || process.env.WHATSAPP_AI_FIRST==='false' || !await this.ai.enabled(c.restaurantId))) reply = {text:await this.ai.track(c),source:'RULE'};
      else if (!(stop || (fixed.human && !numericCheckout) || message.text.startsWith('[Mensagem não textual'))) {
        try {
          // Only a standalone first greeting in this session may send the configured attachments.
          let aiInitialGreeting: boolean|undefined;
          if(isGreeting(effectiveText)){
            const prior=await this.messages.exists({restaurantId:connection.restaurantId,conversationId:c._id,direction:'OUT',key:{$regex:'^bot:'},createdAt:{$gte:c.sessionStartedAt},status:{$nin:['cancelled','failed']}});
            aiInitialGreeting=!prior;
          }
          const aiReply=await this.ai.respond(c,{...message,aiInitialGreeting},store,botData);if(c.aiAssertActive)await c.aiAssertActive();if(aiReply)reply={...aiReply,source:aiReply.source||'RULE'};
          if(aiInitialGreeting===false && !resume && !reply.human && !reply.optedOut){
            if(!aiReply || reply.sendGreetingMenu)reply={text:'Oi! Continuo por aqui. Como posso ajudar?',source:'RULE'};
          }
        }
        catch (error) {
          if((error as Error)?.name==='AiTurnSupersededError')throw error;
          // Never replay a failed turn: it may already have persisted a cart or an order.
          const code=(error as {code?:unknown}|null)?.code;
          const kind=error instanceof Error&&['Error','TypeError','ReferenceError','RangeError','ValidationError','CastError','MongoServerError','MongoNetworkError','MongoServerSelectionError','MongooseError','VersionError','TimeoutError','AbortError','BadRequestException','ServiceUnavailableException','AiRequestError','ProviderControlError'].includes(error.name)?error.name:'unknown';
          const safeCode=typeof code==='number'&&Number.isSafeInteger(code)?code:typeof code==='string'&&['ECONNRESET','ETIMEDOUT','ECONNREFUSED','EAI_AGAIN','ENOTFOUND'].includes(code)?code:undefined;
          const safeId=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{24}$/i.test(value)?value:'unknown';
          const stage=c.aiTurnDiagnostics?.stage;
          const safeStage=['configuration','catalog','choice','offer','memoryAddress','historyChoice','address','location','payment','change','name','fulfillment','confirm'].includes(stage)?stage:'unknown';
          this.logger.warn(`IA: falha interna no fluxo loja=${safeId(String(connection.restaurantId))} conversa=${safeId(String(c._id))} mensagem=${safeId(String(message._id))} etapa=${safeStage} tipo=${kind}${safeCode!==undefined?` codigo=${safeCode}`:''}`);
          // A journaled turn has a recovery-only path. Do not force a handoff or
          // re-run a business action merely because a dependency threw an exception.
          if(message.turnStartedAt)throw new ServiceUnavailableException('Atendimento interrompido; recuperação pendente.');
          // Legacy turns lack the durable journal; retain their conservative handoff.
          reply={text:'Vou encaminhar seu atendimento à equipe da loja para continuar por aqui.',human:true,source:'FALLBACK'};
        }
      }
      // Recheck after AI calls: a human takeover must suppress bot replies.
      const live = await this.conversations.findOne({ _id:c._id, restaurantId:connection.restaurantId }).lean();
      if (!live || (live.optedOut && !stop) || (live.human && !reply.human && !reply.optedOut)) { await this.messages.updateOne({_id:message._id},{$set:{status:'received',...messageRetention('received')}}); return; }
      // Deterministic key prevents duplicate replies after a worker restart.
      const greetingMenus=(reply.sendGreetingMenu||reply.sendRequestedMenu)&&!reply.human&&!reply.optedOut?activeGreetingMenus(connection):[];
      const greetingMenu=greetingMenus.length===1&&!isUploaded(greetingMenus[0])?greetingMenus[0]:undefined;
      await this.queueTurnReply(message,{restaurantId:connection.restaurantId,conversationId:c._id,key:`bot:${message.key}`,direction:'OUT',text:reply.text,source:reply.source||'RULE',controlReply:reply.optedOut?'stop':reply.human?'handoff':'',status:'pending',...(reply.relatedConfirmation?{relatedConfirmation:reply.relatedConfirmation}:{}),...(greetingMenu?{greetingMenu}:greetingMenus.length?{greetingMenus}:{})});
      if (reply.human || (nonText&&!locationReply)) await this.applyHandoff(connection,c,message);
    }
    if (stop) await this.conversations.updateOne({ _id: c._id }, { $set: { optedOut: true }, $unset: { handoffRequestedAt: 1, aiTurnMemory:1 } });
    await this.messages.updateOne({ _id: message._id }, { $set: { status: 'received', ...messageRetention('received') }, ...(message.turnStartedAt?{$unset:{turnReply:1,turnRetryAt:1,error:1}}:{}) });
  }
}
