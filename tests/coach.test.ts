import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ETS2_DEFAULTS } from '../src/config.ts';
import { DumpReader } from '../src/coach/dump.ts';
import { CoachTracker } from '../src/coach/tracker.ts';
import { emptyCoach, type CoachStage } from '../src/coach/types.ts';
import { parseJsonTelemetry } from '../src/telemetry.ts';
import { makeTelemetry } from './fake-telemetry.ts';

function stage(
  source: string,
  destination: string,
  departure: number,
  arrival: number,
  entering = 10,
  leaving = 5,
): CoachStage {
  return {
    source: { id: source.toLowerCase(), name: source, type: 'city' },
    destination: { id: destination.toLowerCase(), name: destination, type: 'city' },
    departurePlanned: departure,
    departureActual: departure,
    arrivalPlanned: arrival,
    entering,
    leaving,
  };
}

const DUMP_HEADER = `[00:00:01.000] [CONFIG] ID='bus_job'
  attr: 'bus.stages.count' (type=3) -> 2 (u32)
  attr: 'bus.stages.current' (type=3) -> 0 (u32)
  attr: 'income' (type=4) -> 17505 (u64)
  attr: 'planned_distance.km' (type=3) -> 1034 (u32)
  attr: 'bus_job.market' (type=12) -> "company_job" (string)
  attr: 'source_stop.type' (type=12) -> "city" (string)
  attr: 'source_stop.id' (type=12) -> "zaragoza" (string)
  attr: 'source_stop.name' (type=12) -> "萨拉戈萨" (string)
  attr: 'destination_stop.type' (type=12) -> "city" (string)
  attr: 'destination_stop.id' (type=12) -> "madrid" (string)
  attr: 'destination_stop.name' (type=12) -> "马德里" (string)
  attr: 'source_stop.departure_time.planned' (type=3) -> 100 (u32)
  attr: 'destination_stop.arrival_time.planned' (type=3) -> 200 (u32)
  attr: 'source_stop.entering_passengers.planned' (type=3) -> 21 (u32)
  attr: 'destination_stop.leaving_passengers.planned' (type=3) -> 9 (u32)
  attr: 'source_stop.type' (type=12) -> "city" (string)
  attr: 'source_stop.id' (type=12) -> "madrid" (string)
  attr: 'source_stop.name' (type=12) -> "马德里" (string)
  attr: 'destination_stop.type' (type=12) -> "city" (string)
  attr: 'destination_stop.id' (type=12) -> "algeciras" (string)
  attr: 'destination_stop.name' (type=12) -> "阿尔赫西拉斯" (string)
  attr: 'source_stop.departure_time.planned' (type=3) -> 220 (u32)
  attr: 'destination_stop.arrival_time.planned' (type=3) -> 400 (u32)
  attr: 'source_stop.entering_passengers.planned' (type=3) -> 29 (u32)
  attr: 'destination_stop.leaving_passengers.planned' (type=3) -> 36 (u32)
`;

describe('coach dump reader', () => {
  it('rebuilds all stages and tails new gameplay events', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ets2-coach-dump-'));
    const path = join(dir, 'scs_sdk_dump.log');
    writeFileSync(path, DUMP_HEADER);
    const reader = new DumpReader(path);
    const first = reader.read();
    expect(first.bus?.active).toBe(true);
    expect(first.bus?.stagesCount).toBe(2);
    expect(first.bus?.market).toBe('company_job');
    expect(first.bus?.stages.map((item) => item.destination.name)).toEqual(['马德里', '阿尔赫西拉斯']);
    expect(first.bus?.stages[0]?.entering).toBe(21);
    expect(first.gameplay).toEqual([]);

    appendFileSync(path, `[00:00:02.000] [GAMEPLAY] ID='player.fined'\n  attr: 'fine.offence' (type=12) -> "speeding" (string)\n  attr: 'fine.amount' (type=5) -> 500 (s64)\n`);
    const second = reader.read();
    expect(second.gameplay.map((event) => event.id)).toEqual(['player.fined']);
    expect(second.gameplay[0]?.attrs['fine.amount']).toBe('500 (s64)');
  });

  it('treats an attribute-less bus_job block as a cleared job', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ets2-coach-dump-'));
    const path = join(dir, 'scs_sdk_dump.log');
    writeFileSync(path, DUMP_HEADER);
    const reader = new DumpReader(path);
    expect(reader.read().bus?.active).toBe(true);

    // Cancellation: SCS re-sends bus_job with no attributes.
    appendFileSync(path, `[00:00:03.000] [CONFIG] ID='bus_job'\n`);
    const cleared = reader.read();
    expect(cleared.bus).not.toBeNull();
    expect(cleared.bus?.available).toBe(true);
    expect(cleared.bus?.active).toBe(false);
    expect(cleared.bus?.stages).toEqual([]);
  });
});

