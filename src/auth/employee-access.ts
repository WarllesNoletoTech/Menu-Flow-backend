import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Role } from '../common/roles';
import { TABLE_PERMISSIONS, WAITER_PERMISSIONS, KITCHEN_PERMISSIONS } from '../tables/table-permissions';

export const positions = [
  'WAITER',
  'KITCHEN',
  'BAR',
  'CASHIER',
  'MANAGER',
  'COURIER',
  'STOCK',
  'ATTENDANT',
  'OTHER',
] as const;
export type Position = (typeof positions)[number];
const order = ['ORDERS_VIEW', 'ORDERS_UPDATE', 'ORDERS_CANCEL', 'ORDERS_PRICES'];
const cash = ['CASH_VIEW', 'CASH_SHIFT', 'CASH_SUPPLY', 'CASH_WITHDRAW', 'CASH_PRINT'];
const inventory = ['STOCK_VIEW', 'STOCK_MOVE'];
const table = [...TABLE_PERMISSIONS, ...cash];
export const delegable = [...table, ...order, ...inventory, 'STORE_PAUSE'];
export const presets: Record<Position, string[]> = {
  WAITER: WAITER_PERMISSIONS,
  BAR: KITCHEN_PERMISSIONS,
  KITCHEN: KITCHEN_PERMISSIONS,
  CASHIER: [
    'TABLES_VIEW',
    'TABLES_PAYMENT',
    'TABLES_PRINT',
    'TABLES_CLOSE',
    'CASH_VIEW',
    'CASH_SHIFT',
    'CASH_PRINT',
  ],
  MANAGER: [
    ...WAITER_PERMISSIONS,
    'TABLES_KITCHEN',
    'TABLES_PRINT',
    'ORDERS_VIEW',
    'ORDERS_UPDATE',
    'STOCK_VIEW',
  ],
  ATTENDANT: ['ORDERS_VIEW', 'ORDERS_UPDATE', 'ORDERS_PRICES'],
  STOCK: inventory,
  COURIER: [],
  OTHER: [],
};
type Account = { employeePosition?: string; permissions?: string[]; permissionVersion?: number };
export function employeeAccess(user: Account) {
  const position = user.employeePosition;
  if (position === 'COURIER') return [];
  if (user.permissionVersion !== undefined)
    return user.permissionVersion === 1 ? (user.permissions ?? []).filter((p) => delegable.includes(p)) : [];
  // Only the former authorities, never interpret arbitrary strings stored before the allowlist.
  const legacy = new Set<string>((user.permissions ?? []).filter((p) => tablePermission(p)));
  for (const p of order) legacy.add(p);
  if (position === 'BAR' || position === 'KITCHEN') for (const p of KITCHEN_PERMISSIONS) legacy.add(p);
  if (position === 'CASHIER')
    for (const p of ['TABLES_VIEW', 'TABLES_PAYMENT', 'TABLES_PRINT', 'TABLES_CLOSE']) legacy.add(p);
  if (
    position === 'MANAGER' ||
    position === 'CASHIER' ||
    ['TABLES_PAYMENT', 'TABLES_CLOSE', 'TABLES_DISCOUNT'].some((p) => legacy.has(p))
  )
    for (const p of cash) legacy.add(p);
  return [...legacy];
}
const tablePermission = (key: string) => TABLE_PERMISSIONS.some((p) => p === key);
export function permissionOptions(tables: boolean) {
  const allowed = delegable.filter((p) => tables || !table.includes(p));
  return {
    allowed,
    presets: Object.fromEntries(positions.map((p) => [p, presets[p].filter((key) => allowed.includes(key))])),
  };
}
export function grants(
  position: string,
  requested: string[] | undefined,
  tables: boolean,
  existing: string[] = [],
) {
  if (!positions.some((p) => p === position) || requested === null)
    throw new BadRequestException('Função ou acessos inválidos.');
  if (position === 'COURIER') return [];
  const { allowed, presets: defaults } = permissionOptions(tables);
  const result = [...new Set(requested ?? defaults[position])];
  if (result.some((p) => !delegable.includes(p) || (!allowed.includes(p) && !existing.includes(p))))
    throw new ForbiddenException('Acesso indisponível para esta loja.');
  if (result.includes('STORE_PAUSE') && !result.includes('ORDERS_VIEW'))
    throw new BadRequestException('Para pausar a loja, libere a consulta de pedidos.');
  return result;
}
export function homeFor(role: Role, position: string | undefined, access: string[]) {
  if (role === Role.SUPER_ADMIN) return '/admin';
  if (role === Role.CUSTOMER) return '/cliente';
  if (role === Role.RESTAURANT_ADMIN) return '/empresa/pedidos';
  if (position === 'COURIER') return '/entregador';
  if (position === 'MANAGER') return '/funcionario';
  if (position === 'STOCK' && access.includes('STOCK_VIEW')) return '/funcionario/estoque';
  if (position === 'ATTENDANT' && access.includes('ORDERS_VIEW')) return '/funcionario/pedidos';
  if (access.includes('TABLES_VIEW')) return '/funcionario/mesas';
  if (access.includes('ORDERS_VIEW')) return '/funcionario/pedidos';
  if (access.includes('STOCK_VIEW')) return '/funcionario/estoque';
  return '/funcionario';
}
export function requireAccess(user: { role?: Role; permissions?: string[] }, ...keys: string[]) {
  if (user.role !== Role.RESTAURANT_ADMIN && !keys.every((p) => user.permissions?.includes(p)))
    throw new ForbiddenException('Acesso não autorizado para esta operação.');
}
