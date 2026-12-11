import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
@Schema({timestamps:true,collection:'whatsapp_ai_usage'})
export class WhatsappAiUsage {
 @Prop({required:true,type:Types.ObjectId,index:true}) restaurantId!:Types.ObjectId;
 @Prop({required:true,type:Types.ObjectId,index:true}) conversationId!:Types.ObjectId;
 @Prop({required:true,unique:true}) key!:string;
 @Prop({required:true}) day!:string;
 @Prop({required:true}) month!:string;
 @Prop({required:true}) model!:string;
 @Prop({default:'RESERVED'}) status!:string;
 @Prop({enum:['TEXT','AUDIO','SIMULATION'],default:'TEXT'}) kind?:string;
 @Prop({default:0}) audioSeconds?:number;
 @Prop({default:0}) inputTokens!:number;
 @Prop({default:0}) outputTokens!:number;
 @Prop({type:Number,default:null}) estimatedCostBrl!:number|null;
}
export const WhatsappAiUsageSchema=SchemaFactory.createForClass(WhatsappAiUsage);
WhatsappAiUsageSchema.index({restaurantId:1,day:1});WhatsappAiUsageSchema.index({restaurantId:1,month:1});
WhatsappAiUsageSchema.index({restaurantId:1,conversationId:1,day:1});

WhatsappAiUsageSchema.index({restaurantId:1,conversationId:1,createdAt:1});

@Schema({collection:'whatsapp_provider_pauses'})
export class WhatsappProviderPause {
 @Prop({type:String,required:true}) _id!:string;
 @Prop({required:true}) until!:Date;
}
export const WhatsappProviderPauseSchema=SchemaFactory.createForClass(WhatsappProviderPause);
WhatsappProviderPauseSchema.index({until:1},{expireAfterSeconds:0});
