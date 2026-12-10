import { BadRequestException } from '@nestjs/common';

export function financialOperationKey(value?: string) {
  if (value === undefined) return undefined;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))
    throw new BadRequestException('Chave da operação financeira inválida.');
  return value.toLowerCase();
}
