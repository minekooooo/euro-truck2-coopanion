import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DumpReader, LEGACY_DUMP_PATH, dumpPathCandidates } from '../src/coach/dump.ts';
import { parseJsonTelemetry, type NewTelemetryRaw } from '../src/telemetry.ts';

const savedDumpEnv = process.env.CORTICO_ETS2_DUMP;
const savedLocalAppData = process.env.LOCALAPPDATA;

afterEach(() => {
  if (savedDumpEnv === undefined) delete process.env.CORTICO_ETS2_DUMP;
  else process.env.CORTICO_ETS2_DUMP = savedDumpEnv;
  if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = savedLocalAppData;
});

function truckRaw(): NewTelemetryRaw {
  return {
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
}

describe('dump path resolution', () => {
  it('orders candidates explicit -> env -> LOCALAPPDATA -> legacy', () => {
    process.env.CORTICO_ETS2_DUMP = 'E:\\custom\\dump.log';
    process.env.LOCALAPPDATA = 'C:\\Users\\Ada\\AppData\\Local';

    expect(dumpPathCandidates('F:\\explicit.log')[0]).toBe('F:\\explicit.log');

    const auto = dumpPathCandidates();
    expect(auto[0]).toBe('E:\\custom\\dump.log');
    expect(auto[1]).toBe(join('C:\\Users\\Ada\\AppData\\Local', 'cortico-ets2', 'scs_sdk_dump.log'));
    expect(auto).toContain(LEGACY_DUMP_PATH);
  });

  it('falls back to the legacy path when no env override exists', () => {
    delete process.env.CORTICO_ETS2_DUMP;
    delete process.env.LOCALAPPDATA;
    expect(dumpPathCandidates()).toEqual([LEGACY_DUMP_PATH]);
  });
});

describe('DumpReader availability', () => {
  it('reports a missing dump instead of throwing, and recovers on setPath', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ets2-missing-dump-'));
    const missing = join(dir, 'nope.log');
    const reader = new DumpReader(missing);

    expect(reader.read()).toEqual({ available: false, bus: null, gameplay: [] });
    expect(reader.available).toBe(false);
    expect(reader.currentPath).toBe(missing);

    const created = join(dir, 'scs_sdk_dump.log');
    writeFileSync(created, `[00:00:01.000] [GAMEPLAY] ID='player.fined'\n  attr: 'fine.amount' (type=13) -> 400 (s64)\n`);
    reader.setPath(created);
    expect(reader.available).toBe(true);
    // First read of a new file only establishes the baseline.
    expect(reader.read().gameplay).toEqual([]);
  });

  it('discovers the dump through the env override', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ets2-env-dump-'));
    const path = join(dir, 'scs_sdk_dump.log');
    writeFileSync(path, `[00:00:01.000] [CONFIG] ID='bus_job'\n  attr: 'bus.stages.count' (type=3) -> 1 (u32)\n`);
    process.env.CORTICO_ETS2_DUMP = path;

    const reader = new DumpReader();
    expect(reader.currentPath).toBe(path);
    expect(reader.read().bus?.stagesCount).toBe(1);
    expect(reader.available).toBe(true);
  });
});

