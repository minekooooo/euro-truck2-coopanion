import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ETS2_DEFAULTS, type Ets2ConfigSection } from '../src/config.ts';
import type { Ets2Telemetry } from '../src/telemetry.ts';
import { Ets2World } from '../src/world.ts';
import { makeTelemetry } from './fake-telemetry.ts';

interface Pushed {
  type: string;
  text: string;
  meta: Record<string, unknown>;
}

function makeWorld(cfg: Partial<Ets2ConfigSection> = {}): {
  world: Ets2World;
  pushed: Pushed[];
} {
  const world = new Ets2World({
    cfg: { ...ETS2_DEFAULTS, ...cfg },
    dataDir: mkdtempSync(join(tmpdir(), 'ets2-alerts-')),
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

function fire(world: Ets2World, telemetry: Ets2Telemetry): void {
  (world as unknown as { maybeResourceAlerts(t: Ets2Telemetry): void }).maybeResourceAlerts(telemetry);
}

function quietTelemetry(): Ets2Telemetry {
  const t = makeTelemetry();
  t.paused = false;
  t.connected = true;
  t.nextRestStopMin = 0;
  t.truck.fuelRatio = 0.8;
  t.truck.fuelL = 640;
  t.truck.damageMax = 0;
  return t;
}

describe('resource alerts without a road network', () => {
  it('warns about rest even when no local route exists', () => {
    const { world, pushed } = makeWorld();
    const t = quietTelemetry();
    t.nextRestStopMin = 115;

    fire(world, t);

    const rest = pushed.find((event) => event.type === 'ets2.rest-alert');
    expect(rest).toBeTruthy();
    expect(rest?.text).toContain('休息提醒');
    expect(rest?.text).toContain('1.9 小时');
    // 没有路线时不报「前方 X 公里」，避免给出假的距离
    expect(rest?.text).not.toContain('公里');
    expect(rest?.meta.distanceKm).toBeNull();
  });

  it('does not warn about rest above the two-hour threshold', () => {
    const { world, pushed } = makeWorld();
    const t = quietTelemetry();
    t.nextRestStopMin = 121;

    fire(world, t);

    expect(pushed.some((event) => event.type === 'ets2.rest-alert')).toBe(false);
  });

  it('still alerts when the map features are turned off', () => {
    const { world, pushed } = makeWorld({
      mapUiEnabled: false,
      mapVisualEnabled: false,
      routeDataEnabled: false,
    });
    const t = quietTelemetry();
    t.nextRestStopMin = 115;

    fire(world, t);

    expect(pushed.some((event) => event.type === 'ets2.rest-alert')).toBe(true);
  });

  it('keeps the "ahead" distance hint when a local route exists', () => {
    const { world, pushed } = makeWorld();
    (world as unknown as { routeFollower: unknown }).routeFollower = {
      nearestAhead: () => ({ distanceM: 5000 }),
    };
    (world as unknown as { facilities: unknown[] }).facilities = [{ type: 'parking' }];
    (world as unknown as { routeDisplayScale: number }).routeDisplayScale = 1;

    const t = quietTelemetry();
    t.nextRestStopMin = 60;

    fire(world, t);

    const rest = pushed.find((event) => event.type === 'ets2.rest-alert');
    expect(rest?.text).toContain('前方约 5.0 公里有停车/休息区');
    expect(rest?.meta.distanceKm).toBe(5);
  });

  it('warns about truck damage without a road network', () => {
    const { world, pushed } = makeWorld();
    const t = quietTelemetry();
    t.truck.damageMax = 0.55;

    fire(world, t);

    const damage = pushed.find((event) => event.type === 'ets2.damage-alert');
    expect(damage).toBeTruthy();
    expect(damage?.text).toContain('55%');
  });

  it('stays quiet while the game is paused', () => {
    const { world, pushed } = makeWorld();
    const t = quietTelemetry();
    t.paused = true;
    t.nextRestStopMin = 30;

    fire(world, t);

    expect(pushed).toHaveLength(0);
  });

  it('no longer emits its own fuel alert (the low-fuel event owns that)', () => {
    const { world, pushed } = makeWorld();
    const t = quietTelemetry();
    t.truck.fuelRatio = 0.05;
    t.truck.fuelL = 40;

    fire(world, t);

    expect(pushed.some((event) => event.type === 'ets2.fuel-alert')).toBe(false);
  });
});

describe('alert threshold migration', () => {
  it('restores the interim 60-minute rest threshold to 120', () => {
    const { world } = makeWorld({ restAlertMinutes: 60 });
    const cfg = (world as unknown as { opts: { cfg: Ets2ConfigSection } }).opts.cfg;

    (world as unknown as { migrateAlertThresholds(): void }).migrateAlertThresholds();

    expect(cfg.restAlertMinutes).toBe(120);
  });

  it('leaves custom values alone', () => {
    const { world } = makeWorld({ restAlertMinutes: 90 });
    const cfg = (world as unknown as { opts: { cfg: Ets2ConfigSection } }).opts.cfg;

    (world as unknown as { migrateAlertThresholds(): void }).migrateAlertThresholds();

    expect(cfg.restAlertMinutes).toBe(90);
  });
});
