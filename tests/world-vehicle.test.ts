import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ETS2_DEFAULTS } from '../src/config.ts';
import { Ets2World } from '../src/world.ts';
import { makeTelemetry } from './fake-telemetry.ts';

interface Internal {
  maybeVehicleWelcome(value: ReturnType<typeof makeTelemetry>): void;
  vehicleWelcomeAnnounced: Set<string>;
  gameClock(minutes: number): string;
}

describe('vehicle-start welcome', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 两次调用之间跨过 600 ms 的稳定期。 */
  function welcome(internal: Internal, t: ReturnType<typeof makeTelemetry>): void {
    internal.maybeVehicleWelcome(t);
    vi.advanceTimersByTime(700);
    internal.maybeVehicleWelcome(t);
  }

  it('welcomes each truck once per World session, not on every engine restart', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ets2-vehicle-'));
    const t = makeTelemetry();
    t.truck.brand = 'Scania';
    t.truck.truckName = 'R 2009';
    t.truck.truckId = 'truck_test_1';

    const first = new Ets2World({ cfg: { ...ETS2_DEFAULTS }, dataDir, timezone: 'Asia/Hong_Kong' });
    const internal = first as unknown as Internal;
    expect(internal.gameClock(515)).toBe('08:35');

    t.truck.engineOn = false;
    internal.maybeVehicleWelcome(t);
    expect(internal.vehicleWelcomeAnnounced.size).toBe(0);

    t.truck.engineOn = true;
    welcome(internal, t);
    expect(internal.vehicleWelcomeAnnounced.has('truck_test_1')).toBe(true);

    t.truck.engineOn = false;
    internal.maybeVehicleWelcome(t);
    t.truck.engineOn = true;
    welcome(internal, t);
    expect(internal.vehicleWelcomeAnnounced.size).toBe(1);

    t.truck.truckId = 'truck_test_2';
    welcome(internal, t);
    expect(internal.vehicleWelcomeAnnounced.size).toBe(2);

    // A new Coopanion/game session gets another welcome.
    const second = new Ets2World({ cfg: { ...ETS2_DEFAULTS }, dataDir, timezone: 'Asia/Hong_Kong' });
    expect((second as unknown as { vehicleWelcomeAnnounced: Set<string> }).vehicleWelcomeAnnounced.size).toBe(0);
  });

  it('waits one settle period so the city is current (quick travel)', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-vehicle-settle-')),
      timezone: 'Asia/Hong_Kong',
    });
    const internal = world as unknown as Internal;
    const t = makeTelemetry();
    t.truck.truckId = 'truck_quick_travel';
    t.truck.engineOn = true;

    internal.maybeVehicleWelcome(t);
    expect(internal.vehicleWelcomeAnnounced.size).toBe(0);

    vi.advanceTimersByTime(900);
    internal.maybeVehicleWelcome(t);
    expect(internal.vehicleWelcomeAnnounced.has('truck_quick_travel')).toBe(true);
  });

  it('gives a different truck of the same model its own welcome', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-vehicle-plate-')),
      timezone: 'Asia/Hong_Kong',
    });
    const internal = world as unknown as Internal;
    const t = makeTelemetry();
    t.truck.truckId = 'vehicle.scania.s_2016';
    t.truck.engineOn = true;
    t.truck.licensePlate = 'AB-123';

    welcome(internal, t);
    expect(internal.vehicleWelcomeAnnounced.size).toBe(1);

    t.truck.licensePlate = 'CD-456';
    welcome(internal, t);
    expect(internal.vehicleWelcomeAnnounced.size).toBe(2);
  });
});
