import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface CompanySite {
  companyToken: string;
  companyBase: string;
  companyName: string;
  cityToken: string;
  cityName: string;
  x: number;
  z: number;
  source: string;
  hits?: number;
  lastSeen?: number;
}

export interface CompanyQuery {
  cityToken?: string;
  cityId?: string;
  cityName?: string;
  companyToken?: string;
  companyId?: string;
  companyName?: string;
  cityX: number;
  cityZ: number;
}

export class CompanyBook {
  private readonly staticSites: CompanySite[] = [];
  private readonly learned = new Map<string, CompanySite[]>();

  constructor(
    staticPath: string,
    private readonly userPath: string,
  ) {
    this.loadStatic(staticPath);
    this.loadLearned();
  }

  resolve(query: CompanyQuery): CompanySite | null {
    const city = normal(query.cityToken || query.cityId || query.cityName);
    const company = normal(query.companyToken || query.companyId || query.companyName);
    const learned = this.findLearned(city, company);
    if (learned.length) {
      return [...learned].sort((a, b) => (b.hits ?? 0) - (a.hits ?? 0))[0] ?? null;
    }
    const sites = this.staticSites.filter((site) => this.matches(site, city, company));
    if (!sites.length) return null;
    // Multiple depots of the same company: start with the one closest to the
    // city centre. The route distance check can reject it later if needed.
    return [...sites].sort((a, b) =>
      dist2(a, query.cityX, query.cityZ) - dist2(b, query.cityX, query.cityZ),
    )[0] ?? null;
  }

  learn(query: CompanyQuery, x: number, z: number): CompanySite | null {
    const city = normal(query.cityToken || query.cityId || query.cityName);
    const company = normal(query.companyToken || query.companyId || query.companyName);
    if (!city || !company || !Number.isFinite(x) || !Number.isFinite(z)) return null;
    const key = `${city}|${company}`;
    const list = this.learned.get(key) ?? [];
    const existing = list.find((site) => Math.hypot(site.x - x, site.z - z) < 150);
    let site: CompanySite;
    if (existing) {
      existing.x = (existing.x + x) / 2;
      existing.z = (existing.z + z) / 2;
      existing.hits = (existing.hits ?? 1) + 1;
      existing.lastSeen = Date.now();
      site = existing;
    } else {
      site = {
        companyToken: query.companyToken || company,
        companyBase: (query.companyToken || company).split('_')[0]!,
        companyName: query.companyName || company,
        cityToken: query.cityToken || city,
        cityName: query.cityName || query.cityToken || city,
        x,
        z,
        source: 'learned',
        hits: 1,
        lastSeen: Date.now(),
      };
      list.push(site);
      this.learned.set(key, list);
    }
    this.saveLearned();
    return site;
  }

  private matches(site: CompanySite, city: string, company: string): boolean {
    if (city && normal(site.cityToken) !== city && normal(site.cityName) !== city) return false;
    if (!company) return true;
    return (
      normal(site.companyToken) === company ||
      normal(site.companyBase) === company ||
      normal(site.companyName) === company
    );
  }

  private findLearned(city: string, company: string): CompanySite[] {
    const key = `${city}|${company}`;
    const direct = this.learned.get(key);
    if (direct?.length) return direct;
    const result: CompanySite[] = [];
    for (const [entryKey, sites] of this.learned) {
      if (!entryKey.startsWith(`${city}|`)) continue;
      result.push(...sites.filter((site) => this.matches(site, city, company)));
    }
    return result;
  }

  private loadStatic(path: string): void {
    if (!existsSync(path)) return;
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as { sites?: CompanySite[] };
      for (const site of raw.sites ?? []) {
        if (Number.isFinite(Number(site.x)) && Number.isFinite(Number(site.z))) {
          this.staticSites.push({ ...site, x: Number(site.x), z: Number(site.z) });
        }
      }
    } catch {
      // Missing company POI data only disables automatic company endpoints.
    }
  }

  private loadLearned(): void {
    if (!existsSync(this.userPath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.userPath, 'utf8')) as { sites?: CompanySite[] };
      for (const site of raw.sites ?? []) {
        const city = normal(site.cityToken || site.cityName);
        const company = normal(site.companyToken || site.companyName);
        if (!city || !company) continue;
        const key = `${city}|${company}`;
        const list = this.learned.get(key) ?? [];
        list.push({ ...site, x: Number(site.x), z: Number(site.z), source: 'learned' });
        this.learned.set(key, list);
      }
    } catch {
      // A corrupt optional learning file must not stop the World.
    }
  }

  private saveLearned(): void {
    try {
      mkdirSync(dirname(this.userPath), { recursive: true });
      const sites = [...this.learned.values()].flat();
      writeFileSync(this.userPath, JSON.stringify({ version: 1, sites }, null, 2), 'utf8');
    } catch {
      // Learning is best-effort.
    }
  }
}

function normal(value: string | undefined): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^city\./, '')
    .replace(/^company\./, '')
    .replace(/\s+/g, '');
}

function dist2(site: CompanySite, x: number, z: number): number {
  return (site.x - x) ** 2 + (site.z - z) ** 2;
}
