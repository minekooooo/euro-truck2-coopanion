import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { geoToGame } from '../src/coords.ts';

const asset = (name: string): unknown => JSON.parse(
  readFileSync(fileURLToPath(new URL(`../assets/${name}`, import.meta.url)), 'utf8'),
) as unknown;

describe('Iceland DLC assets', () => {
  it('contains all fifteen cities and their country code', () => {
    const data = asset('cities.json') as {
      cities: Array<{ token: string; country?: string; x: number; z: number; radius_m: number }>;
    };
    const cities = data.cities.filter((city) => city.country === 'iceland');
    expect(cities).toHaveLength(15);
    expect(cities.map((city) => city.token)).toContain('reykjavik');
    expect(cities.map((city) => city.token)).toContain('akureyri');
    expect(cities.every((city) => city.radius_m > 0 && Number.isFinite(city.x) && Number.isFinite(city.z))).toBe(true);
  });

  it('contains all 55 Iceland company sites with readable names', () => {
    const data = asset('company_sites.json') as {
      sites: Array<{ companyToken: string; companyName: string; cityToken: string; source: string }>;
    };
    const sites = data.sites.filter((site) => site.source === 'dlc_iceland.scs');
    expect(sites).toHaveLength(55);
    expect(sites.some((site) => site.companyToken === 'blatt_voruhu' && site.companyName === 'Blátt Vöruhús')).toBe(true);
    expect(sites.every((site) => site.cityToken && site.companyName)).toBe(true);
  });

  it('adds one merged toll tunnel point and the Iceland country polygon', () => {
    const radar = asset('radar_points.json') as {
      points: Array<{ id: string; type: string; x: number; z: number }>;
    };
    const tunnels = radar.points.filter((point) => point.id === 'iceland_toll_tunnel_1');
    expect(tunnels).toHaveLength(1);
    expect(tunnels[0]).toMatchObject({ type: 'toll', x: -60214.636, z: -104137.594 });

    const countries = asset('countries.json') as {
      features: Array<{ properties?: { name?: string }; geometry?: { type?: string } }>;
    };
    expect(countries.features.some((feature) =>
      feature.properties?.name === 'Iceland' && feature.geometry?.type === 'Polygon',
    )).toBe(true);
  });

  it('keeps Iceland outside the UK 0.75 map-scale correction', () => {
    const point = geoToGame('ets2', -21.9426, 64.1466);
    expect(Math.hypot(point.x + 73021.5, point.z + 98952.6)).toBeLessThan(2000);
  });
});
