import { BadGatewayException, BadRequestException, Injectable } from '@nestjs/common';
import { BRAZIL_STATES, State } from './brazil-states';
import { PARA_CITIES } from './para-cities';

type City = { id: number; name: string };
type CacheEntry = { expiresAt: number; value: City[] };
const IBGE = 'https://servicodados.ibge.gov.br/api/v1/localidades';
const BRASIL_API = 'https://brasilapi.com.br/api/ibge/municipios/v1';
const CACHE_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const REQUEST_MS = 4000;
const collator = new Intl.Collator('pt-BR');

export function normalizeCityName(value: string) {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function parseCities(payload: unknown, stateId: number, source: 'ibge' | 'brasilapi'): City[] {
  if (!Array.isArray(payload) || !payload.length || payload.length > 1000) throw new Error('Invalid municipality list');
  const cities = new Map<number, City>();
  for (const row of payload) {
    const rawId = source === 'ibge' ? row?.id : row?.codigo_ibge;
    const rawName = row?.nome;
    if ((typeof rawId !== 'number' && typeof rawId !== 'string') || !/^\d{7}$/.test(String(rawId)) || !String(rawId).startsWith(String(stateId)) || typeof rawName !== 'string' || !rawName.trim() || rawName.length > 120) throw new Error('Invalid municipality');
    const id = Number(rawId);
    const name = rawName.trim();
    if (cities.has(id) && cities.get(id)!.name !== name) throw new Error('Conflicting municipality');
    cities.set(id, { id, name });
  }
  return [...cities.values()].sort((a,b) => collator.compare(a.name,b.name));
}

@Injectable()
export class LocationsService {
  private readonly cityCache = new Map<string, CacheEntry>();
  private readonly pending = new Map<string, Promise<City[]>>();

  async states() { return BRAZIL_STATES.map(state => ({ ...state })); }

  async cities(ufInput: string): Promise<City[]> {
    const uf = ufInput.trim().toUpperCase();
    const state = BRAZIL_STATES.find(item => item.uf === uf);
    if (!state) throw new BadRequestException('Estado brasileiro inválido.');
    // Local reference for Pará: no external dependency or network delay.
    if (uf === 'PA') return PARA_CITIES.map(city => ({ ...city })).sort((a,b) => collator.compare(a.name,b.name));
    const cached = this.cityCache.get(uf);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const running = this.pending.get(uf);
    if (running) return running;
    const task = this.loadCities(state, cached).finally(() => this.pending.delete(uf));
    this.pending.set(uf, task);
    return task;
  }

  private async loadCities(state: State, cached?: CacheEntry): Promise<City[]> {
    const providers = [
      { url: `${IBGE}/estados/${state.id}/municipios?orderBy=nome`, source: 'ibge' as const },
      { url: `${BRASIL_API}/${state.uf}?providers=dados-abertos-br,gov,wikipedia`, source: 'brasilapi' as const },
    ];
    for (const { url, source } of providers) {
      try {
        const value = parseCities(await this.request(url), state.id, source);
        this.cityCache.set(state.uf, { value, expiresAt: Date.now() + CACHE_MS });
        return value;
      } catch { /* Try the next provider, never cache malformed/empty data. */ }
    }
    if (cached) {
      this.cityCache.set(state.uf, { ...cached, expiresAt: Date.now() + RETRY_MS });
      return cached.value;
    }
    throw new BadGatewayException('Não foi possível consultar os municípios agora. Tente novamente.');
  }

  private async request(url: string): Promise<unknown> {
    const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_MS), redirect: 'error', headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`Location provider HTTP ${response.status}`);
    return response.json();
  }
}
