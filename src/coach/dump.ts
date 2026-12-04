/**
 * Reads the configuration/gameplay dump written by scs_direct_telemetry.dll.
 *
 * The DLL chooses the location at runtime: CORTICO_ETS2_DUMP, then
 * %LOCALAPPDATA%\cortico-ets2\scs_sdk_dump.log, then its own directory. The
 * read side probes the same places (plus the legacy 1.3.1 path) instead of
 * assuming a fixed drive letter.
 *
 * The plugin's JSON only keeps the last stop pair. The dump contains every
 * bus_job attribute, including all stages, so it is the source for the full
 * coach route and for gameplay events that the JSON does not expose
 * (fines, tolls, ferries, deliveries, cancellations).
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { emptyCoach, type CoachStage, type CoachState } from './types.ts';

/**
 * Old 1.3.1-era location. Kept only as a last-resort probe so a machine that
 * still runs the legacy DLL keeps working.
 */
export const LEGACY_DUMP_PATH = 'D:\\html\\Overlay\\scs_sdk_dump.log';

/**
 * Candidate dump locations, most specific first. Mirrors ResolveDumpPath() in
 * plugin.cpp: explicit config -> env override -> %LOCALAPPDATA% -> legacy path.
 */
export function dumpPathCandidates(configured?: string): string[] {
  const paths: string[] = [];
  const explicit = (configured ?? '').trim();
  if (explicit) paths.push(explicit);
  const fromEnv = (process.env.CORTICO_ETS2_DUMP ?? '').trim();
  if (fromEnv) paths.push(fromEnv);
  const localAppData = (process.env.LOCALAPPDATA ?? '').trim();
  if (localAppData) paths.push(join(localAppData, 'cortico-ets2', 'scs_sdk_dump.log'));
  paths.push(LEGACY_DUMP_PATH);
  return [...new Set(paths)];
}

export const DEFAULT_DUMP_PATH = dumpPathCandidates()[0]!;

export interface DumpGameplay {
  id: string;
  at: string;
  attrs: Record<string, string>;
}

export interface DumpSnapshot {
  /** False when no dump file could be found, so callers can fall back. */
  available: boolean;
  bus: CoachState | null;
  gameplay: DumpGameplay[];
}

interface DumpAttr {
  name: string;
  type: number;
  value: string;
}

interface DumpBlock {
  at: string;
  kind: string;
  id: string;
  attrs: DumpAttr[];
  line: number;
}

const HEADER =
  /^\[(\d\d:\d\d:\d\d\.\d+)\]\s+\[(\w+)\]\s+ID='([^']*)'/;

function parseAttr(line: string): DumpAttr | null {
  const nameStart = line.indexOf("'");
  if (nameStart < 0) return null;
  const nameEnd = line.indexOf("'", nameStart + 1);
  if (nameEnd < 0) return null;
  const typeStart = line.indexOf('(type=', nameEnd);
  const typeEnd = typeStart >= 0 ? line.indexOf(')', typeStart) : -1;
  const arrow = line.indexOf('-> ', nameEnd);
  if (arrow < 0) return null;
  return {
    name: line.slice(nameStart + 1, nameEnd),
    type: typeStart >= 0 && typeEnd > typeStart
      ? Number(line.slice(typeStart + 6, typeEnd))
      : 0,
    value: line.slice(arrow + 3).trim(),
  };
}

function stringValue(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"')) {
    const end = value.lastIndexOf('"');
    if (end > 0) return value.slice(1, end);
  }
  return value;
}

function numberValue(raw: string): number {
  const value = raw.trim().split(' ')[0] ?? '';
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseBlocks(lines: string[]): DumpBlock[] {
  const blocks: DumpBlock[] = [];
  let current: DumpBlock | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const header = line.match(HEADER);
    if (header) {
      if (current) blocks.push(current);
      current = {
        at: header[1]!,
        kind: header[2]!,
        id: header[3]!,
        attrs: [],
        line: index,
      };
      continue;
    }
    if (current && line.trimStart().startsWith('attr:')) {
      const attr = parseAttr(line);
      if (attr) current.attrs.push(attr);
    }
  }
  if (current) blocks.push(current);
  return blocks;
}

