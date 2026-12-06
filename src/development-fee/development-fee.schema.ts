import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SchemaTypes, Types } from 'mongoose';
import { User } from '../common/schemas';

@Schema({ collection: 'development_fee_revisions', versionKey: false })
export class DevelopmentFeeRevision {
  @Prop({ type: Number, required: true, min: 1, validate: Number.isSafeInteger })
  _id!: number;

  @Prop({ required: true, min: 0, validate: Number.isSafeInteger })
  previousAmountCents!: number;

  @Prop({ required: true, min: 0, validate: Number.isSafeInteger })
  amountCents!: number;

  @Prop({ required: true })
  changedAt!: Date;

  @Prop({ type: SchemaTypes.ObjectId, ref: User.name, required: true })
  administratorId!: Types.ObjectId;

  @Prop({ required: true })
  administratorName!: string;
}

export const DevelopmentFeeRevisionSchema = SchemaFactory.createForClass(DevelopmentFeeRevision);
