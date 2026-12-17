import { OrderReceptionController } from '../ifood-management/reception.controller';
import {ManagementAccess} from '../ifood-management/access';
import {MerchantController} from '../ifood-management/merchant.controller';
import {IfoodCatalogController} from '../ifood-management/catalog.controller';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { AuditLog, AuditLogSchema, IfoodWidgetConfig, IfoodWidgetConfigSchema, DeliveryZone, DeliveryZoneSchema, EstablishmentTypeDefinition, EstablishmentTypeDefinitionSchema, Order, OrderSchema, Payment, PaymentSchema, Product, ProductSchema, Restaurant, RestaurantSchema, RestaurantSettings, RestaurantSettingsSchema, RestaurantTable, RestaurantTableSchema, TableSession, TableSessionSchema, User, UserSchema } from '../common/schemas';
import { DevelopmentFeeModule } from '../development-fee/development-fee.module';
import { LocationsModule } from '../locations/locations.module';
import { MerchantOverviewController, MerchantOverviewService } from './merchant-overview';
import { PublicRestaurantsController } from './public-restaurants.controller';
import { OrdersRealtimeModule } from '../orders/orders-realtime.module';
import { IfoodWebhook, IfoodWebhookController, IfoodWebhookEvent, IfoodWebhookEventSchema } from './ifood-webhook';
import { RappidexIntegrationGuard } from '../integrations/rappidex.guard';
import { IfoodRappidexController, IfoodRappidexSync } from './ifood-rappidex';
import { IfoodOrder, IfoodOrderSchema, IfoodOrders } from './ifood-orders';
import { IfoodConnectivity } from './ifood-connectivity';
import { RestaurantsController } from './restaurants.controller';
import { RestaurantsService } from './restaurants.service';
import { IfoodLogisticsClient } from './ifood-logistics-client';
import { IfoodLogisticsEvidence } from './ifood-logistics-evidence';
import { IfoodLogisticsOperational } from './ifood-logistics-operational';
import { IfoodLogisticsTrial } from './ifood-logistics-trial';
import { IfoodLogisticsSessions } from './ifood-logistics-sessions';
import { IfoodLogisticsWebhookController,IfoodLogisticsTrialController,IfoodLogisticsSessionController } from './ifood-logistics-trial.controller';

@Module({
  imports: [OrdersRealtimeModule, AuthModule, LocationsModule, DevelopmentFeeModule, MongooseModule.forFeature([
    { name: IfoodWebhookEvent.name, schema: IfoodWebhookEventSchema },
    { name: IfoodOrder.name, schema: IfoodOrderSchema },
    { name: IfoodWidgetConfig.name, schema: IfoodWidgetConfigSchema },
    { name: Restaurant.name, schema: RestaurantSchema },
    { name: User.name, schema: UserSchema },
    { name: EstablishmentTypeDefinition.name, schema: EstablishmentTypeDefinitionSchema },
    { name: RestaurantSettings.name, schema: RestaurantSettingsSchema },
    { name: AuditLog.name, schema: AuditLogSchema },
    { name: DeliveryZone.name, schema: DeliveryZoneSchema },
    { name: Payment.name, schema: PaymentSchema },
    { name: Order.name, schema: OrderSchema },
    { name: Product.name, schema: ProductSchema },
    { name: RestaurantTable.name, schema: RestaurantTableSchema },
    { name: TableSession.name, schema: TableSessionSchema },
  ])],
  controllers: [OrderReceptionController, MerchantController, IfoodCatalogController, IfoodLogisticsSessionController,IfoodLogisticsWebhookController,IfoodLogisticsTrialController,IfoodRappidexController, IfoodWebhookController, RestaurantsController, PublicRestaurantsController, MerchantOverviewController],
  providers: [ManagementAccess, IfoodLogisticsEvidence,IfoodLogisticsOperational,IfoodLogisticsSessions,IfoodLogisticsClient,IfoodLogisticsTrial,RappidexIntegrationGuard, IfoodRappidexSync, IfoodWebhook, IfoodOrders, IfoodConnectivity, RestaurantsService, MerchantOverviewService],
  exports: [RestaurantsService,IfoodOrders,IfoodLogisticsClient,IfoodLogisticsOperational],
})
export class RestaurantsModule {}
