import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
@Schema({ _id: false })
export class WeeklyFeeEntry {
  @Prop({ type: Types.ObjectId, required: true }) orderId!: Types.ObjectId;
  @Prop({ required: true }) orderNumber!: string;
  @Prop({ enum: ['RECEIPT', 'REFUND', 'ACCRUAL'], required: true }) kind!: string;
  @Prop({ required: true, validate: Number.isSafeInteger }) amountCents!: number;
  @Prop({ required: true }) orderTotalCents!: number;
  @Prop({ required: true }) fulfillment!: string;
  @Prop({ required: true }) recordedAt!: Date;
  @Prop({ type: Types.ObjectId }) actorId?: Types.ObjectId;
  @Prop() completedAt?: Date;
  @Prop({ default: '' }) note!: string;
}
const EntrySchema = SchemaFactory.createForClass(WeeklyFeeEntry);
@Schema({ collection: 'development_fee_weeks', timestamps: true })
export class WeeklyFee {
  @Prop({ type: Types.ObjectId, required: true, ref: 'Restaurant' }) restaurantId!: Types.ObjectId;
  @Prop({ required: true }) week!: string;
  @Prop({ required: true }) start!: Date;
  @Prop({ required: true }) end!: Date;
  @Prop({ required: true }) due!: Date;
  @Prop({ default: 0, validate: Number.isSafeInteger }) amountCents!: number;
  @Prop({ default: 0 }) orderCount!: number;
  @Prop({ type: [EntrySchema], default: [] }) entries!: WeeklyFeeEntry[];
  @Prop() paidAt?: Date;
  @Prop({ type: Types.ObjectId }) paidBy?: Types.ObjectId;
  @Prop() paymentNote?: string;
}
export const WeeklyFeeSchema = SchemaFactory.createForClass(WeeklyFee);
WeeklyFeeSchema.index({ restaurantId: 1, week: 1 }, { unique: true });