describe('coach JSON telemetry mapping', () => {
  it('uses the dump route and keeps the truck job empty for a bus job', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ets2-coach-json-'));
    const path = join(dir, 'dump.log');
    writeFileSync(path, DUMP_HEADER);
    const dump = new DumpReader(path).read();
    const raw = {
      srv: { connected: true, paused: false, game: 'ets2' },
      cfg: {
        game: 'ets2',
        active: true,
        hasJob: true,
        truck: { brand: 'MAN', name: "Lion's Coach", id: 'man.lions' },
        source: { city: '萨拉戈萨' },
        destination: { city: '马德里' },
        bus: { satisfaction: 0.67 },
        cargo: { name: 'Passengers', mass: 0 },
        planned_distance: { km: 1034 },
        income: 17505,
        job: { busJob: true, market: 'company_job', cargoLoaded: false },
      },
      tel: {
        speedMs: 20,
        fuel: 100,
        fuelCap: 200,
        adblue: 10,
        adblueCap: 20,
        navDist: 50000,
        navTime: 3600,
        gameTime: 600,
        scale: 19,
        wEngine: 0.1,
        wTrans: 0.1,
        wCabin: 0.1,
        wChassis: 0.1,
        wWheels: 0.1,
        busSat: 0.67,
      },
    };
    const t = parseJsonTelemetry(raw, { x: 1, y: 2, z: 3, heading: 0 }, dump);
    expect(t.connected).toBe(true);
    expect(t.truck.speedKmh).toBeCloseTo(72, 3);
    expect(t.truck.world).toEqual({ x: 1, y: 2, z: 3, heading: 0 });
    expect(t.job.active).toBe(false);
    expect(t.coach.active).toBe(true);
    expect(t.coach.stages).toHaveLength(2);
    expect(t.coach.market).toBe('company_job');
    expect(t.coach.satisfaction).toBeCloseTo(0.67, 2);
  });

  it('maps a truck job and gameplay events from the new source', () => {
    const raw = {
      srv: { connected: true, paused: false, game: 'ets2' },
      cfg: {
        game: 'ets2',
        hasJob: true,
        truck: { brand: 'Scania', name: 'R 450', id: 'scania.r' },
        source: { city: '柏林', company: 'Posped' },
        destination: { city: '汉堡', company: 'Tradeaux' },
        cargo: { name: '冷冻食品', mass: 18000 },
        planned_distance: { km: 286 },
        income: 24500,
        job: { busJob: false, cargoLoaded: true },
      },
      tel: {
        speedMs: 22,
        fuel: 400,
        fuelCap: 700,
        navDist: 236000,
        navTime: 11760,
        gameTime: 1000,
        scale: 19,
        wEngine: 0.1,
        wTrans: 0.1,
        wCabin: 0.1,
        wChassis: 0.1,
        wWheels: 0.1,
      },
    };
    const t = parseJsonTelemetry(raw, null, {
      bus: null,
      gameplay: [{
        id: 'player.fined',
        at: '00:00:02.000',
        attrs: { 'fine.offence': 'speeding', 'fine.amount': '500 (s64)' },
      }],
    });
    expect(t.job.active).toBe(true);
    expect(t.job.destinationCity).toBe('汉堡');
    expect(t.coach.active).toBe(false);
    expect(t.events.special.fined).toBe(true);
    expect(t.events.fine.amount).toBe(500);
    expect(t.events.fine.offence).toBe('speeding');
  });

  it('does not fabricate a ghost coach job after cancellation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ets2-coach-cancel-'));
    const path = join(dir, 'dump.log');
    writeFileSync(path, DUMP_HEADER);
    const reader = new DumpReader(path);
    expect(reader.read().bus?.active).toBe(true);

    // Cancellation: empty bus_job config + cancelled gameplay event.
    appendFileSync(path, `[00:00:03.000] [CONFIG] ID='bus_job'\n[00:00:03.000] [GAMEPLAY] ID='bus_job.cancelled'\n  attr: 'cancel.penalty' (type=13) -> 12000 (s64)\n`);
    const dump = reader.read();
    // The plugin keeps busJob=true with empty stops after cancellation.
    const raw = {
      srv: { connected: true, paused: false, game: 'ets2' },
      cfg: {
        game: 'ets2',
        hasJob: false,
        truck: { brand: 'MAN', name: "Lion's Coach", id: 'man.lions' },
        source: {},
        destination: {},
        job: { busJob: true, market: '', cargoLoaded: false },
      },
      tel: { speedMs: 0, fuel: 100, fuelCap: 200, busSat: 0 },
    };
    const t = parseJsonTelemetry(raw, null, dump);
    expect(t.coach.active).toBe(false);
    expect(t.coach.stages).toEqual([]);
    expect(t.coach.end).toBe('cancelled');
    expect(t.coach.endPenalty).toBe(12000);
    expect(t.job.active).toBe(false);
  });

  it('keeps the busJob fallback silent without stop names', () => {
    const raw = {
      srv: { connected: true, paused: false, game: 'ets2' },
      cfg: {
        game: 'ets2',
        hasJob: false,
        truck: { brand: 'MAN', name: "Lion's Coach" },
        source: {},
        destination: {},
        job: { busJob: true, cargoLoaded: false },
      },
      tel: { speedMs: 0, fuel: 100, fuelCap: 200 },
    };
    const t = parseJsonTelemetry(raw, null, { bus: null, gameplay: [] });
    expect(t.coach.active).toBe(false);
    expect(t.coach.stages).toEqual([]);
  });
});

