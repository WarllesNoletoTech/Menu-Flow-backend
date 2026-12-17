import {
  BadGatewayException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { JwtGuard } from '../auth/jwt.guard';
import { Role } from '../common/roles';
import { Roles, RolesGuard } from '../common/roles.guard';
import { DEFAULT_TIMEZONE } from '../restaurants/business-hours';
import { decodeMerchantStatus } from '../restaurants/ifood-merchant-status';
import { Actor, ManagementAccess, Target, check, label, key } from './access';
export const days = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];
type Shift = { dayOfWeek: string; start: string; duration: number };
export function shifts(input: Shift[]) {
  check(Array.isArray(input) && input.length <= 200, 'Horários inválidos.');
  const slots = input.map((row) => {
    check(
      row &&
        days.includes(row.dayOfWeek) &&
        typeof row.start === 'string' &&
        /^([01]\d|2[0-3]):[0-5]\d(:00)?$/.test(row.start) &&
        Number.isInteger(row.duration) &&
        row.duration > 0 &&
        row.duration <= 1440,
      'Confira o dia, início e duração de cada turno.',
    );
    return { dayOfWeek: row.dayOfWeek, start: row.start.slice(0, 5) + ':00', duration: row.duration };
  });
  const times = slots
    .map((s) => ({
      minute:
        days.indexOf(s.dayOfWeek) * 1440 + Number(s.start.slice(0, 2)) * 60 + Number(s.start.slice(3, 5)),
      duration: s.duration,
    }))
    .sort((a, b) => a.minute - b.minute);
  times.forEach((s, i) =>
    check(
      s.minute + s.duration <= (times[i + 1]?.minute ?? times[0].minute + 10080),
      'Há turnos sobrepostos.',
    ),
  );
  return slots;
}
export function schedule(raw: unknown) {
  const rows = Array.isArray(raw) ? raw : [raw];
  if (rows.length > 1 && rows.some((r) => r?.shifts))
    throw new BadGatewayException('Várias agendas no iFood. Edite pelo Portal do Parceiro.');
  const list = shifts(rows[0]?.shifts ?? rows);
  // Order may vary across GETs even when the same shifts are configured.
  const canonical = [...list].sort((a,b) => days.indexOf(a.dayOfWeek) - days.indexOf(b.dayOfWeek)
    || a.start.localeCompare(b.start));
  return { shifts: list, version: createHash('sha256').update(JSON.stringify(canonical)).digest('hex') };
}
// Only Merchant's interruptions endpoint takes the store's calendar time.
// Keep the instant (with zone) at the Menu Flow boundary, format once for the
// Brasília store, then send ISO local time without a second offset conversion.
const pauseFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: DEFAULT_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  timeZoneName: 'longOffset',
});

function interruptionTime(ms: number) {
  const parts = Object.fromEntries(pauseFormatter.formatToParts(ms).map(({ type, value }) => [type, value]));
  const offset = parts.timeZoneName.replace(/^GMT/, '');
  const fraction = new Date(ms).getUTCMilliseconds();
  const stamp =
    [parts.year, parts.month, parts.day].join('-') +
    'T' +
    [parts.hour, parts.minute, parts.second].join(':') +
    (fraction ? '.' + String(fraction).padStart(3, '0') : '');
  check(Date.parse(stamp + offset) === ms, 'Não foi possível converter o horário da pausa para Brasília.');
  return stamp;
}

@Controller('ifood-management/:app')
@UseGuards(JwtGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN, Role.RESTAURANT_ADMIN)
export class MerchantController {
  constructor(private readonly access: ManagementAccess) {}
  @Get('stores')
  @Header('Cache-Control', 'private, no-store')
  list(@Req() req: Actor, @Param('app') app: string) {
    return this.access.list(req, app);
  }
  @Get(':restaurantId/:merchantId/merchant/:section')
  @Roles(Role.SUPER_ADMIN, Role.RESTAURANT_ADMIN, Role.EMPLOYEE)
  @Header('Cache-Control', 'private, no-store')
  async read(@Req() req: Actor, @Param() target: Target, @Param('section') section: string) {
    const send =
      section === 'interruptions' ? this.access.pauseScope(req, target) : this.access.scope(req, target);
    switch (section) {
      case 'details':
        return send('');
      case 'status': {
        const rows = decodeMerchantStatus(await send('/status'));
        if (!rows) throw new BadGatewayException('Resposta de disponibilidade inválida.');
        return rows;
      }
      case 'interruptions': {
        const rows = (await send('/interruptions')) ?? [];
        if (!Array.isArray(rows)) throw new BadGatewayException('Lista de pausas inválida.');
        return rows;
      }
      case 'opening-hours':
        return schedule(await send('/opening-hours'));
      default:
        throw new ConflictException('Seção desconhecida.');
    }
  }
  @Post(':restaurantId/:merchantId/merchant/interruptions')
  @Roles(Role.SUPER_ADMIN, Role.RESTAURANT_ADMIN, Role.EMPLOYEE)
  async pause(
    @Req() req: Actor,
    @Param() target: Target,
    @Body() data: { description: string; start: string; end: string },
  ) {
    const start = Date.parse(data?.start),
      end = Date.parse(data?.end);
    check(
      typeof data?.start === 'string' &&
        typeof data?.end === 'string' &&
        [data.start, data.end].every((value) => /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) &&
        end - start >= 60000 &&
        end - start <= 7 * 86400000 &&
        end > Date.now(),
      'Escolha uma pausa de 1 minuto a 7 dias com término no futuro.',
    );
    const result = await this.access.pauseScope(req, target)('/interruptions', 'POST', {
      description: label(data.description, 255),
      start: interruptionTime(start),
      end: interruptionTime(end),
    });
    return { result };
  }
  @Delete(':restaurantId/:merchantId/merchant/interruptions/:id')
  @Roles(Role.SUPER_ADMIN, Role.RESTAURANT_ADMIN, Role.EMPLOYEE)
  async remove(@Req() req: Actor, @Param() target: Target, @Param('id') id: string) {
    await this.access.pauseScope(req, target)('/interruptions/' + key(id), 'DELETE');
    return { removed: true };
  }
  @Put(':restaurantId/:merchantId/merchant/opening-hours')
  async save(@Req() req: Actor, @Param() target: Target, @Body() data: { version: string; shifts: Shift[] }) {
    const send = this.access.scope(req, target);
    const next = shifts(data?.shifts);
    check(next.length, 'Informe ao menos um turno.');
    const current = schedule(await send('/opening-hours'));
    if (current.version !== data.version)
      throw new ConflictException('A agenda mudou no iFood. Consulte os horários novamente.');
    await send('/opening-hours', 'PUT', { storeId: target.merchantId, shifts: next });
    return { saved: true };
  }
}
