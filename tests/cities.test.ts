import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CityBook } from '../src/cities.ts';
import { makeTelemetry } from './fake-telemetry.ts';

function book(): CityBook {
  return new CityBook(join(mkdtempSync(join(tmpdir(), 'ets2-cities-')), 'cities.json'), {
    cityRadiusM: 1500,
  });
}

describe('city geofences', () => {
  it('loads the packaged official city database', () => {
    const b = book();
    expect(b.count).toBeGreaterThan(300);
    expect(b.list().some((p) => p.name === 'Berlin' && p.source === 'map')).toBe(true);
    expect(b.list().find((p) => p.name === 'Amsterdam')?.source).toBe('map');
  });

  it('uses a manual polygon before the circular city area', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ets2-boundary-'));
    const boundaryPath = join(dir, 'ets2-city-boundaries.geojson');
    writeFileSync(boundaryPath, JSON.stringify({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: { cityToken: 'berlin', cityName: 'Berlin' },
        geometry: {
          type: 'Polygon',
          coordinates: [[[5, 45], [20, 45], [20, 60], [5, 60], [5, 45]]],
        },
      }],
    }));
    const b = new CityBook(
      join(dir, 'cities.json'),
      { cityRadiusM: 1500 },
      fileURLToPath(new URL('../assets/cities.json', import.meta.url)),
      'ets2',
      boundaryPath,
    );
    const berlin = b.list().find((city) => city.name === 'Berlin')!;
    const probe = b as unknown as {
      insideCity(city: typeof berlin, x: number, z: number): boolean;
    };
    expect(probe.insideCity(berlin, berlin.x, berlin.z)).toBe(true);
    expect(probe.insideCity(berlin, 1_000_000, 1_000_000)).toBe(false);
  });

  it('loads packaged boundaries and lets a user boundary override them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ets2-boundary-builtin-'));
    const packaged = join(dir, 'packaged.geojson');
    const user = join(dir, 'user.geojson');
    writeFileSync(packaged, JSON.stringify({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: { cityToken: 'berlin', cityName: 'Berlin' },
        geometry: {
          type: 'Polygon',
          coordinates: [[[5, 45], [20, 45], [20, 60], [5, 60], [5, 45]]],
        },
      }],
    }));
    writeFileSync(user, JSON.stringify({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: { cityToken: 'berlin', cityName: 'Berlin' },
        geometry: {
          type: 'Polygon',
          coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]],
        },
      }],
    }));
    const cities = join(dir, 'cities.json');
    const assets = fileURLToPath(new URL('../assets/cities.json', import.meta.url));
    const packagedBook = new CityBook(cities, { cityRadiusM: 1500 }, assets, 'ets2', undefined, packaged);
    const packagedBerlin = packagedBook.list().find((city) => city.name === 'Berlin')!;
    const packagedProbe = packagedBook as unknown as {
      insideCity(city: typeof packagedBerlin, x: number, z: number): boolean;
    };
    expect(packagedProbe.insideCity(packagedBerlin, packagedBerlin.x, packagedBerlin.z)).toBe(true);

    const overriddenBook = new CityBook(cities, { cityRadiusM: 1500 }, assets, 'ets2', user, packaged);
    const overriddenBerlin = overriddenBook.list().find((city) => city.name === 'Berlin')!;
    const overriddenProbe = overriddenBook as unknown as {
      insideCity(city: typeof overriddenBerlin, x: number, z: number): boolean;
    };
    expect(overriddenProbe.insideCity(overriddenBerlin, overriddenBerlin.x, overriddenBerlin.z)).toBe(false);
  });

  it('ships the packaged Berlin boundary with the extension', () => {
    const b = new CityBook(
      join(mkdtempSync(join(tmpdir(), 'ets2-cities-')), 'cities.json'),
      { cityRadiusM: 1500 },
      fileURLToPath(new URL('../assets/cities.json', import.meta.url)),
      'ets2',
      undefined,
      fileURLToPath(new URL('../assets/city-boundaries.json', import.meta.url)),
    );
    const berlin = b.list().find((city) => city.name === 'Berlin')!;
    const probe = b as unknown as {
      insideCity(city: typeof berlin, x: number, z: number): boolean;
    };
    expect(probe.insideCity(berlin, berlin.x, berlin.z)).toBe(true);
  });

  it('records a city and announces only after leaving and re-entering', () => {
    const b = book();
    b.record('柏林', 0, 0, 1000, 'manual');
    const t = makeTelemetry();
    t.truck.world.x = 0;
    t.truck.world.z = 0;
    expect(b.detect(t)).toBeNull(); // first tick inside: silent adoption
    expect(b.current?.name).toBe('柏林');
    expect(b.detect(t)).toBeNull();

    t.truck.world.x = 5000;
    t.truck.world.z = 0;
    expect(b.detect(t)).toBeNull();
    expect(b.current).toBeNull();

    t.truck.world.x = 0;
    t.truck.world.z = 0;
    const entered = b.detect(t);
    expect(entered?.name).toBe('柏林');
  });

  it('emits the first entry after starting outside', () => {
    const b = book();
    b.record('测试城', 500000, 500000, 1000, 'manual');
    const t = makeTelemetry();
    t.truck.world.x = 0;
    t.truck.world.z = 0;
    expect(b.detect(t)).toBeNull(); // first tick outside only initializes
    t.truck.world.x = 500000;
    t.truck.world.z = 500000;
    expect(b.detect(t)?.name).toBe('测试城');
  });

  it('does not overwrite a manual city with auto-learning', () => {
    const b = book();
    b.record('柏林', 100, 100, 1200, 'manual');
    b.recordAuto('柏林', 999, 999);
    const point = b.list().find((p) => p.name === '柏林')!;
    expect(point.source).toBe('manual');
    expect(point.x).toBe(100);
  });
});
