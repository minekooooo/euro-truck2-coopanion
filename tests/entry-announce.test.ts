import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ETS2_DEFAULTS, type Ets2ConfigSection } from '../src/config.ts';
import type { CityPoint } from '../src/cities.ts';
import type { CountryCrossing } from '../src/countries.ts';
import { Ets2World } from '../src/world.ts';

interface Pushed {
  type: string;
  text: string;
  meta: Record<string, unknown>;
}

function makeWorld(cfg: Partial<Ets2ConfigSection> = {}): { world: Ets2World; pushed: Pushed[] } {
  const world = new Ets2World({
    cfg: { ...ETS2_DEFAULTS, ...cfg },
    dataDir: mkdtempSync(join(tmpdir(), 'ets2-entry-')),
    timezone: 'Asia/Hong_Kong',
  });
  const pushed: Pushed[] = [];
  (world as unknown as { host: unknown }).host = {
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    pushEvent: async (event: Pushed) => {
      pushed.push(event);
      return true;
    },
  };
  return { world, pushed };
}

function city(name: string, token?: string): CityPoint {
  return { id: token ?? name, token, name, x: 0, z: 0, country: 'germany' } as unknown as CityPoint;
}

function crossing(country: string, fromCountry: string): CountryCrossing {
  return { country, fromCountry, direction: 'forward', border: { x: 0, z: 0 } } as unknown as CountryCrossing;
}

describe('city and country entry announcements', () => {
  it('uses one uniform line for a city, with the country when known', () => {
    const { world, pushed } = makeWorld();
    const announce = (world as unknown as { announceCityEntry(c: CityPoint): void }).announceCityEntry.bind(world);

    announce(city('Berlin', 'berlin'));

    expect(pushed).toHaveLength(1);
    expect(pushed[0].type).toBe('ets2.city-entered');
    expect(pushed[0].text).toContain('进入城市：');
    expect(pushed[0].text).toContain('（德国）');
    expect(pushed[0].meta.city).toBeTruthy();
    expect(pushed[0].meta.country).toBe('德国');
    expect(pushed[0].text).not.toContain('首次');
    expect(pushed[0].text).not.toContain('再次');
    expect(pushed[0].text).not.toContain('已介绍过');
    expect(pushed[0].meta.firstVisit).toBeUndefined();
    expect(pushed[0].meta.repeatIntro).toBeUndefined();
  });

  it('omits the country when the city has none', () => {
    const { world, pushed } = makeWorld();
    const announce = (world as unknown as { announceCityEntry(c: CityPoint): void }).announceCityEntry.bind(world);

    const unknown = city('Nowhere', 'nowhere');
    (unknown as unknown as { country?: string }).country = undefined;
    announce(unknown);

    expect(pushed[0].text).not.toContain('（）');
    expect(pushed[0].meta.country).toBeNull();
  });

  it('announces a different city again right away', () => {
    const { world, pushed } = makeWorld();
    const announce = (world as unknown as { announceCityEntry(c: CityPoint): void }).announceCityEntry.bind(world);

    announce(city('Berlin', 'berlin'));
    announce(city('Hamburg', 'hamburg'));

    expect(pushed).toHaveLength(2);
  });

  it('keeps the short dedupe window for the same city', () => {
    const { world, pushed } = makeWorld();
    const announce = (world as unknown as { announceCityEntry(c: CityPoint): void }).announceCityEntry.bind(world);

    announce(city('Berlin', 'berlin'));
    announce(city('Berlin', 'berlin'));

    expect(pushed).toHaveLength(1);
  });

  it('uses one uniform line for a country border, keeping the direction hint', () => {
    const { world, pushed } = makeWorld();
    const announce = (world as unknown as { announceCountryEntry(c: CountryCrossing): void })
      .announceCountryEntry.bind(world);

    announce(crossing('germany', 'netherlands'));

    expect(pushed).toHaveLength(1);
    expect(pushed[0].type).toBe('ets2.country-entered');
    expect(pushed[0].text).toContain('进入国家：');
    expect(pushed[0].text).toContain('（从');
    expect(pushed[0].text).toContain('方向）');
    expect(pushed[0].text).not.toContain('首次');
    expect(pushed[0].text).not.toContain('再次');
    expect(pushed[0].meta.firstVisit).toBeUndefined();
  });

  it('uses state wording for ATS', () => {
    const { world, pushed } = makeWorld();
    (world as unknown as { game: string }).game = 'ats';
    const announce = (world as unknown as { announceCountryEntry(c: CountryCrossing): void })
      .announceCountryEntry.bind(world);

    announce(crossing('california', 'nevada'));

    expect(pushed[0].type).toBe('ets2.state-entered');
    expect(pushed[0].text).toContain('进入州：');
  });
});
