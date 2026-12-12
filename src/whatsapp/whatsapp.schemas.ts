import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { GreetingAttachment } from './whatsapp-greeting-menu';

@Schema({ timestamps: true, writeConcern:{w:'majority',j:true,wtimeout:10_000} })
export class WhatsappConnection {
  @Prop({ type: Types.ObjectId, required: true, unique: true }) restaurantId!: Types.ObjectId;
  @Prop({ unique: true, sparse: true }) phoneNumberId?: string;
  @Prop() displayPhone?: string;
  @Prop() wabaId?: string;
  @Prop({ default: false }) coexistence?: boolean;
  @Prop({ enum: ['manual', 'embedded'] }) connectionSource?: string;
  @Prop({ select: false }) encryptedToken?: string;
  @Prop({ default: false }) enabled!: boolean;
  @Prop() messageStyleVersion?: number;
  @Prop({ default: '' }) greeting!: string;
  @Prop({ enum: ['none','image','document'], default: 'none' }) greetingMenuType?: string;
  @Prop({ default: '' }) greetingMenuUrl?: string;
  @Prop({ min:0,max:10,default:3 }) greetingMenuLimit?: number;
  @Prop({ type:[Object],default:undefined }) greetingMenus?: GreetingAttachment[];
  @Prop({ type:Object,select:false,default:undefined }) greetingMenuBlobs?: Record<string,string>;
  @Prop() greetingMenuRevision?: number;
  @Prop({ default: '' }) deliveryText!: string;
  @Prop({ default: '' }) handoffText!: string;
  @Prop() verifiedAt?: Date;
  @Prop() lastReceivedAt?: Date;
  @Prop() lastError?: string;
  @Prop() leaseUntil?: Date;
  @Prop({ select: false }) leaseOwner?: string;
}
export const WhatsappConnectionSchema = SchemaFactory.createForClass(WhatsappConnection);

@Schema({ timestamps: true, writeConcern:{w:'majority',j:true,wtimeout:10_000} })
export class WhatsappConversation {
  @Prop({ type: Types.ObjectId, required: true }) restaurantId!: Types.ObjectId;
  @Prop({ required: true }) phoneNumberId!: string;
  @Prop({ required: true }) customerPhone!: string;
  @Prop({ default: '' }) customerName!: string;
  @Prop({ default: false }) human!: boolean;
  @Prop() handoffRequestedAt?: Date;
  @Prop({ select: false }) operatorId?: string;
  @Prop({ select: false }) operatorUntil?: Date;
  @Prop({ select: false }) audioPromptKey?: string;
  @Prop({ default: false }) optedOut!: boolean;
  @Prop() lastIncomingAt?: Date;
  @Prop() lastProcessedIncomingAt?: Date;
  @Prop() sessionStartedAt?: Date;
  @Prop() sessionClosedAt?: Date;
  @Prop({ enum: ['INACTIVITY','ORDER_COMPLETED','ORDER_ENDED'] }) sessionClosedReason?: string;
  @Prop({ type: [String], default: undefined }) activeOrderKeys?: string[];
  @Prop() sessionCheckedAt?: Date;
  @Prop({ default: '' }) lastText!: string;
  @Prop({ select: false }) memoryAllowedAt?: Date;
  @Prop({ select: false }) memoryForgotAt?: Date;
  @Prop({ type: Object, select: false }) aiTurnMemory?: Record<string, unknown>;
  @Prop({ type: Object, select: false }) aiDraft?: Record<string, unknown>;
  @Prop({ select: false }) aiCheckoutRetryKey?: string;
  @Prop({ select: false }) aiTurnOwner?: string;
  @Prop({ select: false }) aiTurnExpiresAt?: Date;
  @Prop({ select: false }) aiStateRevision?: number;
  @Prop({ select: false }) automationRevision?: number;
  @Prop({ select: false }) automationResumedAt?: Date;
  @Prop({ select: false }) lastHumanEchoKey?: string;
}
export const WhatsappConversationSchema = SchemaFactory.createForClass(WhatsappConversation);
WhatsappConversationSchema.index({ restaurantId: 1, phoneNumberId: 1, customerPhone: 1 }, { unique: true });
WhatsappConversationSchema.index({ restaurantId: 1, updatedAt: -1 });
WhatsappConversationSchema.index({ sessionClosedAt: 1, sessionCheckedAt: 1, restaurantId: 1 });
WhatsappConversationSchema.index({ restaurantId: 1, human: 1, optedOut: 1, handoffRequestedAt: -1 });

