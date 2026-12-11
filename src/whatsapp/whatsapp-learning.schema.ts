import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';

@Schema({ collection: 'whatsapp_learning_candidates', timestamps: true })
export class WhatsappLearningCandidate {
  @Prop({ type: Types.ObjectId, required: true }) restaurantId!: Types.ObjectId;
  @Prop({ required: true }) fingerprint!: string;
  @Prop({ required: true }) topic!: string;
  @Prop({ required: true, maxlength: 150 }) question!: string;
  @Prop({ required: true, maxlength: 400 }) answer!: string;
  @Prop({ enum: ['pending','approved','rejected'], default: 'pending' }) status!: 'pending' | 'approved' | 'rejected';
  @Prop({ default: 0, min: 0 }) revision!: number;
  @Prop({ required: true }) lastSeenAt!: Date;
  @Prop({ required: true }) expiresAt!: Date;
}
export const WhatsappLearningCandidateSchema = SchemaFactory.createForClass(WhatsappLearningCandidate);
WhatsappLearningCandidateSchema.index({ restaurantId: 1, fingerprint: 1 }, { unique: true });
WhatsappLearningCandidateSchema.index({ restaurantId: 1, status: 1, lastSeenAt: -1 });
WhatsappLearningCandidateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

@Schema({ collection: 'whatsapp_learning_events', timestamps: true })
export class WhatsappLearningEvent {
  @Prop({ type: Types.ObjectId, required: true }) restaurantId!: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) messageId!: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) conversationId!: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) candidateId?: Types.ObjectId;
  @Prop({ type: [String], default: undefined }) codes?: string[];
  @Prop({ required: true }) sourceAt!: Date;
  @Prop({ required: true }) expiresAt!: Date;
}
export const WhatsappLearningEventSchema = SchemaFactory.createForClass(WhatsappLearningEvent);
WhatsappLearningEventSchema.index({ restaurantId: 1, messageId: 1 }, { unique: true });
WhatsappLearningEventSchema.index({ restaurantId: 1, candidateId: 1, expiresAt: 1 });
WhatsappLearningEventSchema.index({ restaurantId: 1, conversationId: 1, sourceAt: 1 });
WhatsappLearningEventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

@Schema({ collection: 'whatsapp_learning_states', timestamps: true })
export class WhatsappLearningState {
  @Prop({ type: Types.ObjectId, required: true, unique: true }) restaurantId!: Types.ObjectId;
  @Prop() cursorAt?: Date;
  @Prop({ type: Types.ObjectId }) cursorId?: Types.ObjectId;
  @Prop() leaseOwner?: string;
  @Prop() leaseUntil?: Date;
  @Prop() lastAnalyzedAt?: Date;
}
export const WhatsappLearningStateSchema = SchemaFactory.createForClass(WhatsappLearningState);
