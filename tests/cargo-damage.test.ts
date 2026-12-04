import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ETS2_DEFAULTS } from '../src/config.ts';
import { EventEngine } from '../src/events.ts';
import { Ets2World } from '../src/world.ts';
import { makeTelemetry } from './fake-telemetry.ts';

const config = {
  eventsEnabled: true,
  speedingToleranceKmh: 5,
  speedingCooldownS: 25,
  lowFuelThreshold: 0.15,
  accidentDamageDelta: 0.002,
  cityArrivalDistanceM: 1200,
};

function loadedJob() {
  const t = makeTelemetry();
  t.job.active = true;
  t.job.cargoLoaded = true;
  t.truck.damageMax = 0.039;
  t.job.cargoDamage = 0;
  return t;
}

describe('cargo damage alerts', () => {
  it('reports a cargo jump of 2% or more on its own', () => {
    const engine = new EventEngine(config);
    engine.update(loadedJob());

    const next = loadedJob();
    next.job.cargoDamage = 0.12;

    const events = engine.update(next);
    const cargo = events.find((event) => event.kind === 'cargo_damage');
    expect(cargo).toBeTruthy();
    expect(cargo?.text).toBe('ETS2 货损：货物损坏升到 12.0%（此前 0.0%）。');
    // 车身没动，不该报事故
    expect(events.some((event) => event.kind === 'accident')).toBe(false);
  });

  it('ignores a small 1% wobble', () => {
    const engine = new EventEngine(config);
    engine.update(loadedJob());

    const next = loadedJob();
    next.job.cargoDamage = 0.01;

    expect(engine.update(next).some((event) => event.kind === 'cargo_damage')).toBe(false);
  });

  it('folds cargo into the accident line instead of reporting twice', () => {
    const engine = new EventEngine(config);
    engine.update(loadedJob());

    const next = loadedJob();
    next.truck.damageMax = 0.31;
    next.job.cargoDamage = 0.12;

    const events = engine.update(next);
    const accident = events.find((event) => event.kind === 'accident');
    expect(accident?.text).toBe('ETS2 事故：车损跳到 31.0%（此前 3.9%），货损 12.0%。');
    expect(events.some((event) => event.kind === 'cargo_damage')).toBe(false);
  });

  it('does not report cargo damage without an active job', () => {
    const engine = new EventEngine(config);
    const idle = loadedJob();
    idle.job.active = false;
    idle.job.cargoLoaded = false;
    engine.update(idle);

    const next = loadedJob();
    next.job.active = false;
    next.job.cargoLoaded = false;
    next.job.cargoDamage = 0.3;

    expect(engine.update(next).some((event) => event.kind === 'cargo_damage')).toBe(false);
  });
});

describe('cargo damage in the status text', () => {
  it('shows cargo damage while a loaded job is active', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-cargo-')),
      timezone: 'Asia/Hong_Kong',
    });
    const t = loadedJob();
    t.job.cargoDamage = 0.05;
    (world as unknown as { latest: unknown }).latest = t;

    const text = (world as unknown as { statusText(): string }).statusText();
    expect(text).toContain('货损：5.0%');
  });

  it('omits cargo damage when the trailer is empty', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-cargo-empty-')),
      timezone: 'Asia/Hong_Kong',
    });
    const t = loadedJob();
    t.job.cargoLoaded = false;
    (world as unknown as { latest: unknown }).latest = t;

    const text = (world as unknown as { statusText(): string }).statusText();
    expect(text).not.toContain('货损');
  });
});
