import { PrinterModule } from '../printer/printer.module';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Category, CategorySchema, Coupon, CouponSchema, Customer, CustomerSchema, DeliveryZone, DeliveryZoneSchema, Order, OrderSchema, Payment, PaymentSchema, Product, ProductSchema, Restaurant, RestaurantSchema, RestaurantSettings, RestaurantSettingsSchema } from '../common/schemas';
import { AdminOrdersController, CustomerOrdersController, EmployeeOrdersController, OrdersController, PublicOrderController } from './orders.controller';
import { MerchantCrmController } from './merchant-crm.controller';
import { OrdersGateway } from './orders.gateway';
import { OrdersService } from './orders.service';
import { AuthModule } from '../auth/auth.module';
import { CustomersModule } from '../customers/customers.module';
import { IntegrationsModule } from '../integrations/integrations.module';
import { OrdersRealtimeModule } from './orders-realtime.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { DevelopmentFeeModule } from '../development-fee/development-fee.module';

@Module({
  imports: [PrinterModule, AuthModule, CustomersModule, IntegrationsModule, OrdersRealtimeModule, NotificationsModule, DevelopmentFeeModule, MongooseModule.forFeature([
    { name: Order.name, schema: OrderSchema },
    { name: Category.name, schema: CategorySchema },
    { name: Product.name, schema: ProductSchema },
    { name: Customer.name, schema: CustomerSchema },
    { name: DeliveryZone.name, schema: DeliveryZoneSchema },
    { name: Restaurant.name, schema: RestaurantSchema },
    { name: RestaurantSettings.name, schema: RestaurantSettingsSchema },
    { name: Coupon.name, schema: CouponSchema },
    { name: Payment.name, schema: PaymentSchema },
  ])],
  controllers: [MerchantCrmController, OrdersController, AdminOrdersController, CustomerOrdersController, PublicOrderController, EmployeeOrdersController],
  providers: [OrdersService],
  exports: [OrdersService],
})
export class OrdersModule {}
