import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CompanyBook } from '../src/companySites.ts';

function book(): CompanyBook {
  const dir = mkdtempSync(join(tmpdir(), 'ets2-companies-'));
  const staticPath = join(dir, 'static.json');
  writeFileSync(staticPath, JSON.stringify({
    sites: [{
      companyToken: 'sellplan',
      companyBase: 'sellplan',
      companyName: 'SellPlan',
      cityToken: 'luxembourg',
      cityName: 'Luxembourg',
      x: 100,
      z: 100,
      source: 'trucknav-company-poi',
    }],
  }));
  return new CompanyBook(staticPath, join(dir, 'learned.json'));
}

const query = {
  cityToken: 'luxembourg',
  cityName: 'Luxembourg',
  companyToken: 'sellplan',
  companyName: 'SellPlan',
  cityX: 0,
  cityZ: 0,
};

describe('company site learning', () => {
  it('uses the static company POI before learning', () => {
    const site = book().resolve(query);
    expect(site?.x).toBe(100);
    expect(site?.z).toBe(100);
  });

  it('learns and prefers the actual pickup/delivery position', () => {
    const b = book();
    b.learn(query, 500, 600);
    const site = b.resolve(query);
    expect(site?.x).toBe(500);
    expect(site?.z).toBe(600);
    expect(site?.source).toBe('learned');
  });

  it('clusters nearby visits instead of creating many points', () => {
    const b = book();
    b.learn(query, 500, 600);
    b.learn(query, 510, 605);
    const site = b.resolve(query);
    expect(site?.hits).toBe(2);
    expect(site?.x).toBeCloseTo(505, 0);
  });
});
