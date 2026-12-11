import { WhatsappAiService } from './whatsapp-ai.service';
import { WhatsappAiUsage, WhatsappAiUsageSchema, WhatsappProviderPause, WhatsappProviderPauseSchema } from './whatsapp-ai.schema';
import { RestaurantDevelopmentSettings, RestaurantDevelopmentSettingsSchema } from '../restaurants/restaurant-development-settings.schema';
import { OrdersModule } from '../orders/orders.module';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { Restaurant, RestaurantSchema, RestaurantSettings, RestaurantSettingsSchema, Category, CategorySchema, Product, ProductSchema, Payment, PaymentSchema, DeliveryZone, DeliveryZoneSchema, Order, OrderSchema } from '../common/schemas';
import { WhatsappConnection, WhatsappConnectionSchema, WhatsappConversation, WhatsappConversationSchema, WhatsappMessage, WhatsappMessageSchema } from './whatsapp.schemas';
import { WhatsappController, WhatsappWebhookController } from './whatsapp.controller';
import { WhatsappService } from './whatsapp.service';
import { WhatsappDiagnosticsController, WhatsappDiagnosticsService } from './whatsapp-diagnostics';
@Module({ imports: [AuthModule, OrdersModule, MongooseModule.forFeature([
  { name: Category.name, schema: CategorySchema }, { name: Product.name, schema: ProductSchema }, { name: Payment.name, schema: PaymentSchema }, { name: DeliveryZone.name, schema: DeliveryZoneSchema }, { name: Order.name, schema: OrderSchema }, { name: WhatsappAiUsage.name, schema: WhatsappAiUsageSchema }, { name: WhatsappProviderPause.name, schema: WhatsappProviderPauseSchema }, { name: RestaurantDevelopmentSettings.name, schema: RestaurantDevelopmentSettingsSchema },
  { name: Restaurant.name, schema: RestaurantSchema }, { name: RestaurantSettings.name, schema: RestaurantSettingsSchema },
  { name: WhatsappConnection.name, schema: WhatsappConnectionSchema }, { name: WhatsappConversation.name, schema: WhatsappConversationSchema }, { name: WhatsappMessage.name, schema: WhatsappMessageSchema },
])], controllers: [WhatsappController, WhatsappWebhookController, WhatsappDiagnosticsController], providers: [WhatsappService, WhatsappAiService, WhatsappDiagnosticsService] })
export class WhatsappModule {}
