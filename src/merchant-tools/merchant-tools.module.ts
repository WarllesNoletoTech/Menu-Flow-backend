import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { Coupon, CouponSchema, Order, OrderSchema, Product, ProductSchema, Restaurant, RestaurantSchema } from '../common/schemas';
import { NotificationsModule } from '../notifications/notifications.module';
import { MerchantOperationsService } from './merchant-operations.service';
import { MerchantOperationsController } from './merchant-operations.controller';
import { OperationsSettingsSchema, StockJournalSchema } from './merchant-operations.schemas';
import { MerchantLoyaltyController } from './merchant-loyalty.controller';
import { LoyaltyProgramSchema,LoyaltyAccountSchema } from './merchant-loyalty.schemas';
import { MerchantToolsController } from './merchant-tools.controller';
import { CampaignSchema, ExpenseSchema, IngredientSchema, RecipeSchema, StockMovementRecordSchema } from './merchant-tools.schemas';
@Module({imports:[AuthModule,NotificationsModule,MongooseModule.forFeature([{name:Restaurant.name,schema:RestaurantSchema},{name:'MerchantLoyaltyProgram',schema:LoyaltyProgramSchema},{name:'MerchantLoyaltyAccount',schema:LoyaltyAccountSchema},{name:'MerchantOperationsSettings',schema:OperationsSettingsSchema},{name:'MerchantStockJournal',schema:StockJournalSchema},{name:Coupon.name,schema:CouponSchema},{name:Order.name,schema:OrderSchema},{name:Product.name,schema:ProductSchema},{name:'MerchantCampaign',schema:CampaignSchema},{name:'MerchantIngredient',schema:IngredientSchema},{name:'MerchantStockMovement',schema:StockMovementRecordSchema},{name:'MerchantRecipe',schema:RecipeSchema},{name:'MerchantExpense',schema:ExpenseSchema}])],controllers:[MerchantToolsController,MerchantOperationsController,MerchantLoyaltyController],providers:[MerchantOperationsService]})
export class MerchantToolsModule {}