describe('gameplay events from the JSON channel', () => {
  it('takes events from the dump ledger even when evt is empty', () => {
    // Regression: the DLL clears evt on every snapshot, so a 200 ms poll sees
    // "evt":[] almost always. The dump is append-only and must win.
    const raw = truckRaw();
    raw.evt = [];

    const telemetry = parseJsonTelemetry(raw, null, {
      available: true,
      bus: null,
      gameplay: [{ id: 'player.fined', at: '', attrs: { 'fine.offence': 'avoid_sleeping', 'fine.amount': '1000' } }],
    });
    expect(telemetry.events.special.fined).toBe(true);
    expect(telemetry.events.fine.amount).toBe(1000);
    expect(telemetry.events.fine.offence).toBe('avoid_sleeping');
  });

  it('ignores evt when the dump is available', () => {
    const raw = truckRaw();
    raw.evt = [{ id: 'player.fined', attrs: { 'fine.offence': 'crash', 'fine.amount': '400' } }];

    const telemetry = parseJsonTelemetry(raw, null, { available: true, bus: null, gameplay: [] });
    expect(telemetry.events.special.fined).toBe(false);
  });

  it('keeps working for an older DLL that only writes the dump', () => {
    const raw = truckRaw();
    const telemetry = parseJsonTelemetry(raw, null, {
      available: true,
      bus: null,
      gameplay: [{ id: 'job.cancelled', at: '', attrs: { 'cancel.penalty': '1200' } }],
    });
    expect(telemetry.events.special.jobCancelled).toBe(true);
    expect(telemetry.events.cancelled.penalty).toBe(1200);
  });

  it('falls back to evt when no dump file is available', () => {
    const raw = truckRaw();
    raw.evt = [
      { id: 'player.tollgate.paid', attrs: { 'pay.amount': '15' } },
      { id: 'player.use.ferry', attrs: { 'source.name': 'Rostock', 'target.name': 'Gedser', 'pay.amount': '90' } },
      { id: 'job.delivered', attrs: { revenue: '24500', 'distance.km': '286', 'cargo.damage': '0.02', 'earned.xp': '120' } },
    ];
    const telemetry = parseJsonTelemetry(raw, null, { available: false, bus: null, gameplay: [] });

    expect(telemetry.events.special.tollgate).toBe(true);
    expect(telemetry.events.toll.amount).toBe(15);
    expect(telemetry.events.special.ferry).toBe(true);
    expect(telemetry.events.ferry.target).toBe('Gedser');
    expect(telemetry.events.special.jobDelivered).toBe(true);
    expect(telemetry.events.delivery.revenue).toBe(24500);
    expect(telemetry.events.delivery.distanceKm).toBe(286);
  });

  it('reads the coach cancellation penalty from evt without a dump', () => {
    const raw = truckRaw();
    raw.cfg = { ...raw.cfg, job: { busJob: true } };
    raw.evt = [{ id: 'bus_job.cancelled', attrs: { 'cancel.penalty': '12000' } }];

    const telemetry = parseJsonTelemetry(raw, null, { available: false, bus: null, gameplay: [] });
    expect(telemetry.coach.end).toBe('cancelled');
    expect(telemetry.coach.endPenalty).toBe(12000);
  });

  it('delivers a fatigue fine that only exists in the dump', () => {    // Mirrors the 1.3.4 report: the DLL wrote the fine to the dump but the
    // snapshot carried "evt":[], and every fine/toll was lost.
    const dir = mkdtempSync(join(tmpdir(), 'ets2-fine-'));
    const file = join(dir, 'scs_sdk_dump.log');
    writeFileSync(file, `[00:00:01.000] [GAMEPLAY] ID='player.tollgate.paid'\n  attr: 'pay.amount' (type=13) -> 12 (s64)\n`);

    const reader = new DumpReader(file);
    reader.read(); // baseline: existing blocks are not replayed

    appendFileSync(
      file,
      `[23:44:36.213] [GAMEPLAY] ID='player.fined'\n` +
      `  attr: 'fine.offence' (type=12) -> "avoid_sleeping" (string)\n` +
      `  attr: 'fine.amount' (type=13) -> 1000 (s64)\n`,
    );
    const snapshot = reader.read();
    expect(snapshot.available).toBe(true);
    expect(snapshot.gameplay).toHaveLength(1);

    const raw = truckRaw();
    raw.evt = [];
    const t = parseJsonTelemetry(raw, null, snapshot);
    expect(t.events.special.fined).toBe(true);
    expect(t.events.fine.amount).toBe(1000);
    expect(t.events.fine.offence).toBe('avoid_sleeping');
  });

  it('adds up several fines that land in the same tick instead of keeping only the last', () => {
    // 报告里 22:10 一口气扣了 3 次 €400，旧逻辑只保留最后一笔。
    const raw = truckRaw();
    raw.evt = [];
    const telemetry = parseJsonTelemetry(raw, null, {
      available: true,
      bus: null,
      gameplay: [
        { id: 'player.fined', at: '', attrs: { 'fine.offence': 'crash', 'fine.amount': '400' } },
        { id: 'player.fined', at: '', attrs: { 'fine.offence': 'crash', 'fine.amount': '400' } },
        { id: 'player.fined', at: '', attrs: { 'fine.offence': 'crash', 'fine.amount': '400' } },
      ],
    });

    expect(telemetry.events.fine.count).toBe(3);
    expect(telemetry.events.fine.amount).toBe(1200);
    expect(telemetry.events.fine.offences.crash).toEqual({ amount: 1200, count: 3 });
  });

  it('adds up several tolls in the same tick and keeps the count', () => {
    const raw = truckRaw();
    raw.evt = [];
    const telemetry = parseJsonTelemetry(raw, null, {
      available: true,
      bus: null,
      gameplay: [
        { id: 'player.tollgate.paid', at: '', attrs: { 'pay.amount': '31' } },
        { id: 'player.tollgate.paid', at: '', attrs: { 'pay.amount': '31' } },
      ],
    });

    expect(telemetry.events.toll.count).toBe(2);
    expect(telemetry.events.toll.amount).toBe(62);
  });
});
