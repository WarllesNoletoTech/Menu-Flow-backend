import { JwtService } from '@nestjs/jwt';
import { WebSocketGateway, WebSocketServer, OnGatewayConnection } from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Role } from '../common/roles';
import { corsOptions } from '../common/cors';
import { AuthService } from '../auth/auth.service';
import { monitorSocketSession } from './socket-session';

type Claim = { sub: string; role: Role; restaurantId?: string; exp?: number; authVersion?: number };

@WebSocketGateway({ cors: corsOptions() })
export class OrdersGateway implements OnGatewayConnection {
  constructor(private readonly jwt: JwtService, private readonly auth: AuthService) {}
  @WebSocketServer() server!: Server;

  async handleConnection(client: Socket) {
    try {
      const token = client.handshake.auth.token ?? client.handshake.headers.authorization?.replace(/^Bearer\s+/i, '');
      if (typeof token !== 'string' || !token) throw new Error('Missing token');
      const claim = await this.jwt.verifyAsync<Claim>(token);
      if (!/^[a-f0-9]{24}$/i.test(claim.sub || '') || !Object.values(Role).includes(claim.role) || !Number.isFinite(claim.exp) || claim.exp! * 1000 <= Date.now()) throw new Error('Invalid identity');
      const verifyMembership = async () => {
        const user = await this.auth.profile(claim.sub, claim);
        if (user.role !== claim.role || user.restaurantId !== claim.restaurantId) throw new Error('Stale identity');
        return user;
      };
      const user = await verifyMembership();
      if (!client.connected || claim.exp! * 1000 <= Date.now()) { client.disconnect(true); return; }
      const stop = monitorSocketSession(claim.exp! * 1000, async () => { await verifyMembership(); }, () => client.disconnect(true));
      client.once('disconnect', stop);
      if (!client.connected) { stop(); return; }
      await client.join(`user:${user.id}`);
      if (user.role === Role.RESTAURANT_ADMIN && user.restaurantId) await client.join(`merchant:${user.restaurantId}`);
      if (user.role === Role.SUPER_ADMIN) await client.join('role:SUPER_ADMIN');
      if(user.role===Role.RESTAURANT_ADMIN && user.restaurantId)await client.join(`restaurant:${user.restaurantId}`);
      if(user.role===Role.EMPLOYEE&&user.restaurantId&&user.permissions?.includes('ORDERS_VIEW'))
        await client.join('orders:'+user.restaurantId);
    } catch { client.disconnect(true); }
  }

  // Only the linked merchant and platform administrators need to reload. Never broadcast order details.
  courierTrackingChanged(customerId:string){
    this.server?.to('user:'+customerId).emit('order.updated',{});
  }
  courierChanged(restaurantId:string,users:string[]) {
    this.server?.to('merchant:'+restaurantId).emit('courier.updated',{});
    // Signal only. The restricted board endpoint checks current order access.
    this.server?.to('orders:'+restaurantId).emit('courier.updated',{});
    for(const id of users) this.server?.to('user:'+id).emit('courier.updated',{});
  }

  notifyIfoodChange(restaurantId: string, newIfood=false) {
    this.server?.to(`merchant:${restaurantId}`).emit('order.updated', newIfood ? {newIfood} : {});
    this.server?.to('role:SUPER_ADMIN').emit('order.updated', {});
  }

  publishNewOrder(restaurantId: string, order: unknown) {
    this.server.to('orders:'+restaurantId).emit('order.created', {});
    this.server.to(`restaurant:${restaurantId}`).emit('order.created', order);
    this.server.to('role:SUPER_ADMIN').emit('order.created', order);
  }
  publishOrderUpdated(restaurantId: string, customerId: string | undefined, order: unknown) {
    this.server.to('orders:'+restaurantId).emit('order.updated', {});
    this.server.to(`restaurant:${restaurantId}`).emit('order.updated', order);
    this.server.to('role:SUPER_ADMIN').emit('order.updated', order);
    // Customer screens reload via the scoped API; they need only an event signal.
    // Do not broadcast the operational order (internal fees, notes, integration metadata).
    if (customerId) this.server.to(`user:${customerId}`).emit('order.updated', {});
  }
}
