import { BadRequestException } from '@nestjs/common';

export type AddressInput = {
  label: string; street: string; number: string; neighborhood: string;
  city: string; state: string; zipCode: string;
  complement?: string; reference?: string; primary?: boolean;
};

export const addressFieldLimits = {
  label: 80, street: 160, number: 30, neighborhood: 100,
  city: 160, state: 2, zipCode: 10, complement: 160, reference: 160,
} as const;

const requiredFields = ['label', 'street', 'number', 'neighborhood', 'city', 'state', 'zipCode'] as const;

export function normalizeCustomerAddress(input: Partial<AddressInput>, complete: boolean): Partial<AddressInput> {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new BadRequestException('Endereço inválido.');
  const result: Partial<AddressInput> = {};
  for (const field of Object.keys(input)) {
    if (field !== 'primary' && !Object.hasOwn(addressFieldLimits, field))
      throw new BadRequestException('Campo de endereço inválido.');
  }
  for (const field of Object.keys(addressFieldLimits) as Array<keyof typeof addressFieldLimits>) {
    const value = input[field];
    if (value === undefined) continue;
    if (typeof value !== 'string') throw new BadRequestException('Preencha o endereço com texto válido.');
    const clean = value.normalize('NFKC').trim().replace(/\s+/g, ' ');
    if (clean.length > addressFieldLimits[field]) throw new BadRequestException('Um campo do endereço ultrapassa o tamanho permitido.');
    result[field] = clean;
  }
  for (const field of requiredFields) {
    if ((complete || input[field] !== undefined) && !result[field])
      throw new BadRequestException('Preencha o endereço completo para entrega.');
  }
  if (result.state !== undefined) result.state = result.state.toUpperCase();
  if (result.zipCode !== undefined) {
    const digits = result.zipCode.replace(/\D/g, '');
    if (digits.length === 8) result.zipCode = `${digits.slice(0, 5)}-${digits.slice(5)}`;
  }
  if (input.primary !== undefined) {
    if (typeof input.primary !== 'boolean') throw new BadRequestException('Endereço principal inválido.');
    result.primary = input.primary;
  }
  return result;
}

// Apartment/complement, number, ZIP and city identify the location. Labels and
// directions can change without creating a second copy of that same address.
export function customerAddressKey(address: Partial<AddressInput>): string {
  const text = (value: string | undefined) => (value ?? '').normalize('NFKD')
    .replace(/\p{M}/gu, '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('pt-BR');
  return JSON.stringify([
    address.street, address.number, address.neighborhood, address.city, address.state,
    address.zipCode?.replace(/[^a-zA-Z0-9]/g, ''), address.complement,
  ].map(text));
}
