import { HealthController } from './common/health.controller';
import { CourierModule } from "./couriers/courier.module";
import { assertSafeMongoUri } from './common/mongo-uri-security';
import { MerchantToolsModule } from './merchant-tools/merchant-tools.module';
import { SupportModule } from './support/support.module';
import { WhatsappModule } from './whatsapp/whatsapp.module';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { ThrottlerModule } from '@nestjs/throttler';
import { ThrottlerGuard } from '@nestjs/throttler';
import { APP_GUARD } from '@nestjs/core';
import { AuthModule } from './auth/auth.module';
import { RestaurantsModule } from './restaurants/restaurants.module';
import { CatalogModule } from './catalog/catalog.module';
import { OrdersModule } from './orders/orders.module';
import { UsersModule } from './users/users.module';
import { CustomersModule } from './customers/customers.module';
import { LocationsModule } from './locations/locations.module';
import { BillingModule } from './billing/billing.module';
import { AdminAnalyticsModule } from './admin-analytics/admin-analytics.module';
import { DevelopmentFeeModule } from './development-fee/development-fee.module';
import { EstablishmentTypesModule } from './establishment-types/establishment-types.module';
import { HomeBannersModule } from './home-banners/home-banners.module';
import { NotificationsModule } from './notifications/notifications.module';
import { TablesModule } from './tables/tables.module';
import { PrinterModule } from './printer/printer.module';
import { CashRegisterModule } from './cash-register/cash-register.module';

function validateEnvironment(environment: Record<string, unknown>) {
  for (const variable of ['MONGODB_URI', 'JWT_SECRET']) {
    if (typeof environment[variable] !== 'string' || environment[variable].trim() === '') {
      throw new Error(`${variable} must be configured before starting the API.`);
    }
  }

  environment.MONGODB_URI = assertSafeMongoUri(environment.MONGODB_URI as string);

  if (environment.NODE_ENV === 'production' && (typeof environment.FRONTEND_URL !== 'string' || environment.FRONTEND_URL.trim() === '')) {
    throw new Error('FRONTEND_URL must be configured in production to restrict CORS.');
  }

  return environment;
}

@Module({
  imports: [CourierModule, WhatsappModule, ConfigModule.forRoot({ isGlobal: true, cache: true, validate: validateEnvironment }), ThrottlerModule.forRoot([{ ttl: 60000, limit: 100 }]), MongooseModule.forRootAsync({ inject: [ConfigService], useFactory: (config: ConfigService) => ({ uri: assertSafeMongoUri(config.getOrThrow<string>('MONGODB_URI')), serverSelectionTimeoutMS: 10000, retryAttempts: 5, retryDelay: 1000 }) }), AuthModule, EstablishmentTypesModule, HomeBannersModule, RestaurantsModule, CatalogModule, NotificationsModule, OrdersModule, PrinterModule, CashRegisterModule, TablesModule, UsersModule, CustomersModule, LocationsModule, BillingModule, DevelopmentFeeModule, AdminAnalyticsModule, SupportModule, MerchantToolsModule],
  controllers: [HealthController],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule {}
