import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ETS2_DEFAULTS } from '../src/config.ts';
import { RouteFollower } from '../src/navigationClient.ts';
import type { Ets2Telemetry } from '../src/telemetry.ts';
import { Ets2World } from '../src/world.ts';
import { makeTelemetry } from './fake-telemetry.ts';

function makeWorld(overrides: Partial<typeof ETS2_DEFAULTS> = {}): Ets2World {
  return new Ets2World({
    cfg: { ...ETS2_DEFAULTS, ...overrides },
    dataDir: mkdtempSync(join(tmpdir(), 'ets2-ui-')),
    timezone: 'Asia/Hong_Kong',
  });
}

describe('World status lamps', () => {
  it('uses a fixed page label and declares three bridge lamps', () => {
    const world = makeWorld();
    expect(world.webUi('zh').label).toBe('欧卡/美卡桌宠副驾');
    expect(world.webUi('en').label).toBe('ETS2 / ATS Truck Copilot');
    expect(world.webUi('zh').lamps).toHaveLength(3);
    expect(world.webUi('zh').lamps?.map((lamp) => lamp.label)).toEqual(['遥测', '地图服务', '路网']);
  });

  it('reports telemetry loading, online and offline states', () => {
    const world = makeWorld();
    expect(world.webUi('zh').lamps?.[0]).toMatchObject({ state: 'loading' });

    const t = makeTelemetry();
    t.connected = true;
    (world as unknown as { latest: Ets2Telemetry }).latest = t;
    expect(world.webUi('zh').lamps?.[0]).toMatchObject({ state: 'online' });
    expect(world.webUi('zh').lamps?.[0].hint).toContain('遥测已连接');

    t.connected = false;
    expect(world.webUi('zh').lamps?.[0]).toMatchObject({ state: 'offline' });
  });

  it('reports map service starting, online and error states', () => {
    const world = makeWorld();
    const internal = world as unknown as {
      mapServiceState: 'offline' | 'starting' | 'online' | 'error';
      mapServiceLastError: string | null;
    };
    expect(world.webUi('zh').lamps?.[1]).toMatchObject({ state: 'offline' });

    internal.mapServiceState = 'starting';
    expect(world.webUi('zh').lamps?.[1]).toMatchObject({ state: 'loading' });
    internal.mapServiceState = 'online';
    expect(world.webUi('zh').lamps?.[1]).toMatchObject({ state: 'online' });
    internal.mapServiceState = 'error';
    internal.mapServiceLastError = 'port busy';
    expect(world.webUi('zh').lamps?.[1]).toMatchObject({ state: 'error', hint: 'port busy' });
  });

  it('reports route planning, ready and failure states', () => {
    const world = makeWorld();
    const internal = world as unknown as {
      routeKey: string | null;
      routeFollower: RouteFollower | null;
      routeDistanceKm: number;
      routeLastErrorAt: number;
      routeLastSuccessAt: number;
      routeLastError: string | null;
    };
    expect(world.webUi('zh').lamps?.[2]).toMatchObject({ state: 'offline' });

    internal.routeKey = 'delivery|test';
    expect(world.webUi('zh').lamps?.[2]).toMatchObject({ state: 'loading' });

    internal.routeKey = null;
    internal.routeFollower = new RouteFollower([{ x: 0, z: 0 }, { x: 10_000, z: 0 }]);
    internal.routeDistanceKm = 10;
    expect(world.webUi('zh').lamps?.[2]).toMatchObject({ state: 'online' });

    internal.routeFollower = null;
    internal.routeLastErrorAt = Date.now();
    internal.routeLastSuccessAt = 0;
    internal.routeLastError = 'route service failed';
    expect(world.webUi('zh').lamps?.[2]).toMatchObject({ state: 'error', hint: 'route service failed' });
  });
});
