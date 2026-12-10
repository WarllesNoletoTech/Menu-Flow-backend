import { Schema, Types } from 'mongoose';
export interface Campaign { restaurantId: Types.ObjectId; name: string; segment: string; message: string; archived: boolean; scheduledDay?: string; }
export interface StockMovement { operationId: string; delta: number; note: string; actor: string; at: Date; }
export interface StockMovementRecord extends StockMovement { restaurantId: Types.ObjectId; ingredientId: Types.ObjectId; }
export interface Ingredient { restaurantId: Types.ObjectId; name: string; unit: string; quantity: number; minimum: number; packageQuantity: number; packageCostCents: number; movements: StockMovement[]; }
export interface Recipe { restaurantId: Types.ObjectId; productId: Types.ObjectId; lines: { ingredientId: Types.ObjectId; quantity: number }[]; }
export interface Expense { restaurantId: Types.ObjectId; description: string; amountCents: number; dueDay: string; category?: 'OPERATING'|'INVENTORY'|'OTHER'|'UNCLASSIFIED'; paidAt?: Date; paidDay?: string; paidBy?: string; }
const tenant = {type:Schema.Types.ObjectId, required:true, index:true};
export const CampaignSchema = new Schema<Campaign>({restaurantId:tenant,name:{type:String,required:true},segment:{type:String,required:true},message:{type:String,required:true},archived:{type:Boolean,default:false},scheduledDay:String}, {timestamps:true});
CampaignSchema.index({restaurantId:1,archived:1,createdAt:-1});
const MovementSchema = new Schema({operationId:{type:String,required:true},delta:{type:Number,required:true},note:{type:String,required:true},actor:{type:String,required:true},at:{type:Date,required:true}}, {_id:false});
export const StockMovementRecordSchema = new Schema<StockMovementRecord>({restaurantId:tenant,ingredientId:{type:Schema.Types.ObjectId,required:true},operationId:{type:String,required:true},delta:{type:Number,required:true},note:{type:String,required:true},actor:{type:String,required:true},at:{type:Date,required:true}});
StockMovementRecordSchema.index({restaurantId:1,ingredientId:1,operationId:1},{unique:true});
StockMovementRecordSchema.index({restaurantId:1,ingredientId:1,at:-1,_id:-1});
export const IngredientSchema = new Schema<Ingredient>({restaurantId:tenant,name:{type:String,required:true},unit:{type:String,required:true,enum:['g','ml','un']},quantity:{type:Number,default:0,min:0},minimum:{type:Number,required:true,min:0},packageQuantity:{type:Number,required:true,min:1},packageCostCents:{type:Number,required:true,min:0},movements:{type:[MovementSchema],default:[]}}, {timestamps:true});
IngredientSchema.index({restaurantId:1,name:1},{unique:true});
export const RecipeSchema = new Schema<Recipe>({restaurantId:tenant,productId:{type:Schema.Types.ObjectId,required:true},lines:{type:[new Schema({ingredientId:{type:Schema.Types.ObjectId,required:true},quantity:{type:Number,required:true,min:1}}, {_id:false})],required:true}}, {timestamps:true});
RecipeSchema.index({restaurantId:1,productId:1},{unique:true});
export const ExpenseSchema = new Schema<Expense>({restaurantId:tenant,description:{type:String,required:true},amountCents:{type:Number,required:true,min:1},dueDay:{type:String,required:true},category:{type:String,enum:['OPERATING','INVENTORY','OTHER','UNCLASSIFIED'],default:'UNCLASSIFIED'},paidAt:Date,paidDay:String,paidBy:String}, {timestamps:true});
ExpenseSchema.index({restaurantId:1,dueDay:1});
ExpenseSchema.index({restaurantId:1,paidDay:1});
