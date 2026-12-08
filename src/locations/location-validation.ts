import { BadRequestException } from '@nestjs/common';
import { normalizeCityName } from './locations.service';

type Location = { state?: string; city?: string };
type LocationSource = { cities(uf: string): Promise<Array<{ name: string }>> };

export async function validatedLocation(source: LocationSource, state?: string, city?: string): Promise<{ state: string; city: string }> {
  const uf = typeof state === 'string' ? state.trim().toUpperCase() : '';
  const name = typeof city === 'string' ? city.trim() : '';
  if (!uf || !name) throw new BadRequestException('Estado e cidade válidos são obrigatórios.');
  const cities = await source.cities(uf);
  const exact = cities.find(candidate => candidate.name === name);
  const equivalents = exact ? [] : cities.filter(candidate => normalizeCityName(candidate.name) === normalizeCityName(name));
  const chosen = exact || (equivalents.length === 1 ? equivalents[0] : undefined);
  if (!chosen) throw new BadRequestException('A cidade não pertence ao estado selecionado.');
  return { state: uf, city: chosen.name };
}

/** Existing records must remain editable even if all external location providers are unavailable. */
export async function validatedLocationEdit(source: LocationSource, current: Location, input: Location): Promise<Partial<Location>> {
  if (input.state === undefined && input.city === undefined) return {};
  if ((input.state !== undefined && typeof input.state !== 'string') || (input.city !== undefined && typeof input.city !== 'string')) throw new BadRequestException('Estado e cidade válidos são obrigatórios.');
  const oldState = typeof current.state === 'string' ? current.state.trim().toUpperCase() : '';
  const oldCity = typeof current.city === 'string' ? current.city.trim() : '';
  const state = input.state === undefined ? oldState : input.state.trim().toUpperCase();
  const city = input.city === undefined ? oldCity : input.city.trim();
  if (oldState === state && oldCity === city) return {};
  if (oldState !== state && input.city === undefined) throw new BadRequestException('Selecione a cidade ao alterar o estado.');
  return validatedLocation(source, state, city);
}