describe('coach announcement tracker', () => {
  it('announces start, stages, satisfaction zero and finish', () => {
    const tracker = new CoachTracker();
    const t = makeTelemetry();
    t.coach = {
      ...emptyCoach(),
      available: true,
      active: true,
      market: 'company_job',
      stages: [stage('萨拉戈萨', '马德里', 100, 200), stage('马德里', '阿尔赫西拉斯', 220, 400)],
      stagesCount: 2,
      stageIndex: 0,
      satisfaction: 0.8,
      income: 17505,
      plannedDistanceKm: 1034,
    };
    const cfg = {
      coachAnnounceEnabled: true,
      coachStageAnnounceEnabled: true,
      coachRouteBriefEnabled: true,
      coachSatisfactionAlertEnabled: true,
    };
    const start = tracker.update(t, cfg);
    expect(start.map((event) => event.kind)).toEqual(['coach_job_started', 'coach_route_brief']);
    expect(start[0]?.text).toContain('萨拉戈萨');
    expect(start[0]?.text).toContain('阿尔赫西拉斯');

    t.coach.stageIndex = 1;
    t.truck.navDistanceM = 40000;
    const moved = tracker.update(t, cfg);
    expect(moved.map((event) => event.kind)).toContain('coach_stage_departed');
    expect(moved.some((event) => event.text.includes('第 2/2 段'))).toBe(true);

    t.coach.satisfaction = 0;
    const zero = tracker.update(t, cfg);
    expect(zero.map((event) => event.kind)).toEqual(['coach_satisfaction_zero']);
    const again = tracker.update(t, cfg);
    expect(again).toEqual([]);

    t.coach.active = false;
    t.coach.end = 'delivered';
    const finished = tracker.update(t, cfg);
    expect(finished.map((event) => event.kind)).toEqual(['coach_job_finished']);
    expect(finished[0]?.text).toContain('阿尔赫西拉斯');
  });

  it('announces cancellation with the penalty and no ghost route', () => {
    const tracker = new CoachTracker();
    const t = makeTelemetry();
    t.coach = {
      ...emptyCoach(),
      available: true,
      active: true,
      market: 'company_job',
      stages: [stage('雅典', '拉米亚', 100, 200), stage('拉米亚', '塞萨洛尼基', 220, 400)],
      stagesCount: 2,
      stageIndex: 0,
      satisfaction: 0.8,
      income: 13058,
      plannedDistanceKm: 762,
    };
    const cfg = {
      coachAnnounceEnabled: true,
      coachStageAnnounceEnabled: true,
      coachRouteBriefEnabled: true,
      coachSatisfactionAlertEnabled: true,
    };
    tracker.update(t, cfg);

    // Cancellation: the config is cleared and the gameplay event arrives.
    t.coach = { ...emptyCoach(), available: true, active: false, end: 'cancelled', endPenalty: 12000 };
    const cancelled = tracker.update(t, cfg);
    expect(cancelled.map((event) => event.kind)).toEqual(['coach_job_cancelled']);
    expect(cancelled[0]?.text).toContain('客运任务取消');
    expect(cancelled[0]?.text).toContain('12,000');
    expect(cancelled[0]?.text).not.toContain('?');

    // Stays quiet afterwards.
    expect(tracker.update(t, cfg)).toEqual([]);
  });

  it('treats a cleared config on the last stage as finished, not cancelled', () => {
    const tracker = new CoachTracker(0);
    const t = makeTelemetry();
    t.coach = {
      ...emptyCoach(),
      available: true,
      active: true,
      market: 'company_job',
      stages: [stage('雅典', '拉米亚', 100, 200), stage('拉米亚', '塞萨洛尼基', 220, 400)],
      stagesCount: 2,
      stageIndex: 1,
      satisfaction: 0.95,
      income: 13058,
      plannedDistanceKm: 762,
    };
    const cfg = {
      coachAnnounceEnabled: true,
      coachStageAnnounceEnabled: true,
      coachRouteBriefEnabled: true,
      coachSatisfactionAlertEnabled: true,
    };
    tracker.update(t, cfg);
    t.coach = { ...emptyCoach(), available: true, active: false, end: null };
    const finished = tracker.update(t, cfg);
    expect(finished.map((event) => event.kind)).toEqual(['coach_job_finished']);
    expect(finished[0]?.text).toContain('塞萨洛尼基');
    expect(finished[0]?.text).toContain('95%');
  });
});

