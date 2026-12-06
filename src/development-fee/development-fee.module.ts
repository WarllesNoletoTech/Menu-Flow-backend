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
      { name: DevelopmentFeeRevision.name, schema: DevelopmentFeeRevisionSchema },
      { name: RestaurantDevelopmentSettings.name, schema: RestaurantDevelopmentSettingsSchema },
    ]),
  ],
  controllers: [DevelopmentFeeController],
  providers: [DevelopmentFeeService],
  exports: [DevelopmentFeeService, MongooseModule],
})
export class DevelopmentFeeModule {}
