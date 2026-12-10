import { ClientSession, Model, Types } from 'mongoose';
import { Ingredient, StockMovement, StockMovementRecord, StockMovementRecordSchema } from './merchant-tools.schemas';

// Register lazily for standalone callers/tests; production also registers the schema in the module.
export function stockLedger(ingredients: Model<Ingredient>): Model<StockMovementRecord> {
  return (ingredients.db.models.MerchantStockMovement as Model<StockMovementRecord> | undefined)
    ?? ingredients.db.model<StockMovementRecord>('MerchantStockMovement', StockMovementRecordSchema);
}
export async function previousStockMovement(ingredients: Model<Ingredient>, restaurantId: Types.ObjectId, ingredientId: Types.ObjectId, operationId: string, session: ClientSession): Promise<StockMovement | undefined> {
  const recorded = await stockLedger(ingredients).findOne({ restaurantId, ingredientId, operationId }).session(session).lean();
  if (recorded) return recorded;
  const legacy = await ingredients.findOne({ restaurantId, _id: ingredientId, 'movements.operationId': operationId }).select({ movements: { $elemMatch: { operationId } } }).session(session).lean();
  return legacy?.movements?.[0];
}
export async function appendStockMovement(ingredients: Model<Ingredient>, restaurantId: Types.ObjectId, ingredientId: Types.ObjectId, movement: StockMovement, session: ClientSession) {
  // Caller updates the ingredient balance in this same transaction. Never truncate or discard old idempotency keys.
  await stockLedger(ingredients).create([{ restaurantId, ingredientId, ...movement }], { session });
}