function busFromBlock(block: DumpBlock): CoachState | null {
  if (!block.attrs.length) {
    // SCS clears bus_job with an attribute-less config block when the coach
    // job is cancelled or delivered. Return an available-but-inactive coach so
    // this "cleared" state overrides the stale route instead of falling
    // through to the JSON busJob fallback.
    const coach = emptyCoach();
    coach.available = true;
    coach.updatedAt = Date.now();
    return coach;
  }
  const coach = emptyCoach();
  coach.available = true;
  coach.updatedAt = Date.now();
  let stage: CoachStage | null = null;

  const pushStage = () => {
    if (!stage) return;
    const hasData =
      stage.source.name || stage.destination.name || stage.source.id || stage.destination.id;
    if (hasData) coach.stages.push(stage);
    stage = null;
  };

  for (const attr of block.attrs) {
    const text = stringValue(attr.value);
    const num = numberValue(attr.value);
    switch (attr.name) {
      case 'bus.stages.count':
        coach.stagesCount = num;
        break;
      case 'bus.stages.current':
        coach.stageIndex = num;
        break;
      case 'income':
        coach.income = num;
        break;
      case 'planned_distance.km':
        coach.plannedDistanceKm = num;
        break;
      case 'bus_job.market':
        coach.market = text;
        break;
      case 'source_stop.type':
        pushStage();
        stage = {
          source: { id: '', name: '', type: text },
          destination: { id: '', name: '', type: '' },
          departurePlanned: 0,
          departureActual: 0,
          arrivalPlanned: 0,
          entering: 0,
          leaving: 0,
        };
        break;
      case 'source_stop.id':
        if (stage) stage.source.id = text;
        break;
      case 'source_stop.name':
        if (stage) stage.source.name = text;
        break;
      case 'destination_stop.type':
        if (stage) stage.destination.type = text;
        break;
      case 'destination_stop.id':
        if (stage) stage.destination.id = text;
        break;
      case 'destination_stop.name':
        if (stage) stage.destination.name = text;
        break;
      case 'source_stop.departure_time.planned':
        if (stage) stage.departurePlanned = num;
        break;
      case 'source_stop.departure_time.actual':
        if (stage) stage.departureActual = num;
        break;
      case 'destination_stop.arrival_time.planned':
        if (stage) stage.arrivalPlanned = num;
        break;
      case 'source_stop.entering_passengers.planned':
        if (stage) stage.entering = num;
        break;
      case 'destination_stop.leaving_passengers.planned':
        if (stage) stage.leaving = num;
        break;
      default:
        break;
    }
  }
  pushStage();

  coach.stagesCount = coach.stagesCount || coach.stages.length;
  coach.active = coach.stages.length > 0;
  if (coach.stageIndex >= coach.stagesCount) coach.stageIndex = Math.max(0, coach.stagesCount - 1);
  return coach;
}

/**
 * Tails the dump file. The first read only establishes the latest bus_job
 * configuration and skips old gameplay events; later reads return only new
 * gameplay blocks.
 */
export class DumpReader {
  private lastSize = -1;
  private lastMtime = -1;
  private lastBus: CoachState | null = null;
  private gameplaySeen = 0;
  private path: string;
  private candidates: string[];
  private missing = false;
  private lastProbeMs = 0;

  constructor(path?: string) {
    // An explicit path is used as-is; auto-discovery only applies by default.
    this.candidates = path ? [path] : dumpPathCandidates();
    this.path = this.candidates[0]!;
  }

  /** False when the last read could not find the dump anywhere. */
  get available(): boolean {
    return !this.missing;
  }

  /** Path currently being tailed, for user-facing warnings. */
  get currentPath(): string {
    return this.path;
  }

  /** Switches to the configured path, or back to auto-discovery when empty. */
  setPath(configured?: string): void {
    const explicit = (configured ?? '').trim();
    this.candidates = explicit ? [explicit] : dumpPathCandidates();
    this.path = this.candidates[0]!;
    this.lastSize = -1;
    this.lastMtime = -1;
    this.lastBus = null;
    this.gameplaySeen = 0;
    this.missing = false;
    this.lastProbeMs = 0;
  }

  /**
   * Picks the highest-priority candidate that exists. Runs at most every 2s so
   * a dump that appears later (or a higher-priority one that shows up) is
   * adopted without re-statting four paths on every poll.
   */
  private refreshPath(): void {
    const preferred = this.candidates.find((candidate) => existsSync(candidate)) ?? null;
    if (!preferred) {
      this.missing = true;
      this.path = this.candidates[0]!;
      this.lastBus = null;
      this.gameplaySeen = 0;
      return;
    }
    if (preferred !== this.path) {
      // A different file: restart the tail instead of diffing against it.
      this.path = preferred;
      this.lastSize = -1;
      this.lastMtime = -1;
      this.lastBus = null;
      this.gameplaySeen = 0;
    }
    this.missing = false;
  }

  read(): DumpSnapshot {
    const now = Date.now();
    if (now - this.lastProbeMs >= 2_000) {
      this.lastProbeMs = now;
      this.refreshPath();
    }
    if (this.missing) {
      return { available: false, bus: null, gameplay: [] };
    }
    let stat;
    try {
      stat = statSync(this.path);
    } catch {
      return { available: true, bus: this.lastBus, gameplay: [] };
    }
    if (stat.size === this.lastSize && stat.mtimeMs === this.lastMtime) {
      return { available: true, bus: this.lastBus, gameplay: [] };
    }
    let text = '';
    try {
      text = readFileSync(this.path, 'utf8');
    } catch {
      return { available: true, bus: this.lastBus, gameplay: [] };
    }
    const lines = text.split(/\r?\n/);
    const blocks = parseBlocks(lines);

    let latestBus: DumpBlock | null = null;
    for (const block of blocks) {
      if (block.kind === 'CONFIG' && block.id === 'bus_job') latestBus = block;
    }
    this.lastBus = latestBus ? busFromBlock(latestBus) : null;

    let gameplay: DumpGameplay[] = [];
    const allGameplay = blocks.filter((block) => block.kind === 'GAMEPLAY');
    if (this.lastSize < 0 || stat.size < this.lastSize) {
      // First read / rotated file: do not replay old events.
      this.gameplaySeen = allGameplay.length;
    } else {
      gameplay = allGameplay.slice(this.gameplaySeen).map((block) => ({
        id: block.id,
        at: block.at,
        attrs: Object.fromEntries(
          block.attrs.map((attr) => [
            attr.name,
            attr.type === 12 ? stringValue(attr.value) : attr.value,
          ]),
        ),
      }));
      this.gameplaySeen = allGameplay.length;
    }

    this.lastSize = stat.size;
    this.lastMtime = stat.mtimeMs;
    return { available: true, bus: this.lastBus, gameplay };
  }
}
