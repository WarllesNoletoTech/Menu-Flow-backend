import { Order, OrderSchema, Restaurant, RestaurantSchema, PlatformBillingSettings, PlatformBillingSettingsSchema } from '../common/schemas';
import { WeeklyFee, WeeklyFeeSchema } from './weekly-fee.schema';
import { WeeklyFeeController } from './weekly-fee.controller';
import { WeeklyFeeService } from './weekly-fee.service';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RestaurantDevelopmentSettings, RestaurantDevelopmentSettingsSchema } from '../restaurants/restaurant-development-settings.schema';
import { DevelopmentFeeController } from './development-fee.controller';
import { DevelopmentFeeRevision, DevelopmentFeeRevisionSchema } from './development-fee.schema';
import { DevelopmentFeeService } from './development-fee.service';

@Module({
  imports: [
    AuthModule,
    MongooseModule.forFeature([
      { name: WeeklyFee.name, schema: WeeklyFeeSchema },
      { name: Order.name, schema: OrderSchema },
      { name: Restaurant.name, schema: RestaurantSchema },
      { name: PlatformBillingSettings.name, schema: PlatformBillingSettingsSchema },
      { name: DevelopmentFeeRevision.name, schema: DevelopmentFeeRevisionSchema },
      { name: RestaurantDevelopmentSettings.name, schema: RestaurantDevelopmentSettingsSchema },
    ]),
  ],
  controllers: [DevelopmentFeeController, WeeklyFeeController],
  providers: [DevelopmentFeeService, WeeklyFeeService],
  exports: [DevelopmentFeeService, MongooseModule],
})
export class DevelopmentFeeModule {}
