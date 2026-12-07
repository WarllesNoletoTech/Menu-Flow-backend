import {Schema, Types} from 'mongoose';
import {StockLine} from './merchant-operations-logic';
export interface OperationsSettings {restaurantId:Types.ObjectId; stockEnabled:boolean; stockSince?:Date; alertEnabled:boolean; lastAlertDay?:string;}
export interface StockJournal {restaurantId:Types.ObjectId;orderId:Types.ObjectId;orderNumber?:string;state:'APPLIED'|'REVERSED'|'BLOCKED';completedAt?:Date;lines:StockLine[];costCents:number;hasAddons:boolean;error?:string;retryAt?:Date;appliedAt?:Date;reversedAt?:Date;}
const tenant={type:Schema.Types.ObjectId,required:true};
export const OperationsSettingsSchema=new Schema<OperationsSettings>({restaurantId:tenant,stockEnabled:{type:Boolean,default:false},stockSince:Date,alertEnabled:{type:Boolean,default:false},lastAlertDay:String},{timestamps:true});
OperationsSettingsSchema.index({restaurantId:1},{unique:true});
const Line=new Schema({ingredientId:{type:String,required:true},quantity:{type:Number,required:true},costCents:{type:Number,required:true}},{_id:false});
export const StockJournalSchema=new Schema<StockJournal>({restaurantId:tenant,orderId:{type:Schema.Types.ObjectId,required:true},orderNumber:String,state:{type:String,required:true,enum:['APPLIED','REVERSED','BLOCKED']},completedAt:Date,lines:{type:[Line],default:[]},costCents:{type:Number,default:0},hasAddons:{type:Boolean,default:false},error:String,retryAt:Date,appliedAt:Date,reversedAt:Date},{timestamps:true});
StockJournalSchema.index({restaurantId:1,orderId:1},{unique:true});
StockJournalSchema.index({restaurantId:1,state:1,completedAt:1});

StockJournalSchema.index({orderId:1});
