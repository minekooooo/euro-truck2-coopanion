import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ETS2_DEFAULTS } from '../src/config.ts';
import { Ets2World } from '../src/world.ts';
import { makeTelemetry } from './fake-telemetry.ts';

describe('company destination resolution', () => {
  it('uses the company POI instead of the city centre', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-company-world-')),
      timezone: 'Asia/Hong_Kong',
    });
    const t = makeTelemetry();
    t.job.active = true;
    t.job.cargoLoaded = true;
    t.job.destinationCity = 'Nürnberg';
    t.job.destinationCityId = 'nurnberg';
    t.job.destinationCompany = 'SellPlan';
    t.job.destinationCompanyId = 'sellplan';
    const destination = (world as unknown as {
      resolveDestination(value: typeof t): { name: string; x: number; z: number } | null;
    }).resolveDestination(t);
    expect(destination?.name).toBe('SellPlan');
    expect(destination?.x).not.toBe(1849.238);
    expect(destination?.x).toBeGreaterThan(2000);
  });
});
