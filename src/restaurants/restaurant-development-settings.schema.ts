import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SchemaTypes, Types } from 'mongoose';

export enum DevelopmentFeeMode {
  ALL_DIGITAL = 'ALL_DIGITAL',
  AI_ONLY = 'AI_ONLY',
}

@Schema({ collection: 'restaurant_development_settings', timestamps: true })
export class RestaurantDevelopmentSettings {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Restaurant', required: true })
  _id!: Types.ObjectId;

  @Prop({ default: false })
  developmentFeeEnabled!: boolean;

  @Prop({ type: String, enum: DevelopmentFeeMode, default: DevelopmentFeeMode.ALL_DIGITAL })
  developmentFeeMode!: DevelopmentFeeMode;

  @Prop({ default: false })
  aiEnabled!: boolean;

  @Prop({ type: Object, default: undefined })
  aiFeatures?: Record<string, unknown>;

  @Prop({ type: Object, default: undefined })
  aiPersonalization?: Record<string, unknown>;

  @Prop({ type: Object, default: undefined })
  aiBudget?: Record<string, unknown>;

  @Prop({ default:false })
  aiAudioEnabled!:boolean;

  @Prop({ default:0, min:0, max:10000000 })
  aiAudioMonthlyCents!:number;

  // Updated in the same transaction as each unique AUDIO usage row.
  @Prop({select:false})
  aiAudioMonth?:string;

  @Prop({select:false, min:0})
  aiAudioReservedMicros?:number;

  @Prop({ type: String, enum: ['CONFIGURED','HYBRID','ECONOMY','ADVANCED','PREMIUM'], default: undefined })
  aiModelMode?: string;
}

export const RestaurantDevelopmentSettingsSchema = SchemaFactory.createForClass(RestaurantDevelopmentSettings);
