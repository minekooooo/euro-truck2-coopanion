import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ETS2_DEFAULTS } from '../src/config.ts';
import { EventEngine } from '../src/events.ts';
import { parseJsonTelemetry, type NewTelemetryRaw } from '../src/telemetry.ts';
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

function jsonRaw(overrides: { wEngine?: number; wWheels?: number; plate?: string } = {}): NewTelemetryRaw {
  return {
    srv: { connected: true, paused: false, game: 'ets2' },
    cfg: {
      game: 'ets2', active: true, hasJob: true,
      truck: { brand: 'Scania', name: 'S', id: 'vehicle.scania.s_2016' },
      license: { plate: overrides.plate ?? 'AB-123' },
      source: { city: 'Selfoss', company: 'X' },
      destination: { city: 'Tarragona', company: 'Y' },
      cargo: { name: '货', mass: 1000 },
      planned_distance: { km: 100 },
      income: 1000,
      job: { market: 'freight_market', busJob: false, cargoLoaded: true },
    },
    tel: {
      speedMs: 0, fuel: 500, fuelCap: 1000, navDist: 1000, navTime: 100, gameTime: 100,
      scale: 19, wEngine: overrides.wEngine ?? 0, wTrans: 0, wCabin: 0, wChassis: 0,
      wWheels: overrides.wWheels ?? 0,
    },
    evt: [],
  } as unknown as NewTelemetryRaw;
}

describe('wear vs damage', () => {
  it('keeps tyres out of the damage number', () => {
    const t = parseJsonTelemetry(jsonRaw({ wEngine: 0.039, wWheels: 0.271 }), null, {
      available: true, bus: null, gameplay: [],
    });
    expect(t.truck.wear.wheels).toBeCloseTo(0.271, 3);
    expect(t.truck.damageMax).toBeCloseTo(0.039, 3);
  });

  it('reads the plate from the truck config', () => {
    const t = parseJsonTelemetry(jsonRaw({ plate: 'KO-1234' }), null, {
      available: true, bus: null, gameplay: [],
    });
    expect(t.truck.licensePlate).toBe('KO-1234');
  });

  it('shows tyres separately when they are the worn part', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-wear-')),
      timezone: 'Asia/Hong_Kong',
    });
    const text = (world as unknown as { wearText(tr: unknown): string }).wearText({
      damageMax: 0.039,
      wear: { engine: 0.039, transmission: 0.01, cabin: 0, chassis: 0.02, wheels: 0.271 },
    });
    expect(text).toBe('车损 3.9%，轮胎 27.1%');
  });

  it('keeps the plain damage text when tyres are fine', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-wear2-')),
      timezone: 'Asia/Hong_Kong',
    });
    const text = (world as unknown as { wearText(tr: unknown): string }).wearText({
      damageMax: 0.22,
      wear: { engine: 0.22, transmission: 0.1, cabin: 0.05, chassis: 0.1, wheels: 0.12 },
    });
    expect(text).toBe('车损 22.0%');
  });

  it('lists the four body components when asked in detail', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-wear3-')),
      timezone: 'Asia/Hong_Kong',
    });
    const text = (world as unknown as { wearText(tr: unknown, detailed: boolean): string }).wearText(
      {
        damageMax: 0.31,
        wear: { engine: 0.28, transmission: 0.04, cabin: 0, chassis: 0.09, wheels: 0.271 },
      },
      true,
    );
    expect(text).toBe('车损 31.0%（发动机 28.0%、变速箱 4.0%、驾驶室 0.0%、底盘 9.0%）');
  });
});

describe('switching truck', () => {
  it('does not report the new truck wear as an accident', () => {
    const engine = new EventEngine(config);
    const before = makeTelemetry();
    before.truck.licensePlate = 'OLD-1';
    before.truck.damageMax = 0.039;
    engine.update(before);

    const after = makeTelemetry();
    after.truck.licensePlate = 'NEW-2';
    after.truck.damageMax = 0.282;

    const events = engine.update(after);
    expect(events.some((event) => event.kind === 'accident')).toBe(false);
  });

  it('does not report the new tank as a refuel', () => {
    const engine = new EventEngine(config);
    const before = makeTelemetry();
    before.truck.licensePlate = 'OLD-1';
    before.truck.fuelL = 120;
    engine.update(before);

    const after = makeTelemetry();
    after.truck.licensePlate = 'NEW-2';
    after.truck.fuelL = 752;
    after.events.special.refuel = true;
    after.events.refuel = { amount: 632 };

    const events = engine.update(after);
    expect(events.some((event) => event.kind === 'refuel')).toBe(false);
  });

  it('still reports a real accident on the same truck', () => {
    const engine = new EventEngine(config);
    const before = makeTelemetry();
    before.truck.licensePlate = 'SAME-1';
    before.truck.damageMax = 0.05;
    engine.update(before);

    const after = makeTelemetry();
    after.truck.licensePlate = 'SAME-1';
    after.truck.damageMax = 0.31;

    const events = engine.update(after);
    expect(events.some((event) => event.kind === 'accident')).toBe(true);
  });

  it('names the component that took the hit', () => {
    const engine = new EventEngine(config);
    const before = makeTelemetry();
    before.truck.licensePlate = 'SAME-1';
    before.truck.damageMax = 0.039;
    before.truck.wear = { engine: 0.03, transmission: 0.01, cabin: 0, chassis: 0.039, wheels: 0.27 };
    engine.update(before);

    const after = makeTelemetry();
    after.truck.licensePlate = 'SAME-1';
    after.truck.damageMax = 0.28;
    after.truck.wear = { engine: 0.28, transmission: 0.01, cabin: 0, chassis: 0.05, wheels: 0.27 };

    const accident = engine.update(after).find((event) => event.kind === 'accident');
    expect(accident?.text).toBe('ETS2 事故：车损跳到 28.0%（此前 3.9%），主要是发动机（28.0%）。');
  });

  it('treats an odometer reset as a truck change even without a plate', () => {    const engine = new EventEngine(config);
    const before = makeTelemetry();
    before.truck.truckId = 'vehicle.scania.s_2016';
    before.truck.licensePlate = '';
    before.truck.odometerKm = 12000;
    before.truck.damageMax = 0.03;
    engine.update(before);

    const after = makeTelemetry();
    after.truck.truckId = 'vehicle.scania.s_2016';
    after.truck.licensePlate = '';
    after.truck.odometerKm = 300;
    after.truck.damageMax = 0.28;

    expect(engine.update(after).some((event) => event.kind === 'accident')).toBe(false);
  });
});

describe('derived refuel across a truck change', () => {
  const mk = (fuel: number, odometer: number) => {
    const t = makeTelemetry();
    t.paused = false;
    t.truck.truckId = 'vehicle.scania.s_2016';
    t.truck.licensePlate = '';
    t.truck.speedKmh = 0;
    t.truck.fuelL = fuel;
    t.truck.odometerKm = odometer;
    return t;
  };

  it('does not turn the new tank into a refuel when the odometer resets', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-refuel-odo-')),
      timezone: 'Asia/Hong_Kong',
    });
    const call = (t: ReturnType<typeof makeTelemetry>) =>
      (world as unknown as { maybeDerivedRefuel(v: unknown): void }).maybeDerivedRefuel(t);

    call(mk(100, 12000));
    const swapped = mk(700, 300);
    call(swapped);
    expect(swapped.events.special.refuel).toBe(false);
  });
});
