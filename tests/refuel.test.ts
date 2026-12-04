import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ETS2_DEFAULTS } from '../src/config.ts';
import { Ets2World } from '../src/world.ts';
import { makeTelemetry } from './fake-telemetry.ts';

type Internals = {
  maybeDerivedRefuel(t: ReturnType<typeof makeTelemetry>): void;
};

function makeWorld(): Internals {
  const world = new Ets2World({
    cfg: { ...ETS2_DEFAULTS, navServiceEnabled: false },
    dataDir: mkdtempSync(join(tmpdir(), 'ets2-refuel-')),
    timezone: 'Asia/Hong_Kong',
  });
  return world as unknown as Internals;
}

function resetTick(t: ReturnType<typeof makeTelemetry>): void {
  t.events.special.refuel = false;
  t.events.refuel.amount = 0;
}

describe('derived refuel', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports one total for a fill split over many polls', () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const internal = makeWorld();
    const t = makeTelemetry();
    t.truck.fuelCapacityL = 400;
    t.truck.fuelL = 265;
    t.truck.speedKmh = 0;
    internal.maybeDerivedRefuel(t);

    const amounts: number[] = [];
    for (const level of [281, 297, 313, 329, 345, 361, 377, 393, 400]) {
      now += 200;
      t.truck.fuelL = level;
      resetTick(t);
      internal.maybeDerivedRefuel(t);
      if (t.events.special.refuel) amounts.push(t.events.refuel.amount);
    }

    expect(amounts).toHaveLength(1);
    expect(amounts[0]).toBeCloseTo(135, 1);
  });

  it('does not repeat after the tank is full', () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const internal = makeWorld();
    const t = makeTelemetry();
    t.truck.fuelCapacityL = 400;
    t.truck.fuelL = 380;
    t.truck.speedKmh = 0;
    internal.maybeDerivedRefuel(t);

    now += 200;
    t.truck.fuelL = 400;
    resetTick(t);
    internal.maybeDerivedRefuel(t);
    expect(t.events.special.refuel).toBe(true);
    expect(t.events.refuel.amount).toBeCloseTo(20, 1);

    for (let i = 0; i < 10; i += 1) {
      now += 200;
      resetTick(t);
      internal.maybeDerivedRefuel(t);
      expect(t.events.special.refuel).toBe(false);
    }
  });

  it('waits for the level to settle when the tank is not full', () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const internal = makeWorld();
    const t = makeTelemetry();
    t.truck.fuelCapacityL = 400;
    t.truck.fuelL = 200;
    t.truck.speedKmh = 0;
    internal.maybeDerivedRefuel(t);

    now += 200;
    t.truck.fuelL = 220;
    resetTick(t);
    internal.maybeDerivedRefuel(t);
    expect(t.events.special.refuel).toBe(false);

    now += 1000;
    resetTick(t);
    internal.maybeDerivedRefuel(t);
    expect(t.events.special.refuel).toBe(false);

    now += 600;
    resetTick(t);
    internal.maybeDerivedRefuel(t);
    expect(t.events.special.refuel).toBe(true);
    expect(t.events.refuel.amount).toBeCloseTo(20, 1);
  });

  it('ignores small top-ups under five litres', () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const internal = makeWorld();
    const t = makeTelemetry();
    t.truck.fuelCapacityL = 400;
    t.truck.fuelL = 200;
    t.truck.speedKmh = 0;
    internal.maybeDerivedRefuel(t);

    now += 200;
    t.truck.fuelL = 202;
    resetTick(t);
    internal.maybeDerivedRefuel(t);

    now += 2000;
    resetTick(t);
    internal.maybeDerivedRefuel(t);
    expect(t.events.special.refuel).toBe(false);
  });

  it('does not bank the charge regenerative braking adds on the stopping poll', () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const internal = makeWorld();
    const t = makeTelemetry();
    t.truck.fuelCapacityL = 400;
    t.truck.fuelL = 300;
    t.truck.speedKmh = 40;
    internal.maybeDerivedRefuel(t);

    // Last moving frame: regen pushed 6 L in, and the truck only just stopped.
    now += 200;
    t.truck.fuelL = 306;
    t.truck.speedKmh = 0.6;
    resetTick(t);
    internal.maybeDerivedRefuel(t);

    now += 1600;
    t.truck.speedKmh = 0;
    resetTick(t);
    internal.maybeDerivedRefuel(t);

    expect(t.events.special.refuel).toBe(false);
  });

  it('still reports a real charge on an electric truck while parked', () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const internal = makeWorld();
    const t = makeTelemetry();
    t.truck.electric = true;
    t.truck.fuelCapacityL = 300;
    t.truck.fuelL = 120;
    t.truck.speedKmh = 0;
    internal.maybeDerivedRefuel(t);

    for (const level of [140, 160, 180, 200, 220]) {
      now += 1000;
      t.truck.fuelL = level;
      resetTick(t);
      internal.maybeDerivedRefuel(t);
    }

    // Charging stops: the level settles, then the total is reported once.
    now += 1600;
    resetTick(t);
    internal.maybeDerivedRefuel(t);

    expect(t.events.special.refuel).toBe(true);
    expect(t.events.refuel.amount).toBeCloseTo(100, 1);
  });

  it('drops a pending fill once the truck drives off', () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const internal = makeWorld();
    const t = makeTelemetry();
    t.truck.fuelCapacityL = 400;
    t.truck.fuelL = 200;
    t.truck.speedKmh = 0;
    internal.maybeDerivedRefuel(t);

    // 3 L at a standstill, then the truck pulls away: not a fill, not banked.
    now += 200;
    t.truck.fuelL = 203;
    resetTick(t);
    internal.maybeDerivedRefuel(t);

    for (let i = 0; i < 3; i += 1) {
      now += 200;
      t.truck.speedKmh = 30;
      t.truck.fuelL += 2; // regen while rolling
      resetTick(t);
      internal.maybeDerivedRefuel(t);
    }

    t.truck.speedKmh = 0;
    now += 2000;
    resetTick(t);
    internal.maybeDerivedRefuel(t);
    expect(t.events.special.refuel).toBe(false);
  });
});
