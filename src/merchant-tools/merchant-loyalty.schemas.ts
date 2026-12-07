import {Schema,Types} from 'mongoose';
import {LoyaltyMode} from './merchant-loyalty-logic';
export interface LoyaltyProgram {restaurantId:Types.ObjectId;mode:LoyaltyMode;rate:number;startsAt:Date;endsAt?:Date;rewardDescription:string;}
export interface LoyaltyAccount {restaurantId:Types.ObjectId;customerId:Types.ObjectId;spent:number;redemptions:{operationId:string;amount:number;note:string;actor:string;at:Date}[];}
const id={type:Schema.Types.ObjectId,required:true};
export const LoyaltyProgramSchema=new Schema<LoyaltyProgram>({restaurantId:id,mode:{type:String,enum:['POINTS','CASHBACK'],required:true},rate:{type:Number,min:1,max:100,required:true},startsAt:{type:Date,required:true},endsAt:Date,rewardDescription:{type:String,required:true}},{timestamps:true});
LoyaltyProgramSchema.index({restaurantId:1},{unique:true});
const Redemption=new Schema({operationId:{type:String,required:true},amount:{type:Number,required:true},note:{type:String,required:true},actor:{type:String,required:true},at:{type:Date,required:true}},{_id:false});
export const LoyaltyAccountSchema=new Schema<LoyaltyAccount>({restaurantId:id,customerId:id,spent:{type:Number,default:0,min:0},redemptions:{type:[Redemption],default:[]}},{timestamps:true});
LoyaltyAccountSchema.index({restaurantId:1,customerId:1},{unique:true});