@Schema({ timestamps: true, writeConcern:{w:'majority',j:true,wtimeout:10_000} })
export class WhatsappMessage {
  @Prop({ type: Types.ObjectId, required: true }) restaurantId!: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) conversationId!: Types.ObjectId;
  @Prop({ required: true, unique: true }) key!: string;
  @Prop({ enum: ['IN', 'OUT'], required: true }) direction!: string;
  @Prop({ required: true }) text!: string;
  @Prop() metaId?: string;
  @Prop({ type:[String],default:undefined,select:false }) acceptedTextParts?: string[];
  @Prop({ enum: ['text','location_unavailable','unsupported','non_text'] }) incomingKind?: string;
  @Prop({ type: [String], default: undefined, select: false }) batchMemberKeys?: string[];
  @Prop({ select: false }) batchedInto?: string;
  // Durable turn journal: an interrupted turn must never be interpreted a second time.
  @Prop({ select: false }) turnStartedAt?: Date;
  @Prop({ type: Object, select: false }) turnReply?: Record<string, unknown>;
  @Prop({ select: false }) turnRetryAt?: Date;
  @Prop({ select: false }) turnAttempts?: number;
  @Prop({ select: false }) sendAttempts?: number;
  @Prop({ enum: ['stop','handoff','forget'], select: false }) controlIntent?: string;
  @Prop({ select: false }) sourceAutomationRevision?: number;
  @Prop({ select: false }) sourceReceivedAt?: Date;
  @Prop({ select: false }) echoAppliedAt?: Date;
  @Prop({ select: false }) retentionExpiresAt?: Date;
  @Prop({ enum: ['audio'] }) mediaKind?: string;
  @Prop({ type: Object, select:false }) greetingMenu?: GreetingAttachment;
  @Prop({ type:[Object],default:undefined,select:false }) greetingMenus?: GreetingAttachment[];
  @Prop({ select:false }) greetingMenuParentKey?: string;
  @Prop({ select: false }) mediaId?: string;
  @Prop() audioSeconds?: number;
  @Prop({ enum: ['OFFERED','ACCEPTED','DECLINED','UNAVAILABLE'], select:false }) aiSaleEvent?: string;
  @Prop({ select:false }) aiSaleProductId?: string;
  @Prop({ select:false }) aiSessionStartedAt?: Date;
  @Prop({ type:[String], default:undefined, enum:['CLARIFICATION','CART_COMPLAINT','CART_EDIT','CONFIRMATION_REVIEW','FALLBACK','ADDON_CLARIFICATION','UNVERIFIED_LANGUAGE','PROVIDER_FAILURE'] }) aiQualityEvents?: string[];
  @Prop({ type:[String], default:undefined, select:false }) aiMilestones?: string[];
  @Prop({ enum: ['TRANSCRIBED','UNAVAILABLE'] }) transcriptionStatus?: string;
  @Prop({ default: 'pending' }) status!: string;
  @Prop({ default: '' }) controlReply!: string;
  @Prop({ enum: ['AI','RULE','FALLBACK','MANUAL'] }) source?: string;
  @Prop() error?: string;
  @Prop() sentAt?: Date;
  @Prop({ select:false }) relatedConfirmation?: string;
}
export const WhatsappMessageSchema = SchemaFactory.createForClass(WhatsappMessage);
WhatsappMessageSchema.index({ restaurantId: 1, status: 1, createdAt: 1 });
WhatsappMessageSchema.index({ restaurantId: 1, metaId: 1 });
WhatsappMessageSchema.index({ restaurantId:1, acceptedTextParts:1 }, { partialFilterExpression:{ acceptedTextParts:{$exists:true} } });
WhatsappMessageSchema.index({ conversationId: 1, createdAt: -1 });
WhatsappMessageSchema.index({ restaurantId: 1, conversationId: 1, status: 1, createdAt: 1, _id: 1 });
WhatsappMessageSchema.index({ restaurantId: 1, conversationId: 1, updatedAt: -1, _id: -1 });
WhatsappMessageSchema.index({ restaurantId:1, aiSessionStartedAt:1, conversationId:1 });
// Replacing an existing TTL requires the explicit check/apply migration shipped with this release.
WhatsappMessageSchema.index({ retentionExpiresAt:1 }, { name:'whatsapp_completed_retention', expireAfterSeconds:0 });

WhatsappMessageSchema.index({restaurantId:1,createdAt:-1,aiQualityEvents:1});

WhatsappMessageSchema.index({ status:1, restaurantId:1, createdAt:1 });
// Background observation uses terminal updates, so a late delivery is not lost.
WhatsappMessageSchema.index({ restaurantId:1, updatedAt:1, _id:1 });
