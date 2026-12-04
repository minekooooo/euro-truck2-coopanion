import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ETS2_DEFAULTS } from '../src/config.ts';
import { emptyCoach } from '../src/coach/types.ts';
import type { Ets2Telemetry } from '../src/telemetry.ts';
import { Ets2World } from '../src/world.ts';
import { RouteFollower } from '../src/navigationClient.ts';
import { makeTelemetry } from './fake-telemetry.ts';

describe('phase-one navigation', () => {
  it('tracks the job destination and exposes it to Coo', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-nav-')),
      timezone: 'Asia/Hong_Kong',
    });
    const t = makeTelemetry();
    t.job.active = true;
    t.job.cargoLoaded = true;
    t.job.destinationCity = 'Berlin';
    t.job.plannedDistanceKm = 120;
    t.truck.navDistanceM = 80000;
    t.truck.navTimeS = 3600;
    (world as unknown as { latest: Ets2Telemetry }).latest = t;
    (world as unknown as { maybeNavigation(value: Ets2Telemetry): void }).maybeNavigation(t);
    expect((world as unknown as { navDestination: string | null }).navDestination).toBe('Berlin');
    expect(world.envPromptVars()?.['ets2.nav']).toContain('柏林');
  });

  it('uses 200/75/10 for coach navigation', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS, navServiceEnabled: false },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-nav-coach-')),
      timezone: 'Asia/Hong_Kong',
    });
    const t = makeTelemetry();
    t.coach = {
      ...emptyCoach(),
      available: true,
      active: true,
      market: 'company_job',
      stages: [{
        source: { id: 'berlin', name: '柏林', type: 'city' },
        destination: { id: 'hamburg', name: '汉堡', type: 'city' },
        departurePlanned: 0,
        departureActual: 0,
        arrivalPlanned: 0,
        entering: 10,
        leaving: 5,
      }],
      stagesCount: 1,
      stageIndex: 0,
      satisfaction: 0.8,
      income: 1000,
      plannedDistanceKm: 200,
    };
    const internal = world as unknown as {
      maybeNavigation(value: Ets2Telemetry): void;
      coachNavMilestones: Set<number>;
      cities: { list(): Array<{ id: string; token?: string; x: number; z: number }> };
    };
    const hamburg = internal.cities.list().find((city) => city.token === 'hamburg' || city.id === 'hamburg');
    expect(hamburg).toBeTruthy();
    const placeAt = (roadKm: number) => {
      // coachStraightKm applies a 1.15 road factor and the 1:19 map scale.
      t.truck.world.x = hamburg!.x + (roadKm / (1.15 * 19)) * 1000;
      t.truck.world.z = hamburg!.z;
    };
    placeAt(202.9);
    internal.maybeNavigation(t);
    internal.maybeNavigation(t);
    expect(internal.coachNavMilestones.has(200)).toBe(true);
    placeAt(76);
    internal.maybeNavigation(t);
    internal.maybeNavigation(t);
    expect(internal.coachNavMilestones.has(75)).toBe(true);
    placeAt(12);
    internal.maybeNavigation(t);
    internal.maybeNavigation(t);
    expect(internal.coachNavMilestones.has(10)).toBe(true);
  });

  it('does not fire every milestone while the job reports zero distance', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-nav-zero-')),
      timezone: 'Asia/Hong_Kong',
    });
    const t = makeTelemetry();
    t.job.active = true;
    t.job.cargoLoaded = true;
    t.job.destinationCity = 'Berlin';
    t.job.plannedDistanceKm = 223;
    t.truck.navDistanceM = 0;
    const internal = world as unknown as {
      maybeNavigation(value: Ets2Telemetry): void;
      navMilestones: Set<number>;
      navHadDistance: boolean;
      navCorrectedKm(value: Ets2Telemetry, remainingKm: number): number;
    };
    // 90 km/h for 8 real seconds at local.scale 15 = 3.0 game km.
    expect(internal.navCorrectedKm(t, 200.1)).toBeCloseTo(197.1, 2);
    for (let i = 0; i < 8; i += 1) internal.maybeNavigation(t);
    expect(internal.navHadDistance).toBe(false);
    expect(internal.navMilestones.size).toBe(0);

    t.truck.navDistanceM = 223000;
    internal.maybeNavigation(t);
    expect(internal.navHadDistance).toBe(true);
    expect(internal.navMilestones.size).toBe(0);

    // 200.1 km at 90 km/h with a 5 s delay projects to ~199.9 km.
    t.truck.navDistanceM = 200100;
    internal.maybeNavigation(t);
    expect(internal.navMilestones.has(200)).toBe(true);
    expect(internal.navMilestones.size).toBe(1);
  });

  it('does not announce arrival when navDistance drops to zero far from the destination', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-nav-false-arrival-')),
      timezone: 'Asia/Hong_Kong',
    });
    const events: Array<{ type: string; text: string }> = [];
    (world as unknown as { host: unknown }).host = {
      pushEvent: async (event: { type: string; text: string }) => events.push(event),
      log: { info() {}, warn() {} },
    };
    const t = makeTelemetry();
    t.job.active = true;
    t.job.cargoLoaded = true;
    t.job.destinationCity = 'Berlin';
    t.job.destinationCityId = 'berlin';
    t.job.destinationCompanyId = '__none__';
    t.job.destinationCompany = '__none__';
    t.job.plannedDistanceKm = 621;
    const internal = world as unknown as {
      maybeNavigation(value: Ets2Telemetry): void;
      navArrived: boolean;
    };
    // Positive nav distance establishes the route, then a truck/route reset
    // reports 0 while the truck is still 600+ km from Berlin.
    t.truck.navDistanceM = 1000;
    internal.maybeNavigation(t);
    t.truck.navDistanceM = 0;
    internal.maybeNavigation(t);
    expect(internal.navArrived).toBe(false);
    expect(events.filter((event) => event.text.includes('即将到达'))).toHaveLength(0);
  });

  it('announces arrival only when the destination anchor also agrees', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-nav-arrival-')),
      timezone: 'Asia/Hong_Kong',
    });
    const events: Array<{ type: string; text: string }> = [];
    (world as unknown as { host: unknown }).host = {
      pushEvent: async (event: { type: string; text: string }) => events.push(event),
      log: { info() {}, warn() {} },
    };
    const t = makeTelemetry();
    t.job.active = true;
    t.job.cargoLoaded = true;
    t.job.destinationCity = 'Berlin';
    t.job.destinationCityId = 'berlin';
    t.job.destinationCompanyId = '__none__';
    t.job.destinationCompany = '__none__';
    t.job.plannedDistanceKm = 621;
    const internal = world as unknown as {
      cities: { list(): Array<{ name: string; x: number; z: number }> };
      maybeNavigation(value: Ets2Telemetry): void;
      navArrived: boolean;
    };
    const berlin = internal.cities.list().find((city) => city.name === 'Berlin')!;
    t.truck.world.x = berlin.x;
    t.truck.world.z = berlin.z;
    t.truck.navDistanceM = 1000;
    internal.maybeNavigation(t);
    t.truck.navDistanceM = 0;
    internal.maybeNavigation(t);
    expect(internal.navArrived).toBe(true);
    expect(events.some((event) => event.type === 'ets2.navigation' && event.text.includes('即将到达'))).toBe(true);
  });

  it('does not announce arrival when the destination cannot be resolved', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-nav-unknown-dest-')),
      timezone: 'Asia/Hong_Kong',
    });
    const events: Array<{ type: string; text: string }> = [];
    (world as unknown as { host: unknown }).host = {
      pushEvent: async (event: { type: string; text: string }) => events.push(event),
      log: { info() {}, warn() {} },
    };
    const t = makeTelemetry();
    t.job.active = true;
    t.job.cargoLoaded = true;
    t.job.destinationCity = 'Nowhere';
    t.job.destinationCityId = 'nowhere';
    t.job.destinationCompanyId = '__none__';
    t.job.destinationCompany = '__none__';
    t.truck.navDistanceM = 0;
    const internal = world as unknown as {
      maybeNavigation(value: Ets2Telemetry): void;
      navArrived: boolean;
    };
    internal.maybeNavigation(t);
    internal.maybeNavigation(t);
    expect(internal.navArrived).toBe(false);
    expect(events.filter((event) => event.text.includes('即将到达'))).toHaveLength(0);
  });

  it('resets arrival state on a truck change and suppresses the announcement', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-nav-truck-change-')),
      timezone: 'Asia/Hong_Kong',
    });
    const events: Array<{ type: string; text: string }> = [];
    (world as unknown as { host: unknown }).host = {
      pushEvent: async (event: { type: string; text: string }) => events.push(event),
      log: { info() {}, warn() {} },
    };
    const t = makeTelemetry();
    t.job.active = true;
    t.job.cargoLoaded = true;
    t.job.destinationCity = 'Berlin';
    t.job.destinationCityId = 'berlin';
    t.job.destinationCompanyId = '__none__';
    t.job.destinationCompany = '__none__';
    t.truck.truckId = 'truck-a';
    const internal = world as unknown as {
      cities: { list(): Array<{ name: string; x: number; z: number }> };
      maybeNavigation(value: Ets2Telemetry): void;
      navArrived: boolean;
      navArrivalSuppressedUntil: number;
    };
    const berlin = internal.cities.list().find((city) => city.name === 'Berlin')!;
    t.truck.world.x = berlin.x;
    t.truck.world.z = berlin.z;
    t.truck.navDistanceM = 1000;
    internal.maybeNavigation(t);
    t.truck.navDistanceM = 0;
    internal.maybeNavigation(t);
    expect(internal.navArrived).toBe(true);
    t.truck.truckId = 'truck-b';
    internal.maybeNavigation(t);
    expect(internal.navArrived).toBe(false);
    expect(internal.navArrivalSuppressedUntil).toBeGreaterThan(Date.now());
  });

  it('resets arrival state after a teleport-sized position jump', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-nav-teleport-')),
      timezone: 'Asia/Hong_Kong',
    });
    const t = makeTelemetry();
    t.job.active = true;
    t.job.cargoLoaded = true;
    t.job.destinationCity = 'Berlin';
    t.job.destinationCityId = 'berlin';
    t.job.destinationCompanyId = '__none__';
    t.job.destinationCompany = '__none__';
    const internal = world as unknown as {
      cities: { list(): Array<{ name: string; x: number; z: number }> };
      maybeNavigation(value: Ets2Telemetry): void;
      navArrived: boolean;
      navArrivalSuppressedUntil: number;
    };
    const berlin = internal.cities.list().find((city) => city.name === 'Berlin')!;
    t.truck.world.x = berlin.x;
    t.truck.world.z = berlin.z;
    t.truck.navDistanceM = 1000;
    internal.maybeNavigation(t);
    t.truck.navDistanceM = 0;
    internal.maybeNavigation(t);
    expect(internal.navArrived).toBe(true);
    t.truck.world.x += 2000;
    internal.maybeNavigation(t);
    expect(internal.navArrived).toBe(false);
    expect(internal.navArrivalSuppressedUntil).toBeGreaterThan(Date.now());
  });

  it('emits a fuel/progress update every 200 km travelled', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-nav-progress-')),
      timezone: 'Asia/Hong_Kong',
    });
    const t = makeTelemetry();
    t.job.active = true;
    t.job.cargoLoaded = true;
    t.job.destinationCity = 'Berlin';
    t.job.plannedDistanceKm = 450;
    t.truck.navDistanceM = 450000;
    const internal = world as unknown as {
      maybeNavigation(value: Ets2Telemetry): void;
      navProgressBucket: number;
    };
    internal.maybeNavigation(t);
    expect(internal.navProgressBucket).toBe(200);
    t.truck.navDistanceM = 250000;
    internal.maybeNavigation(t);
    expect(internal.navProgressBucket).toBe(400);
  });

  it('does not expose an announcement style switch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ets2-style-prompt-'));
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: dir,
      timezone: 'Asia/Hong_Kong',
    });
    expect(world.envPromptVars()?.['ets2.style']).toBeUndefined();
    expect(world.envPromptVars()?.['ets2.coach']).toBeDefined();
  });

  it('always uses the full route brief', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-route-brief-full-')),
      timezone: 'Asia/Hong_Kong',
    });
    const events: Array<{ type: string; text: string }> = [];
    (world as unknown as { host: unknown }).host = {
      pushEvent: async (event: { type: string; text: string }) => events.push(event),
      log: { info() {}, warn() {} },
    };
    const t = makeTelemetry();
    t.job.active = true;
    t.job.cargoLoaded = true;
    t.job.destinationCity = 'Berlin';
    t.job.destinationCityId = 'berlin';
    t.job.plannedDistanceKm = 100;
    const internal = world as unknown as {
      cities: { list(): Array<Record<string, unknown>> };
      landmarks: Array<{ name: string; type: 'landmark'; x: number; z: number }>;
      routeFollower: RouteFollower;
      maybeRouteBrief(value: Ets2Telemetry, routeKey: string): void;
    };
    const cities = internal.cities.list();
    for (const [index, name] of ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'].entries()) {
      cities.push({
        id: `test-city-${index}`,
        name,
        token: name.toLowerCase(),
        x: 1_010_000 + index * 20_000,
        z: 0,
        radiusM: 500,
        source: 'manual',
        createdAt: 0,
      });
    }
    internal.landmarks.push(
      { name: 'Landmark One', type: 'landmark', x: 1_020_000, z: 0 },
      { name: 'Landmark Two', type: 'landmark', x: 1_040_000, z: 0 },
      { name: 'Landmark Three', type: 'landmark', x: 1_060_000, z: 0 },
      { name: 'Landmark Four', type: 'landmark', x: 1_080_000, z: 0 },
    );
    internal.routeFollower = new RouteFollower([
      { x: 1_000_000, z: 0 },
      { x: 1_100_000, z: 0 },
    ]);
    internal.maybeRouteBrief(t, 'delivery|test');
    const text = events.find((event) => event.type === 'ets2.route-brief')?.text ?? '';
    expect(text).toContain('Alpha');
    expect(text).toContain('Bravo');
    expect(text).toContain('Charlie');
    expect(text).toContain('Delta');
    expect(text).toContain('Echo');
    expect(text).toContain('Landmark One');
    expect(text).toContain('Landmark Two');
    expect(text).toContain('Landmark Three');
    expect(text).toContain('Landmark Four');
    expect(text).toContain('加油站');
    expect(text).toContain('收费站');
  });

  it('uses the pickup leg until cargo is loaded, then switches to delivery', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-nav-pickup-')),
      timezone: 'Asia/Hong_Kong',
    });
    const t = makeTelemetry();
    t.job.active = true;
    t.job.cargoLoaded = false;
    t.job.sourceCity = 'Brussel';
    t.job.sourceCityId = 'brussel';
    t.job.destinationCity = 'Eindhoven';
    t.job.destinationCityId = 'eindhoven';
    t.job.plannedDistanceKm = 151;
    t.truck.navDistanceM = 1200;
    (world as unknown as { latest: Ets2Telemetry }).latest = t;
    const internal = world as unknown as {
      maybeNavigation(value: Ets2Telemetry): void;
      navPhase: string | null;
      navDestination: string | null;
    };
    internal.maybeNavigation(t);
    expect(internal.navPhase).toBe('pickup');
    expect(internal.navDestination).toBe('Brussel');
    expect(world.envPromptVars()?.['ets2.nav']).toContain('取货点');
    expect(world.envPromptVars()?.['ets2.nav']).toContain('布鲁塞尔');
    expect(world.envPromptVars()?.['ets2.nav']).not.toContain('Eindhoven');

    t.job.cargoLoaded = true;
    t.truck.navDistanceM = 120000;
    internal.maybeNavigation(t);
    expect(internal.navPhase).toBe('delivery');
    expect(internal.navDestination).toBe('Eindhoven');
    expect(world.envPromptVars()?.['ets2.nav']).toContain('埃因霍温');
  });

  it('answers which facilities are ahead on the route', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ets2-ahead-'));
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir,
      timezone: 'Asia/Hong_Kong',
    });
    writeFileSync(
      join(dataDir, 'ets2-custom-pois.json'),
      JSON.stringify({
        points: [
          { type: 'fuel', name: '前方加油站', x: 5000, z: 0 },
          { type: 'toll', name: '前方收费站', x: 8000, z: 0 },
        ],
      }),
    );
    const internal = world as unknown as {
      routeFollower: RouteFollower;
      routeDisplayScale: number;
      aheadText(args: Record<string, unknown>): string;
    };
    internal.routeFollower = new RouteFollower([{ x: 0, z: 0 }, { x: 10000, z: 0 }]);
    internal.routeDisplayScale = 1;
    const text = internal.aheadText({ types: ['fuel', 'toll'], maxKm: 20, limit: 5 });
    expect(text).toContain('前方加油站');
    expect(text).toContain('5.0 公里');
    expect(text).toContain('前方收费站');
    expect(text).toContain('8.0 公里');
  });

  it('emits one route brief after cargo is loaded', () => {
    const world = new Ets2World({
      cfg: { ...ETS2_DEFAULTS },
      dataDir: mkdtempSync(join(tmpdir(), 'ets2-route-brief-')),
      timezone: 'Asia/Hong_Kong',
    });
    const events: Array<{ type: string; text: string }> = [];
    (world as unknown as { host: unknown }).host = {
      pushEvent: async (event: { type: string; text: string }) => events.push(event),
      log: { info() {}, warn() {} },
    };
    const t = makeTelemetry();
    t.job.active = true;
    t.job.cargoLoaded = true;
    t.job.sourceCity = 'Brussel';
    t.job.destinationCity = 'Eindhoven';
    t.job.plannedDistanceKm = 151;
    const internal = world as unknown as {
      maybeRouteBrief(value: Ets2Telemetry, routeKey: string): void;
      routeFollower: RouteFollower;
    };
    internal.routeFollower = new RouteFollower([
      { x: 0, z: 0 },
      { x: 10000, z: 0 },
    ]);
    internal.maybeRouteBrief(t, 'delivery|test');
    internal.maybeRouteBrief(t, 'delivery|test');
    expect(events.filter((event) => event.type === 'ets2.route-brief')).toHaveLength(1);
    expect(events[0]?.text).toContain('货物已装载');
    expect(events[0]?.text).toContain('151.0 公里');
  });
});
