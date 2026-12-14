import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import {
  BillingPlan,
  BillingPlanSchema,
  Order,
  OrderSchema,
  RestaurantSettings,
  RestaurantSettingsSchema,
} from '../common/schemas';
import { OrdersModule } from '../orders/orders.module';
import { RestaurantsModule } from '../restaurants/restaurants.module';
import { IfoodOrder, IfoodOrderSchema } from '../restaurants/ifood-orders';
import { IntegrationsModule } from '../integrations/integrations.module';
import { OrdersRealtimeModule } from '../orders/orders-realtime.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { CourierController } from './courier.controller';
import { CourierService } from './courier.service';
import { CourierFinanceController } from './finance.controller';
import { CourierFinanceService } from './finance.service';
@Module({
  imports: [
    AuthModule,
    OrdersModule,
    RestaurantsModule,
    IntegrationsModule,
    OrdersRealtimeModule,
    NotificationsModule,
    MongooseModule.forFeature([
      { name: Order.name, schema: OrderSchema },
      { name: IfoodOrder.name, schema: IfoodOrderSchema },
      { name: RestaurantSettings.name, schema: RestaurantSettingsSchema },
      { name: BillingPlan.name, schema: BillingPlanSchema },
    ]),
  ],
  controllers: [CourierController,CourierFinanceController],
  providers: [CourierService,CourierFinanceService],
})
export class CourierModule {}
