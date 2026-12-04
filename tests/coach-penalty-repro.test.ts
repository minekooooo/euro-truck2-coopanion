// Temporary repro: real dump data through DumpReader -> parseJsonTelemetry -> CoachTracker.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, appendFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DumpReader, dumpPathCandidates } from '../src/coach/dump.ts';
import { parseJsonTelemetry } from '../src/telemetry.ts';
import { CoachTracker } from '../src/coach/tracker.ts';

// Follows the same discovery order as the reader so this repro keeps working
// after the dump moved out of D:\html\Overlay.
const srcPath = dumpPathCandidates().find((candidate) => existsSync(candidate)) ?? null;
const src = srcPath ? readFileSync(srcPath, 'utf8') : '';
const lines = src.split(/\r?\n/);

let cfgIdx = -1;
for (let i = 0; i < lines.length; i++) {
  if (lines[i]?.includes("[04:33:32.473] [CONFIG] ID='bus_job'")) { cfgIdx = i; break; }
}
// The real dump log rotates between game sessions; skip when the marker is gone.
const hasMarker = cfgIdx >= 0;

const rawActive = {
  srv: { connected: true, paused: false, game: 'ets2' },
  cfg: { game: 'ets2', hasJob: true, job: { busJob: true, market: 'company_job', cargoLoaded: true } },
  tel: { speedMs: 10, fuel: 100, fuelCap: 300, busSat: 0.9 },
};
const rawCancelled = {
  srv: { connected: true, paused: false, game: 'ets2' },
  cfg: { game: 'ets2', hasJob: false, job: { busJob: true, market: '', cargoLoaded: false } },
  tel: { speedMs: 0, fuel: 100, fuelCap: 300, busSat: 0 },
};
const cfg = {
  coachAnnounceEnabled: true,
  coachStageAnnounceEnabled: true,
  coachRouteBriefEnabled: true,
  coachSatisfactionAlertEnabled: true,
};

describe.skipIf(!hasMarker)('coach penalty repro (real dump)', () => {
  it('scenario A: single read after both writes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-pen-a-'));
    const path = join(dir, 'dump.log');
    writeFileSync(path, lines.slice(0, cfgIdx).join('\n') + '\n');
    const reader = new DumpReader(path);
    const before = reader.read();
    console.log('read#1: active =', before.bus?.active, 'stages =', before.bus?.stages.length);

    appendFileSync(path, lines.slice(cfgIdx, cfgIdx + 4).join('\n') + '\n');
    const after = reader.read();
    console.log('read#2: active =', after.bus?.active, 'gameplay =', after.gameplay.map((g) => g.id),
      'penalty attr =', after.gameplay[0]?.attrs['cancel.penalty']);

    const tracker = new CoachTracker();
    tracker.update(parseJsonTelemetry(rawActive, null, before), cfg);
    const t2 = parseJsonTelemetry(rawCancelled, null, after);
    console.log('coach: end =', t2.coach.end, 'endPenalty =', t2.coach.endPenalty);
    const events = tracker.update(t2, cfg);
    console.log('events:', events.map((e) => e.text));
  });

  it('scenario B: race - CONFIG read first, gameplay one poll later (now waits)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-pen-b-'));
    const path = join(dir, 'dump.log');
    writeFileSync(path, lines.slice(0, cfgIdx).join('\n') + '\n');
    const reader = new DumpReader(path);
    const tracker = new CoachTracker();
    tracker.update(parseJsonTelemetry(rawActive, null, reader.read()), cfg);

    appendFileSync(path, `[04:33:32.473] [CONFIG] ID='bus_job'\n`);
    const mid = reader.read();
    console.log('mid: active =', mid.bus?.active, 'gameplay =', mid.gameplay.length);
    const tMid = parseJsonTelemetry(rawCancelled, null, mid);
    console.log('mid coach: end =', tMid.coach.end, 'endPenalty =', tMid.coach.endPenalty);
    const eMid = tracker.update(tMid, cfg);
    console.log('mid events (should be empty, waiting):', eMid.map((e) => e.text));
    expect(eMid).toEqual([]);

    // A few waiting polls with no new data.
    const idle = reader.read();
    const eIdle = tracker.update(parseJsonTelemetry(rawCancelled, null, idle), cfg);
    expect(eIdle).toEqual([]);

    // Gameplay event arrives one poll later.
    appendFileSync(path, `[04:33:32.474] [GAMEPLAY] ID='bus_job.cancelled'\n  attr: 'cancel.penalty' (type=13) -> 12000 (s64)\n`);
    const late = reader.read();
    console.log('late: gameplay =', late.gameplay.map((g) => g.id), 'penalty =', late.gameplay[0]?.attrs['cancel.penalty']);
    const tLate = parseJsonTelemetry(rawCancelled, null, late);
    console.log('late coach: end =', tLate.coach.end, 'endPenalty =', tLate.coach.endPenalty);
    const eLate = tracker.update(tLate, cfg);
    console.log('late events (should carry penalty):', eLate.map((e) => e.text));
    expect(eLate.map((e) => e.kind)).toEqual(['coach_job_cancelled']);
    expect(eLate[0]!.text).toContain('违约金 €12,000');
  });

  it('scenario C: no gameplay event ever arrives - announces after grace period', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-pen-c-'));
    const path = join(dir, 'dump.log');
    writeFileSync(path, lines.slice(0, cfgIdx).join('\n') + '\n');
    const reader = new DumpReader(path);
    const tracker = new CoachTracker(120);
    tracker.update(parseJsonTelemetry(rawActive, null, reader.read()), cfg);

    appendFileSync(path, `[04:33:32.473] [CONFIG] ID='bus_job'\n`);
    const cleared = reader.read();
    const t = parseJsonTelemetry(rawCancelled, null, cleared);
    // First tick: holds the announcement.
    expect(tracker.update(t, cfg)).toEqual([]);
    // Grace expires -> plain cancellation announcement (no penalty info).
    await new Promise((resolve) => setTimeout(resolve, 150));
    const events = tracker.update(t, cfg);
    console.log('grace-expired events:', events.map((e) => e.text));
    expect(events.map((e) => e.kind)).toEqual(['coach_job_cancelled']);
    expect(events[0]!.text).not.toContain('违约金');
  });
});
