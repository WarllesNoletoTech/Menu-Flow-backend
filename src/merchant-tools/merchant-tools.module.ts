import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { Coupon, CouponSchema, Order, OrderSchema, Product, ProductSchema } from '../common/schemas';
import { MerchantToolsController } from './merchant-tools.controller';
import { CampaignSchema, ExpenseSchema, IngredientSchema, RecipeSchema } from './merchant-tools.schemas';
@Module({imports:[AuthModule,MongooseModule.forFeature([{name:Coupon.name,schema:CouponSchema},{name:Order.name,schema:OrderSchema},{name:Product.name,schema:ProductSchema},{name:'MerchantCampaign',schema:CampaignSchema},{name:'MerchantIngredient',schema:IngredientSchema},{name:'MerchantRecipe',schema:RecipeSchema},{name:'MerchantExpense',schema:ExpenseSchema}])],controllers:[MerchantToolsController]})
export class MerchantToolsModule {}
