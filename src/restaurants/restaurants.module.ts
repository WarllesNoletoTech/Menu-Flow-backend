import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { AuditLog, AuditLogSchema, DeliveryZone, DeliveryZoneSchema, EstablishmentTypeDefinition, EstablishmentTypeDefinitionSchema, Payment, PaymentSchema, Restaurant, RestaurantSchema, RestaurantSettings, RestaurantSettingsSchema } from '../common/schemas';
import { DevelopmentFeeModule } from '../development-fee/development-fee.module';
import { LocationsModule } from '../locations/locations.module';
import { PublicRestaurantsController } from './public-restaurants.controller';
import { RestaurantDevelopmentSettings, RestaurantDevelopmentSettingsSchema } from './restaurant-development-settings.schema';
import { RestaurantsController } from './restaurants.controller';
import { RestaurantsService } from './restaurants.service';

@Module({
  imports: [AuthModule, LocationsModule, DevelopmentFeeModule, MongooseModule.forFeature([
    { name: Restaurant.name, schema: RestaurantSchema },
    { name: EstablishmentTypeDefinition.name, schema: EstablishmentTypeDefinitionSchema },
    { name: RestaurantSettings.name, schema: RestaurantSettingsSchema },
    { name: RestaurantDevelopmentSettings.name, schema: RestaurantDevelopmentSettingsSchema },
    { name: AuditLog.name, schema: AuditLogSchema },
    { name: DeliveryZone.name, schema: DeliveryZoneSchema },
    { name: Payment.name, schema: PaymentSchema },
  ])],
  controllers: [RestaurantsController, PublicRestaurantsController],
  providers: [RestaurantsService],
  exports: [RestaurantsService],
})
export class RestaurantsModule {}
