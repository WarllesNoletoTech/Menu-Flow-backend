import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Order, OrderSchema, Restaurant, RestaurantSchema } from '../common/schemas';
import { OrdersRealtimeModule } from '../orders/orders-realtime.module';
import { RappidexIntegrationController } from './rappidex.controller';
import { RappidexIntegrationGuard } from './rappidex.guard';
import { RappidexIntegrationService } from './rappidex.service';
import { RappidexArrivalNoticeService } from './rappidex-arrival-notice.service';
import { WhatsappConnection, WhatsappConnectionSchema, WhatsappConversation, WhatsappConversationSchema, WhatsappMessage, WhatsappMessageSchema } from '../whatsapp/whatsapp.schemas';

@Module({
  imports: [
    OrdersRealtimeModule,
    MongooseModule.forFeature([
      { name: Order.name, schema: OrderSchema },
      { name: Restaurant.name, schema: RestaurantSchema },
      { name: WhatsappConnection.name, schema: WhatsappConnectionSchema },
      { name: WhatsappConversation.name, schema: WhatsappConversationSchema },
      { name: WhatsappMessage.name, schema: WhatsappMessageSchema },
    ]),
  ],
  controllers: [RappidexIntegrationController],
  providers: [RappidexIntegrationService, RappidexIntegrationGuard, RappidexArrivalNoticeService],
  exports: [RappidexIntegrationService,RappidexArrivalNoticeService],
})
export class IntegrationsModule {}
