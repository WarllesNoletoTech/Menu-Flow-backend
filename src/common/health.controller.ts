import { Controller, Get, Header, ServiceUnavailableException } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';

@Controller('health')
export class HealthController {
  constructor(@InjectConnection() private readonly connection: Connection) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async health() {
    try {
      if (this.connection.readyState !== 1 || !this.connection.db) throw new Error('database unavailable');
      await this.connection.db.command({ ping: 1 }, { timeoutMS: 2000 });
      return { status: 'ok', database: 'ok' };
    } catch {
      // No credentials, hostnames or stack traces are exposed.
      throw new ServiceUnavailableException({ status: 'unavailable', database: 'unavailable' });
    }
  }
}