describe('world placement from the merged plugin', () => {
  const rawWith = (world: unknown) => ({
    srv: { connected: true, paused: false, game: 'ets2' },
    cfg: { game: 'ets2', truck: { brand: 'MAN', name: 'Coach' }, job: {} },
    tel: { speedMs: 0, fuel: 100, fuelCap: 200, world },
  });

  it('reads coordinates from tel.world when the legacy plugin is gone', () => {
    const t = parseJsonTelemetry(
      rawWith({ valid: true, x: -57522.143631, y: 31.967615, z: 45095.038689, heading: 0.211392 }),
      null,
      { bus: null, gameplay: [] },
    );
    expect(t.truck.world.x).toBeCloseTo(-57522.143631, 4);
    expect(t.truck.world.z).toBeCloseTo(45095.038689, 4);
    expect(t.truck.world.heading).toBeCloseTo(0.211392 * Math.PI * 2, 4);
    expect(t.meta?.positionAvailable).toBe(true);
  });

  it('falls back to the legacy shared memory when world.valid is false', () => {
    const t = parseJsonTelemetry(
      rawWith({ valid: false, x: 0, y: 0, z: 0, heading: 0 }),
      { x: 1, y: 2, z: 3, heading: 0.5 },
      { bus: null, gameplay: [] },
    );
    expect(t.truck.world).toEqual({ x: 1, y: 2, z: 3, heading: 0.5 });
    expect(t.meta?.positionAvailable).toBe(true);
  });

  it('reports no position when neither source is available', () => {
    const t = parseJsonTelemetry(rawWith(undefined), null, { bus: null, gameplay: [] });
    expect(t.meta?.positionAvailable).toBe(false);
  });
});
