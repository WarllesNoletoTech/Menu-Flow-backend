import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import {
  BillingInvoice, BillingInvoiceSchema, EstablishmentTypeDefinition, EstablishmentTypeDefinitionSchema,
  Order, OrderSchema, Restaurant, RestaurantSchema, RestaurantSettings, RestaurantSettingsSchema,
  TableSession, TableSessionSchema,
} from '../common/schemas';
import { RestaurantDevelopmentSettings, RestaurantDevelopmentSettingsSchema } from '../restaurants/restaurant-development-settings.schema';
import { WhatsappConnection, WhatsappConnectionSchema, WhatsappMessage, WhatsappMessageSchema } from '../whatsapp/whatsapp.schemas';
import { AdminAnalyticsController } from './admin-analytics.controller';
import { AdminAnalyticsService } from './admin-analytics.service';

@Module({
  imports: [AuthModule, MongooseModule.forFeature([
    { name: Restaurant.name, schema: RestaurantSchema },
    { name: EstablishmentTypeDefinition.name, schema: EstablishmentTypeDefinitionSchema },
    { name: RestaurantSettings.name, schema: RestaurantSettingsSchema },
    { name: RestaurantDevelopmentSettings.name, schema: RestaurantDevelopmentSettingsSchema },
    { name: Order.name, schema: OrderSchema },
    { name: TableSession.name, schema: TableSessionSchema },
    { name: BillingInvoice.name, schema: BillingInvoiceSchema },
    { name: WhatsappConnection.name, schema: WhatsappConnectionSchema },
    { name: WhatsappMessage.name, schema: WhatsappMessageSchema },
  ])],
  controllers: [AdminAnalyticsController],
  providers: [AdminAnalyticsService],
})
export class AdminAnalyticsModule {}
