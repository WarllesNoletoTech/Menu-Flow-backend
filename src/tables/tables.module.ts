import { AuthModule } from '../auth/auth.module';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Order, OrderSchema, Restaurant, RestaurantSchema, RestaurantSettings, RestaurantSettingsSchema, RestaurantTable, RestaurantTableSchema, TableEvent, TableEventSchema, TableSession, TableSessionSchema, User, UserSchema } from '../common/schemas';
import { OrdersModule } from '../orders/orders.module';
import { PrinterModule } from '../printer/printer.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { CashRegisterModule } from '../cash-register/cash-register.module';
import { TableQrController, TablesController } from './tables.controller';
import { TablesService } from './tables.service';

@Module({
  imports: [
    AuthModule,
    OrdersModule,
    PrinterModule,
    NotificationsModule,
    CashRegisterModule,
    MongooseModule.forFeature([
      { name: RestaurantTable.name, schema: RestaurantTableSchema },
      { name: TableSession.name, schema: TableSessionSchema },
      { name: TableEvent.name, schema: TableEventSchema },
      { name: Order.name, schema: OrderSchema },
      { name: Restaurant.name, schema: RestaurantSchema },
      { name: User.name, schema: UserSchema },
      { name: RestaurantSettings.name, schema: RestaurantSettingsSchema },
    ]),
  ],
  controllers: [TablesController, TableQrController],
  providers: [TablesService],
})
export class TablesModule {}
