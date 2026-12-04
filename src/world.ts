/** The native Node World: SCS telemetry, events and radar, exposed to Coo. */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { Language } from 'cortico/core/language.ts';
import type {
  ConfigGroup,
  ToolDef,
  World,
  WorldHost,
  WorldLamp,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import { CityBook, type CityPoint } from './cities.ts';
import { CompanyBook } from './companySites.ts';
import { ETS2_CONFIG_GROUP, type Ets2ConfigSection } from './config.ts';
import { CountryBook, type CountryCrossing } from './countries.ts';
import { EventEngine, type GameEvent } from './events.ts';
import { DumpReader } from './coach/dump.ts';
import { CoachTracker, type CoachEvent } from './coach/tracker.ts';
import { emptyCoach } from './coach/types.ts';
import { gameKind, gameRegion, gameShort, gameTitle, type GameKind } from './game.ts';
import { inspectGameRoot, installScsTelemetry, type TelemetryInstallResult } from './installer.ts';
import { RadarBook } from './radar.ts';
import { requestRoute, RouteFollower } from './navigationClient.ts';
import {
  JsonTelemetryMemory,
  parseJsonTelemetry,
  parseTelemetry,
  parseWorldPosition,
  ScsSharedMemory,
  type Ets2Telemetry,
  type NewTelemetryRaw,
} from './telemetry.ts';
import { vehicleBrandName, vehicleIdentity } from './vehicles.ts';

export const ETS2_WORLD_ID = 'ets2-dafeiyu';

const ARRIVAL_COMPANY_RADIUS_M = 1000;
const ARRIVAL_CITY_MIN_RADIUS_M = 3000;

/**
 * Cross-restart duplicate guard. Coopanion may recreate the world while the
 * same job is still active; without this every restart replays the same
 * connection/job/route/coach lines. Keyed by event type + text.
 */
const ANNOUNCE_DEDUPE_MS: Record<string, number> = {
  'ets2.job-started': 10 * 60_000,
  'ets2.route-brief': 10 * 60_000,
  'ets2.vehicle-welcome': 10 * 60_000,
  'ets2.vehicle-start': 10 * 60_000,
  'ets2.nav-start-key': 10 * 60_000,
  'ets2.coach-started': 10 * 60_000,
  'ets2.coach-route': 10 * 60_000,
  'ets2.navigation': 5 * 60_000,
  'ets2.city-entered': 5 * 60_000,
  'ets2.city-visit': 5 * 60_000,
  'ets2.country-entered': 5 * 60_000,
  'ets2.state-entered': 5 * 60_000,
};
const ANNOUNCE_DEDUPE_MAX_AGE_MS = 24 * 60 * 60_000;
const ARRIVAL_CITY_MAX_RADIUS_M = 8000;
const ARRIVAL_SUPPRESS_MS = 8000;
const TELEPORT_JUMP_M = 1000;

interface FacilityPoint {
  type: 'fuel' | 'parking' | 'service';
  x: number;
  z: number;
}

interface LandmarkPoint {
  name: string;
  type: 'landmark' | 'viewpoint';
  x: number;
  z: number;
}
const ID = ETS2_WORLD_ID;
const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

export const TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  {
    name: 'ets2_status',
    description:
      'Read the current ETS2 / ATS telemetry snapshot: connection, speed, speed limit, gear, fuel, AdBlue, damage, odometer, job and navigation.',
    tags: ['read', 'snapshot'],
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'ets2_recent_events',
    description:
      'Return the most recent ETS2 / ATS events this World has reported (accident, speeding, fine, toll, job, radar, city, border, navigation, vehicle, connection).',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 30, description: 'How many events; default 8.' },
      },
    },
  },
  {
    name: 'ets2_radar_points',
    description:
      'List the nearest stored ETS2 / ATS radar/POI points (speed cameras, tolls, weigh stations, rail crossings, police, accident, fine) with distance from the truck.',
    tags: ['read', 'snapshot'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 30, description: 'How many points; default 10.' },
      },
    },
  },
  {
    name: 'ets2_ahead',
    description:
      'List facilities ahead on the current local route: fuel stations, parking/rest areas, service stations and toll booths, with distance ahead in kilometres and which side of the road they are on.',
    tags: ['read', 'snapshot'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        types: {
          type: 'array',
          items: { type: 'string', enum: ['fuel', 'parking', 'service', 'toll'] },
          description: 'Facility types to include; default all four.',
        },
        maxKm: {
          type: 'number',
          minimum: 1,
          maximum: 1000,
          description: 'Maximum distance ahead in kilometres; default 50.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'Maximum items to return; default 20.',
        },
      },
    },
  },
  {
    name: 'ets2_record_radar',
    description:
      'Record the truck’s current world position as a radar/POI point. Use when the driver passes a speed camera, toll, weigh station or similar place so it can warn next time.',
    tags: ['write'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['type'],
      properties: {
        type: {
          type: 'string',
          enum: ['speed_camera', 'toll', 'weigh', 'rail', 'police', 'accident', 'fine'],
          description: 'Kind of point to record.',
        },
        name: { type: 'string', description: 'Optional display name.' },
        radius_m: { type: 'integer', minimum: 50, maximum: 5000, description: 'Warning radius in metres.' },
      },
    },
  },
  {
    name: 'ets2_install_telemetry',
    description:
      'Install or repair the bundled merged telemetry plugin (scs_direct_telemetry.dll: truck, job, bus_job and world placement) in the ETS2 / ATS game folder. Use only after the driver chooses the game root.',
    tags: ['act'],
    barrierAfter: true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        game_root: {
          type: 'string',
          description: 'ETS2 / ATS root folder containing bin\\win_x64\\eurotrucks2.exe or amtrucks.exe. Omit to use the configured gameRoot.',
        },
      },
    },
  },
  {
    name: 'ets2_cities',
    description:
      'List locally recorded ETS2 / ATS cities with their distance from the truck, and show which city the truck is currently inside.',
    tags: ['read', 'snapshot'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many cities; default 15.' },
      },
    },
  },
  {
    name: 'ets2_record_city',
    description:
      'Record the truck’s current position as a city geofence. Use when the driver is in a city that is not learned automatically from a job.',
    tags: ['write'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'City name, e.g. Berlin or 柏林.' },
        radius_m: { type: 'integer', minimum: 200, maximum: 5000, description: 'City radius in metres; default 1500.' },
      },
    },
  },
  {
    name: 'ets2_coach_route',
    description:
      'Return the active coach (bus_job) route: every stage, planned departure/arrival times, boarding/alighting passengers and satisfaction.',
    tags: ['read', 'snapshot'],
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
];

export const ETS2_EVENT_TYPES: Record<string, string> = {
  job_started: 'ets2.job-started',
  job_delivered: 'ets2.job-delivered',
  job_cancelled: 'ets2.job-cancelled',
  speeding: 'ets2.speeding',
  low_fuel: 'ets2.low-fuel',
  accident: 'ets2.accident',
  cargo_damage: 'ets2.cargo-damage',
  fine: 'ets2.fine',
  tollgate: 'ets2.tollgate',
  ferry: 'ets2.ferry',
  train: 'ets2.train',
  refuel: 'ets2.refuel',
  coach_job_started: 'ets2.coach-started',
  coach_route_brief: 'ets2.coach-route',
  coach_stage_departed: 'ets2.coach-departed',
  coach_stage_arrived: 'ets2.coach-arrived',
  coach_satisfaction_zero: 'ets2.coach-satisfaction',
  coach_job_finished: 'ets2.coach-finished',
  coach_job_cancelled: 'ets2.coach-cancelled',
};

interface LoggedEvent {
  ts: string;
  kind: string;
  text: string;
}

export interface Ets2WorldOptions {
  cfg: Ets2ConfigSection;
  dataDir: string;
  timezone: string;
  /** Live config writer supplied by Coopanion, used by the installer panel. */
  persist?: (patch: Partial<Ets2ConfigSection>) => void;
}

function clampPoll(value: number): number {
  return Math.max(100, Math.min(2000, Math.round(Number(value) || 200)));
}

function fmt(value: number, digits = 0): string {
  return Number(value).toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

export class Ets2World implements World {
  readonly id = ID;
  private readonly shm = new ScsSharedMemory();
  private readonly jsonShm = new JsonTelemetryMemory();
  private lastOldShmAttempt = 0;
  private readonly dump = new DumpReader();
  private dumpWarned = false;
  private readonly coachTracker = new CoachTracker();
  private engine: EventEngine;
  private radar: RadarBook;
  private cities: CityBook;
  private countries: CountryBook;
  private companies: CompanyBook;
  private facilities: FacilityPoint[] = [];
  private garages: Array<{ x: number; z: number }> = [];
  private landmarks: LandmarkPoint[] = [];
  private activeLandmarkKey: string | null = null;
  private landmarkCooldownUntil = 0;
  private restAlerted = false;
  private resourceRouteWarned = false;
  private damageAlerted = false;
  private lastRestStopMin = 0;
  private game: GameKind = 'ets2';
  private readonly cityNames: Record<string, string> = {};
  private readonly regionNames: Record<string, string> = {};
  private readonly landmarkNames: Record<string, string> = {};
  private readonly vehicleWelcomeAnnounced = new Set<string>();
  /** 车辆启动播报的 600 ms 稳定期，用来等坐标先跟上换车/快速移动。 */
  private pendingWelcome: { identity: string; since: number } | null = null;
  private navDestination: string | null = null;
  private navPhase: 'pickup' | 'delivery' | null = null;
  private navPickupArrived = false;
  private navMilestones = new Set<number>();
  private navArrived = false;
  private navHadDistance = false;
  private navTotalKm = 0;
  private navProgressBucket = 0;
  private navVehicleKey: string | null = null;
  private navLastX: number | null = null;
  private navLastZ: number | null = null;
  private navArrivalSuppressedUntil = 0;
  private routeFollower: RouteFollower | null = null;
  private routeDistanceKm = 0;
  private routeDisplayScale = 1;
  private routeKey: string | null = null;
  private routeRequestSeq = 0;
  private lastRouteDestination: { name: string; x: number; z: number } | null = null;
  private lastJobRoutePublishedAt = 0;
  private jobRoutePublished = false;
  private coachNavStageKey: string | null = null;
  private readonly coachNavMilestones = new Set<number>();
  private coachNavHadDistance = false;
  private coachRoute: RouteFollower | null = null;
  private coachRouteStageKey: string | null = null;
  private coachRouteSeq = 0;
  private coachRouteRequestAt = 0;
  private coachStageRemainingKm: number | null = null;
  private coachRouteScale = 1;
  private coachRouteDistanceKm = 0;
  private coachRouteDestination: { name: string; x: number; z: number } | null = null;
  private coachRoutePublished = false;
  private lastFuelTruckKey = '';
  private fuelLastOdometerKm = 0;
  private fuelLastL = 0;
  private fuelSessionL = 0;
  private fuelSessionAt = 0;
  private fuelMovingPolls = 0;
  private routeOffRouteSince = 0;
  private routeOffRouteAnnounced = false;
  private routeBriefJobKey: string | null = null;
  private routeBriefDone = false;
  private routeReplanNotBefore = 0;
  private routeReplanCount = 0;
  private routeReplanBlocked = false;
  private routeReplanBlockedX = 0;
  private routeReplanBlockedZ = 0;
  private routeLastErrorAt = 0;
  private routeLastSuccessAt = 0;
  private routeLastError: string | null = null;
  private telemetryPushAt = 0;
  private telemetryPushInFlight = false;
  private mapService: ChildProcess | null = null;
  private mapServiceManualStop = false;
  private mapServiceOffline = false;
  private mapServiceState: 'offline' | 'starting' | 'online' | 'error' = 'offline';
  private mapServiceLastError: string | null = null;
  private mapServiceStarting: Promise<void> | null = null;
  private mapServiceRestartAt: number[] = [];
  private wasGameConnected = false;
  private gameDisconnectedAt = 0;
  private host: WorldHost | null = null;
  private timer: NodeJS.Timeout | null = null;
  private latest: Ets2Telemetry | null = null;
  private lastConnected: boolean | null = null;
  private events: LoggedEvent[] = [];
  private started = false;
  private lastInstall: (TelemetryInstallResult & { at: string }) | null = null;
  private readonly radarZoneHolds: Array<{ type: string; x: number; z: number; until: number }> = [];
  private announcedConnectionState: 'connected' | 'disconnected' | null = null;
  private connectionStateLoaded = false;

  constructor(private readonly opts: Ets2WorldOptions) {
    this.engine = new EventEngine(opts.cfg, this.game);
    this.loadLocalizedNames();
    this.radar = this.makeRadar(this.game);
    this.cities = this.makeCities(this.game);
    this.countries = this.makeCountries(this.game);
    this.companies = this.makeCompanies(this.game);
    this.garages = this.makeGarages(this.game);
    this.facilities = this.makeFacilities(this.game);
    this.landmarks = this.makeLandmarks(this.game);
  }

  private asset(name: string): string {
    return fileURLToPath(new URL(`../assets/${name}`, import.meta.url));
  }

  private loadLocalizedNames(): void {
    const path = this.asset('zh_names.json');
    if (!existsSync(path)) return;
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as {
        cities?: Record<string, string>;
        regions?: Record<string, string>;
      };
      for (const [key, value] of Object.entries(raw.cities ?? {})) {
        this.cityNames[key.toLowerCase()] = value;
      }
      for (const [key, value] of Object.entries(raw.regions ?? {})) {
        this.regionNames[key] = value;
        this.regionNames[key.toLowerCase()] = value;
      }
    } catch {
      // The optional Chinese-name overlay must never prevent the World loading.
    }
    try {
      const path = this.asset('landmarks_zh.json');
      if (existsSync(path)) {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;
        for (const [key, value] of Object.entries(raw)) this.landmarkNames[key] = value;
      }
    } catch {
      // Landmark translations are optional; raw names still work.
    }
  }

  private cityName(city: { token?: string; name: string }): string {
    const zh = this.cityNames[city.token?.toLowerCase() ?? ''];
    return zh ? `${zh}（${city.name}）` : city.name;
  }

  private regionName(name: string): string {
    const zh = this.regionNames[name] ?? this.regionNames[name.toLowerCase()];
    if (!zh) return name;
    const english = Object.entries(this.regionNames)
      .filter(([key, value]) => key !== name && value === zh && key.trim() && /^[\x20-\x7E]+$/.test(key))
      .map(([key]) => key)
      .find((key) => key[0] === key[0]?.toUpperCase() && key.includes(' ')) ??
      Object.entries(this.regionNames)
        .filter(([key, value]) => key !== name && value === zh && /^[\x20-\x7E]+$/.test(key))
        .map(([key]) => key)
        .find((key) => key[0] === key[0]?.toUpperCase()) ??
      name;
    return `${zh}（${english}）`;
  }

  /** 只要中文名，不带括号里的英文，用于拼接「城市（国家）」。 */
  private regionShort(name: string): string {
    return this.regionNames[name] ?? this.regionNames[name.toLowerCase()] ?? name;
  }

  /**
   * 车损只报车身四项；轮胎磨损明显时单独带出来，免得把「轮胎老化 27%」
   * 说成「整车撞坏 27%」（游戏里这两个数是分开的）。
   */
  private wearText(tr: Ets2Telemetry['truck'], detailed = false): string {
    const body = tr.damageMax * 100;
    const w = tr.wear;
    const wheels = w.wheels * 100;
    const detail = detailed
      ? `（发动机 ${fmt(w.engine * 100, 1)}%、变速箱 ${fmt(w.transmission * 100, 1)}%、驾驶室 ${fmt(w.cabin * 100, 1)}%、底盘 ${fmt(w.chassis * 100, 1)}%）`
      : '';
    const tire = wheels >= 5 && wheels > body + 1 ? `，轮胎 ${fmt(wheels, 1)}%` : '';
    return `车损 ${fmt(body, 1)}%${detail}${tire}`;
  }

  private cityLabelByName(name: string): string {
    const city = this.cities.list().find((c) =>
      c.name.toLowerCase() === name.toLowerCase() || c.token?.toLowerCase() === name.toLowerCase(),
    );
    return city ? this.cityName(city) : name;
  }

  private gameClock(gameTimeMin: number): string {
    if (!Number.isFinite(gameTimeMin) || gameTimeMin < 0) return '';
    const minutes = Math.floor(gameTimeMin) % 1440;
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  private formatDuration(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) return '时间未知';
    const minutes = Math.max(1, Math.round(seconds / 60));
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return h > 0 ? `${h} 小时 ${m} 分` : `${m} 分钟`;
  }

  /**
   * 导航 ETA 兜底：刚接单那一拍，游戏还没把新线路的剩余时间算出来，读到的
   * 往往还是上一单的残留值（比如 60 秒），就会播成「1409 公里，预计 1 分钟」。
   * 用距离反推平均车速，落在 10~160 km/h 之外就按 80 km/h 重新估。
   */
  private navEtaSeconds(navTimeS: number, distanceKm: number): number {
    const fallback = (Math.max(0, distanceKm) / 80) * 3600;
    if (!Number.isFinite(navTimeS) || navTimeS <= 0) return fallback;
    // 距离太短时，游戏给的秒数本来就会很跳，直接信它。
    if (distanceKm < 30) return navTimeS;
    const impliedKmh = distanceKm / (navTimeS / 3600);
    if (impliedKmh < 10 || impliedKmh > 160) return fallback;
    return navTimeS;
  }

  private navCorrectedKm(t: Ets2Telemetry, remainingKm: number): number {
    const delayS = Math.max(0, this.opts.cfg.navSpeechDelayS || 0);
    // SCS local.scale is game-seconds per real-second. The configured delay is
    // real seconds, so 5 s of speech at scale 15 covers 75 s of game time.
    const scale = Number.isFinite(t.localScale) && t.localScale > 1 ? t.localScale : 15;
    const traveledKm = (Math.max(0, t.truck.speedKmh) / 3600) * delayS * scale;
    return Math.max(0, remainingKm - traveledKm);
  }

  private navText(t: Ets2Telemetry): string {
    if (!t.connected) return '导航：无（遥测未连接）。';
    if (!t.job.active || !t.job.destinationCity) return '导航：无进行中任务。';
    const rawRemaining = t.truck.navDistanceM > 0
      ? t.truck.navDistanceM / 1000
      : this.navHadDistance
        ? 0
        : t.job.plannedDistanceKm;
    const remaining = this.navCorrectedKm(t, rawRemaining);
    const total = t.job.plannedDistanceKm > 0 ? t.job.plannedDistanceKm : rawRemaining;
    if (!t.job.cargoLoaded) {
      const pickup = t.job.sourceCity ? this.cityLabelByName(t.job.sourceCity) : '取货点';
      return `导航：前往取货点 ${pickup}，距取货点约 ${fmt(remaining, 1)} 公里，任务全程约 ${fmt(total, 1)} 公里，预计 ${this.formatDuration(this.navEtaSeconds(t.truck.navTimeS, remaining))}。`;
    }
    const destination = this.cityLabelByName(t.job.destinationCity);
    return `导航：目的地 ${destination}，剩余约 ${fmt(remaining, 1)} 公里，预计 ${this.formatDuration(this.navEtaSeconds(t.truck.navTimeS, remaining))}。`;
  }

  private announceCityEntry(enteredCity: CityPoint): void {
    const key = enteredCity.name.toLowerCase();
    // A restart can re-enter the same city; the short dedupe window keeps the
    // same announcement from firing twice in a row.
    if (this.shouldSkipAnnouncement('ets2.city-visit', `city:${enteredCity.token ?? key}`)) return;
    const city = this.cityName(enteredCity);
    const country = enteredCity.country ? this.regionShort(enteredCity.country) : '';
    this.pushEvent(
      'ets2.city-entered',
      `${this.short} 进入城市：${city}${country ? `（${country}）` : ''}`,
      'debounce',
      { kind: 'city', city, country: country || null },
    );
  }

  private announceCountryEntry(crossing: CountryCrossing): void {
    const countryName = this.regionName(crossing.country);
    const fromName = this.regionName(crossing.fromCountry);
    const from = fromName ? `（从${fromName}方向）` : '';
    this.pushEvent(
      this.game === 'ats' ? 'ets2.state-entered' : 'ets2.country-entered',
      `${this.short} 进入${this.region}：${countryName}${from}`,
      'debounce',
      {
        kind: this.game === 'ats' ? 'state' : 'country',
        country: countryName,
        fromCountry: fromName,
      },
    );
  }

  private maybeVehicleWelcome(t: Ets2Telemetry): void {
    if (!this.opts.cfg.eventsEnabled || !this.opts.cfg.vehicleWelcomeEnabled) return;
    const identity = vehicleIdentity(t.truck.brand, t.truck.truckName, t.truck.truckId, t.truck.licensePlate);
    if (!identity || identity === '|') return;
    if (this.vehicleWelcomeAnnounced.has(identity)) {
      this.pendingWelcome = null;
      return;
    }
    // Wait for this truck's engine start. A truck changed while the engine is
    // already running is also a new first-start for this session.
    if (!t.truck.engineOn) {
      this.pendingWelcome = null;
      return;
    }
    // 快速移动 / 换车时，车辆配置往往比坐标早一拍到达：这一拍的城市还是上一个
    // 地方的。先挂起 0.6 秒，等位置刷新后再播，避免「已经到了巴黎却报科科拉」。
    const now = Date.now();
    if (!this.pendingWelcome || this.pendingWelcome.identity !== identity) {
      this.pendingWelcome = { identity, since: now };
      return;
    }
    if (now - this.pendingWelcome.since < 600) return;
    this.pendingWelcome = null;
    this.vehicleWelcomeAnnounced.add(identity);
    // A world restart while the engine stays on is not a new engine start.
    if (this.shouldSkipAnnouncement('ets2.vehicle-start', identity)) return;
    const brand = vehicleBrandName(t.truck.brand, t.truck.truckName);
    const currentCity = this.cities.current;
    const parts = [`${this.short} 车辆启动：${brand}。`];
    if (currentCity) {
      const region = currentCity.country ? `，${this.regionName(currentCity.country)}` : '';
      parts.push(`当前位置：${this.cityName(currentCity)}${region}。`);
    }
    const clock = this.gameClock(t.gameTimeMin);
    if (clock) parts.push(`游戏时间：${clock}。`);
    this.pushEvent(
      'ets2.vehicle-welcome',
      parts.join(''),
      'debounce',
      {
        kind: 'vehicle',
        vehicle: brand,
        truckId: t.truck.truckId,
        location: currentCity ? this.cityName(currentCity) : null,
        gameTime: clock || null,
      },
    );
  }

  private maybeNavigation(t: Ets2Telemetry): void {
    if (t.coach.active) {
      this.maybeCoachNavigation(t);
      return;
    }
    if (this.coachRoutePublished) this.clearCoachRoute();
    this.refreshNavVehicleState(t);
    if (!t.job.active || !t.job.destinationCity) {
      this.navDestination = null;
      this.navPhase = null;
      this.navPickupArrived = false;
      this.navMilestones.clear();
      this.navArrived = false;
      this.navHadDistance = false;
      this.navTotalKm = 0;
      this.navProgressBucket = 0;
      this.navArrivalSuppressedUntil = 0;
      this.routeBriefJobKey = null;
      this.routeBriefDone = false;
      return;
    }
    const phase = t.job.cargoLoaded ? 'delivery' : 'pickup';
    const legCity = phase === 'pickup' ? (t.job.sourceCity || t.job.destinationCity) : t.job.destinationCity;
    const navMeters = t.truck.navDistanceM;
    const remaining = Math.max(0, navMeters / 1000);
    const projectedRemaining = this.navCorrectedKm(t, remaining);
    if (this.navPhase !== phase || this.navDestination !== legCity) {
      this.navPhase = phase;
      this.navDestination = legCity;
      this.navMilestones.clear();
      this.navArrived = false;
      this.navPickupArrived = false;
      this.navHadDistance = navMeters > 0;
      const total = t.job.plannedDistanceKm > 0 ? t.job.plannedDistanceKm : remaining;
      this.navTotalKm = total;
      const every = Math.max(50, this.opts.cfg.navProgressEveryKm || 200);
      const traveledAtStart = Math.max(0, total - (navMeters > 0 ? remaining : total));
      this.navProgressBucket = (Math.floor(traveledAtStart / every) + 1) * every;
      // Thresholds already passed before this route starts should not fire.
      const initialRemaining = navMeters > 0 ? projectedRemaining : total;
      for (const threshold of [200, 75, 10]) {
        if (threshold >= initialRemaining) this.navMilestones.add(threshold);
      }
      if (this.opts.cfg.eventsEnabled && this.opts.cfg.navAnnounceEnabled) {
        if (this.shouldSkipAnnouncement('ets2.nav-start-key', `${t.job.sourceCityId}|${t.job.destinationCityId}|${t.job.cargo}|${t.job.plannedDistanceKm}|${phase}|${legCity}`)) {
          return;
        }
        const label = this.cityLabelByName(legCity);
        const eta = this.navEtaSeconds(t.truck.navTimeS, total);
        if (phase === 'pickup') {
          this.pushEvent(
            'ets2.navigation',
            `${this.short} 导航：前往取货点 ${label}，任务全程约 ${fmt(total, 1)} 公里，预计 ${this.formatDuration(eta)}。`,
            'debounce',
            { kind: 'nav-pickup', destination: label, remainingKm: remaining },
          );
          return;
        }
        this.pushEvent(
          'ets2.navigation',
          `${this.short} 导航：目的地 ${label}，全程约 ${fmt(total, 1)} 公里，预计 ${this.formatDuration(eta)}。`,
          'debounce',
          { kind: 'nav-start', destination: label, remainingKm: remaining },
        );
      }
      return;
    }

    if (phase === 'pickup') {
      if (!this.opts.cfg.eventsEnabled || !this.opts.cfg.navAnnounceEnabled) return;
      if (navMeters > 0) this.navHadDistance = true;
      const zone = this.arrivalZone(t);
      const nearDestination = !!zone && zone.distanceM <= zone.radiusM;
      // navDistanceM may point at a waypoint, and it can briefly be zero after
      // a truck change. Never trust it without a matching destination anchor.
      if (!this.navHadDistance && !nearDestination) return;
      if (navMeters <= 1000 && !nearDestination) return;
      if (navMeters <= 300 && nearDestination && !this.navPickupArrived) {
        if (Date.now() < this.navArrivalSuppressedUntil) return;
        this.navPickupArrived = true;
        this.pushEvent(
          'ets2.navigation',
          `${this.short} 导航：已到取货点 ${this.cityLabelByName(legCity)}，请前往取货。`,
          'debounce',
          { kind: 'nav-pickup-arrival', destination: this.cityLabelByName(legCity) },
        );
      }
      return;
    }

    if (!this.opts.cfg.eventsEnabled || !this.opts.cfg.navAnnounceEnabled) return;
    if (navMeters > 0) this.navHadDistance = true;
    const destination = this.cityLabelByName(legCity);
    const zone = this.arrivalZone(t);
    const nearDestination = !!zone && zone.distanceM <= zone.radiusM;
    // A valid positive distance is enough for milestones, but arrival needs
    // both a short nav distance and a destination anchor that agrees.
    if (!this.navHadDistance && !nearDestination) return;
    if (navMeters <= 1000 && !nearDestination) return;
    if (navMeters <= 300 && nearDestination) {
      if (Date.now() < this.navArrivalSuppressedUntil) return;
      if (!this.navArrived) {
        this.navArrived = true;
        this.pushEvent(
          'ets2.navigation',
          `${this.short} 导航：即将到达 ${destination}。`,
          'debounce',
          { kind: 'nav-arrival', destination },
        );
      }
      return;
    }
    for (const threshold of [200, 75, 10]) {
      if (projectedRemaining <= threshold && !this.navMilestones.has(threshold)) {
        this.navMilestones.add(threshold);
        this.pushEvent(
          'ets2.navigation',
          `${this.short} 导航：距 ${destination} 还有约 ${fmt(projectedRemaining, 1)} 公里，预计 ${this.formatDuration(this.navEtaSeconds(t.truck.navTimeS, projectedRemaining))}。`,
          'debounce',
          {
            kind: 'nav-milestone',
            destination,
            remainingKm: projectedRemaining,
            rawRemainingKm: remaining,
            speedKmh: t.truck.speedKmh,
          },
        );
        return;
      }
    }

    const every = Math.max(50, this.opts.cfg.navProgressEveryKm || 200);
    const traveled = Math.max(0, this.navTotalKm - remaining);
    if (traveled >= this.navProgressBucket) {
      this.navProgressBucket = Math.floor(traveled / every) * every + every;
      const fuel = t.truck.fuelRatio == null
        ? `${fmt(t.truck.fuelL, 0)} 升`
        : `${fmt(t.truck.fuelRatio * 100, 0)}%`;
      this.pushEvent(
        'ets2.navigation',
        `${this.short} 导航：已行驶约 ${fmt(traveled, 0)} 公里，当前油量 ${fuel}，距 ${destination} 还有约 ${fmt(projectedRemaining, 1)} 公里。`,
        'debounce',
        {
          kind: 'nav-progress',
          destination,
          traveledKm: traveled,
          fuel,
          remainingKm: projectedRemaining,
        },
      );
    }
  }

  /** Coach navigation uses the same delay correction and 200/75/10 thresholds. */
  private maybeCoachNavigation(t: Ets2Telemetry): void {
    const stage = t.coach.stages[t.coach.stageIndex];
    if (!stage) return;
    const key = `${t.coach.stageIndex}|${stage.destination.id}|${stage.destination.name}`;
    if (this.coachNavStageKey !== key) {
      this.coachNavStageKey = key;
      this.coachNavMilestones.clear();
      this.coachNavHadDistance = false;
      this.coachStageRemainingKm = null;
      this.clearCoachRoute();
      const sourceName = stage.source.name || t.coach.stages[t.coach.stageIndex - 1]?.destination.name || '';
      const label = `客运 第 ${t.coach.stageIndex + 1}/${t.coach.stagesCount} 段：${sourceName ? `${sourceName} → ` : ''}${stage.destination.name || '下一站'}`;
      void this.ensureCoachRoute(t, stage, key, label);
      return;
    }

    let remaining: number | null = null;
    if (this.coachRoute) {
      const progress = this.coachRoute.update(
        t.truck.world.x,
        t.truck.world.z,
        this.opts.cfg.navOffRouteM,
      );
      // The route service reports real kilometres, the graph path is in the
      // game's 1:19 map scale. Convert before comparing with 200/75/10.
      remaining = progress.remainingKm * this.coachRouteScale;
    }
    if (remaining == null) remaining = this.coachStraightKm(t, stage);
    if (remaining == null) return;
    this.coachStageRemainingKm = remaining;
    if (remaining > 0.05) this.coachNavHadDistance = true;
    if (!this.coachNavHadDistance) return;

    const projected = this.navCorrectedKm(t, remaining);
    const destination = stage.destination.name || '下一站';
    // The local route and stage distance are also needed for the map and for
    // stage arrival detection, so announcements are gated after this point.
    if (!this.opts.cfg.eventsEnabled || !this.opts.cfg.navAnnounceEnabled) return;
    for (const threshold of [200, 75, 10]) {
      if (projected <= threshold && !this.coachNavMilestones.has(threshold)) {
        this.coachNavMilestones.add(threshold);
        this.pushEvent(
          'ets2.navigation',
          `${this.short} 导航：距 ${destination} 还有约 ${fmt(projected, 1)} 公里，计划 ${this.gameClock(stage.arrivalPlanned)} 到达。`,
          'debounce',
          {
            kind: 'coach-nav-milestone',
            destination,
            remainingKm: projected,
            rawRemainingKm: remaining,
            speedKmh: t.truck.speedKmh,
          },
        );
        return;
      }
    }
  }

  private async ensureCoachRoute(
    t: Ets2Telemetry,
    stage: { destination: { id: string; name: string } },
    key: string,
    label: string,
  ): Promise<void> {
    if (
      this.coachRouteStageKey === key &&
      (this.coachRoute || Date.now() - this.coachRouteRequestAt < 15_000)
    ) {
      return;
    }
    this.coachRouteStageKey = key;
    this.coachRoute = null;
    this.coachRouteRequestAt = Date.now();
    if (!this.opts.cfg.navServiceEnabled) return;
    const city = this.cityByToken(stage.destination.id, stage.destination.name);
    if (!city) return;
    const seq = ++this.coachRouteSeq;
    try {
      const reply = await requestRoute(
        this.opts.cfg.navServiceUrl,
        this.game,
        { x: t.truck.world.x, z: t.truck.world.z },
        { x: city.x, z: city.z },
      );
      if (seq !== this.coachRouteSeq || this.coachNavStageKey !== key) return;
      const follower = new RouteFollower(reply.path);
      this.coachRoute = follower;
      this.coachRouteScale = follower.lengthKm > 0 ? reply.distanceKm / follower.lengthKm : 1;
      this.coachRouteDistanceKm = reply.distanceKm;
      this.coachRouteDestination = { name: label, x: city.x, z: city.z };
      this.coachRoutePublished = true;
      this.jobRoutePublished = true;
      this.lastJobRoutePublishedAt = Date.now();
      void this.publishJobRoute(t, this.coachRouteDestination, reply);
    } catch {
      // Fall back to straight-line distance until the next stage/retry.
    }
  }

  private clearCoachRoute(): void {
    this.coachRoute = null;
    this.coachRouteScale = 1;
    this.coachRouteDistanceKm = 0;
    this.coachRouteDestination = null;
    this.coachStageRemainingKm = null;
    if (this.coachRoutePublished) {
      this.coachRoutePublished = false;
      this.clearPublishedJobRoute();
    }
  }

  private cityByToken(id: string, name: string): { x: number; z: number } | null {
    const key = id.toLowerCase();
    const found = this.cities.list().find((city) =>
      city.id.toLowerCase() === key ||
      (city.token ?? '').toLowerCase() === key ||
      city.name === name ||
      city.name.toLowerCase() === name.toLowerCase(),
    );
    return found ? { x: found.x, z: found.z } : null;
  }

  private coachStraightKm(t: Ets2Telemetry, stage: { destination: { id: string; name: string } }): number | null {
    const city = this.cityByToken(stage.destination.id, stage.destination.name);
    if (!city) return null;
    const straight = Math.hypot(t.truck.world.x - city.x, t.truck.world.z - city.z) / 1000;
    // Map coordinates use the game's compressed scale; convert to real km so
    // the 200/75/10 thresholds match the game's navigation distance.
    const scale = this.coachRouteScale > 1 ? this.coachRouteScale : this.game === 'ats' ? 20 : 19;
    return straight > 0.2 ? straight * 1.15 * scale : 0;
  }

  private clearLocalRoute(): void {
    this.routeRequestSeq += 1;
    this.routeFollower = null;
    this.routeDistanceKm = 0;
    this.routeDisplayScale = 1;
    this.restAlerted = false;
    this.damageAlerted = false;
    this.lastRestStopMin = 0;
    this.lastRouteDestination = null;
    this.lastJobRoutePublishedAt = 0;
    this.routeKey = null;
    this.routeOffRouteSince = 0;
    this.routeOffRouteAnnounced = false;
    this.routeReplanNotBefore = 0;
    this.routeReplanCount = 0;
    this.routeReplanBlocked = false;
  }

  private jobCity(
    t: Ets2Telemetry,
    side: 'source' | 'destination',
  ): { token?: string; name: string; x: number; z: number; radiusM: number } | null {
    const name = side === 'source' ? t.job.sourceCity : t.job.destinationCity;
    const rawId = side === 'source' ? t.job.sourceCityId : t.job.destinationCityId;
    const id = rawId.replace(/^city\./i, '').toLowerCase();
    if (!name && !id) return null;
    return this.cities.list().find((city) =>
      (id && city.token?.toLowerCase() === id) ||
      city.name.toLowerCase() === name.toLowerCase() ||
      city.token?.toLowerCase() === name.toLowerCase(),
    ) ?? null;
  }

  private resolveDestination(t: Ets2Telemetry): {
    name: string;
    x: number;
    z: number;
    cityToken?: string;
    companyToken?: string;
    radiusM?: number;
  } | null {
    const pickup = !t.job.cargoLoaded;
    const city = this.jobCity(t, pickup ? 'source' : 'destination');
    if (!city) return null;
    const site = this.companies.resolve({
      cityToken: city.token,
      cityId: pickup ? t.job.sourceCityId : t.job.destinationCityId,
      cityName: pickup ? t.job.sourceCity : t.job.destinationCity,
      companyToken: pickup ? t.job.sourceCompanyId : t.job.destinationCompanyId,
      companyId: pickup ? t.job.sourceCompanyId : t.job.destinationCompanyId,
      companyName: pickup ? t.job.sourceCompany : t.job.destinationCompany,
      cityX: city.x,
      cityZ: city.z,
    });
    if (site) {
      return {
        name: site.companyName || city.name,
        x: site.x,
        z: site.z,
        cityToken: site.cityToken || city.token,
        companyToken: site.companyToken || (pickup ? t.job.sourceCompanyId : t.job.destinationCompanyId),
      };
    }
    return {
      name: city.name,
      x: city.x,
      z: city.z,
      cityToken: city.token,
      radiusM: city.radiusM,
    };
  }

  /**
   * Straight-line distance to the destination company/city. This is deliberately
   * independent of the local road route: navDistanceM can point at an
   * intermediate navigation waypoint, so it must be cross-checked against a
   * fixed destination anchor.
   */
  private arrivalZone(t: Ets2Telemetry): { distanceM: number; radiusM: number } | null {
    const destination = this.resolveDestination(t);
    if (!destination) return null;
    const distanceM = Math.hypot(
      t.truck.world.x - destination.x,
      t.truck.world.z - destination.z,
    );
    const radiusM = destination.companyToken
      ? ARRIVAL_COMPANY_RADIUS_M
      : Math.max(
          ARRIVAL_CITY_MIN_RADIUS_M,
          Math.min(
            ARRIVAL_CITY_MAX_RADIUS_M,
            Math.max(
              destination.radiusM ?? 1500,
              this.opts.cfg.cityArrivalDistanceM || 1200,
            ) * 2,
          ),
        );
    return { distanceM, radiusM };
  }

  private resetNavForVehicleChange(): void {
    this.navArrived = false;
    this.navHadDistance = false;
    this.navPickupArrived = false;
    this.navMilestones.clear();
    this.navArrivalSuppressedUntil = Date.now() + ARRIVAL_SUPPRESS_MS;
  }

  private refreshNavVehicleState(t: Ets2Telemetry): void {
    const identity = vehicleIdentity(t.truck.brand, t.truck.truckName, t.truck.truckId, t.truck.licensePlate);
    const x = t.truck.world.x;
    const z = t.truck.world.z;
    const validPosition =
      t.connected &&
      Number.isFinite(x) &&
      Number.isFinite(z) &&
      (Math.abs(x) > 0.01 || Math.abs(z) > 0.01);
    const identityChanged = this.navVehicleKey !== null && identity !== this.navVehicleKey;
    const jumped =
      validPosition &&
      this.navLastX !== null &&
      this.navLastZ !== null &&
      Math.hypot(x - this.navLastX, z - this.navLastZ) > TELEPORT_JUMP_M;
    if (identityChanged || jumped) this.resetNavForVehicleChange();
    this.navVehicleKey = identity;
    if (validPosition) {
      this.navLastX = x;
      this.navLastZ = z;
    }
  }

  private maybeLocalRoute(t: Ets2Telemetry): void {
    if (
      !this.opts.cfg.navServiceEnabled ||
      !this.opts.cfg.mapUiEnabled ||
      !this.opts.cfg.mapVisualEnabled ||
      !this.opts.cfg.routeDataEnabled
    ) {
      this.clearLocalRoute();
      this.clearPublishedJobRoute();
      return;
    }
    const routeCity = t.job.cargoLoaded ? t.job.destinationCity : t.job.sourceCity;
    if (!t.job.active || !routeCity) {
      this.clearLocalRoute();
      this.clearPublishedJobRoute();
      return;
    }
    const destination = this.resolveDestination(t);
    if (!destination) {
      this.clearLocalRoute();
      return;
    }
    const key = `${t.job.cargoLoaded ? 'delivery' : 'pickup'}|${destination.cityToken ?? destination.name}|${destination.companyToken ?? destination.name}`;
    if (this.routeKey === key) {
      this.updateLocalRoute(t);
      return;
    }
    // A genuinely new job gets a fresh replan budget; an off-route replan
    // (routeKey temporarily null) must keep its cooldown.
    if (this.routeKey && this.routeKey !== key) {
      this.routeReplanNotBefore = 0;
      this.routeReplanCount = 0;
      this.routeReplanBlocked = false;
    }
    if (Date.now() - this.routeLastErrorAt < 30_000) return;
    this.routeKey = key;
    this.routeFollower = null;
    this.routeOffRouteSince = 0;
    this.routeOffRouteAnnounced = false;
    void this.loadLocalRoute(t, destination, key);
  }

  private loadCustomPois(): Array<{ type: string; name?: string; x: number; z: number }> {
    try {
      const path = join(this.opts.dataDir, `${this.game}-custom-pois.json`);
      if (!existsSync(path)) return [];
      const raw = JSON.parse(readFileSync(path, 'utf8')) as {
        points?: Array<{ type?: string; name?: string; x?: number; z?: number }>;
      };
      return (raw.points ?? [])
        .map((point) => ({
          type: String(point.type ?? ''),
          name: point.name ? String(point.name) : undefined,
          x: Number(point.x),
          z: Number(point.z),
        }))
        .filter((point) => point.type && Number.isFinite(point.x) && Number.isFinite(point.z));
    } catch {
      return [];
    }
  }

  private maybeRouteBrief(t: Ets2Telemetry, routeKey: string): void {
    if (!this.opts.cfg.eventsEnabled) return;
    if (!routeKey.startsWith('delivery|') || !t.job.cargoLoaded || !this.routeFollower) return;
    const jobKey = [
      t.job.sourceCity,
      t.job.destinationCity,
      Math.round(t.job.plannedDistanceKm),
      t.job.cargo,
    ].join('|');
    if (this.routeBriefJobKey !== jobKey) {
      this.routeBriefJobKey = jobKey;
      this.routeBriefDone = false;
    }
    if (this.routeBriefDone) return;

    const route = this.routeFollower;
    // Use the game's job distance, not the local graph's game-unit length.
    const totalKm = t.job.plannedDistanceKm > 0
      ? t.job.plannedDistanceKm
      : t.truck.navDistanceM > 0
        ? t.truck.navDistanceM / 1000
        : 0;
    if (totalKm < 1) return;
    this.routeBriefDone = true;

    const excluded = new Set([
      t.job.sourceCity,
      t.job.destinationCity,
      t.job.sourceCityId.replace(/^city\./i, ''),
      t.job.destinationCityId.replace(/^city\./i, ''),
    ].map((name) => name.toLowerCase()).filter(Boolean));

    const cities = this.cities.list()
      .filter((city) =>
        !excluded.has(city.name.toLowerCase()) &&
        !excluded.has((city.token ?? '').toLowerCase()),
      )
      .map((city) => {
        const projection = route.project({ x: city.x, z: city.z });
        return { city, ...projection };
      })
      .filter(({ city, alongKm, offsetM }) =>
        alongKm > 0.5 &&
        alongKm < totalKm - 0.5 &&
        offsetM <= Math.max(city.radiusM, 400),
      )
      .sort((a, b) => a.alongKm - b.alongKm);

    const landmarks: Array<{ name: string; alongKm: number }> = [];
    const seenLandmarks = new Set<string>();
    for (const landmark of this.landmarks) {
      const projection = route.project({ x: landmark.x, z: landmark.z });
      if (projection.offsetM > 500 || projection.alongKm <= 0.5 || projection.alongKm >= totalKm - 0.5) continue;
      const key = landmark.name.trim().toLowerCase();
      if (!key || seenLandmarks.has(key)) continue;
      seenLandmarks.add(key);
      landmarks.push({ name: landmark.name, alongKm: projection.alongKm });
    }
    landmarks.sort((a, b) => a.alongKm - b.alongKm);
    const chosenLandmarks = landmarks;

    const customPois = this.loadCustomPois();
    // Fuel POIs are often a little off the road corridor, and several
    // service stations around one junction can be split into multiple points.
    // Use a wider corridor and merge points that are close along the route.
    const fuelCandidates = [
      ...this.facilities
        .filter((point) => point.type === 'fuel' && !this.isNearGarage(point))
        .map((point) => ({ x: point.x, z: point.z })),
      ...customPois.filter((point) => point.type === 'fuel'),
    ]
      .map((point) => ({ ...point, ...route.project({ x: point.x, z: point.z }) }))
      // A fuel POI far from the route is usually a station on a nearby
      // parallel road, not a station on this job's route. ATS POIs are
      // sparser and use a wider corridor.
      .filter((point) => point.offsetM <= (this.game === 'ats' ? 1600 : 800))
      .sort((a, b) => a.alongKm - b.alongKm);
    // Opposite sides of one motorway service area are the same station.
    const fuelCount = this.groupNearby(fuelCandidates).length;
    const tollCount = [
      ...this.radar.list()
        .filter((point) => point.type === 'toll')
        .map((point) => ({ x: point.x, z: point.z })),
      ...customPois.filter((point) => point.type === 'toll'),
    ]
      .filter((point) => route.project({ x: point.x, z: point.z }).offsetM <= 500)
      .length;

    const ferry = route.ferrySegment();
    const plannedKm = t.job.plannedDistanceKm;
    const navKm = t.truck.navDistanceM > 0 ? t.truck.navDistanceM / 1000 : 0;
    const inferredFerryKm = plannedKm > 0 && navKm > 0 && plannedKm - navKm > 50
      ? plannedKm - navKm
      : 0;
    const ferryKm = ferry
      ? (inferredFerryKm > 20 ? inferredFerryKm : ferry.lengthKm * this.routeDisplayScale)
      : 0;
    const parts = [
      `${this.short} 货物已装载。这趟路线前往 ${this.cityLabelByName(t.job.destinationCity)}，全程约 ${fmt(totalKm, 1)} 公里`,
    ];
    if (ferryKm >= 20) {
      parts.push(`，其中约 ${fmt(ferryKm, 0)} 公里为轮渡段`);
    }
    if (cities.length > 0) {
      const shown = cities;
      const names = shown.map(({ city }) => this.cityName(city));
      parts.push(`，途经 ${names.join('、')}${cities.length > shown.length ? ` 等 ${cities.length} 座城市` : ''}`);
    }
    if (chosenLandmarks.length > 0) {
      parts.push(`，沿途景点有 ${chosenLandmarks.map((point) => point.name).join('、')}${landmarks.length > chosenLandmarks.length ? ' 等' : ''}`);
    }
    if (fuelCount === 0 && tollCount === 0) {
      parts.push('，沿路没有发现加油站和收费站。');
    } else {
      parts.push(`，沿路共有 ${fuelCount} 个加油站、${tollCount} 个收费站。`);
    }

    this.pushEvent(
      'ets2.route-brief',
      parts.join(''),
      'debounce',
      {
        kind: 'route-brief',
        destination: this.cityLabelByName(t.job.destinationCity),
        totalKm,
        ferryKm: ferryKm >= 20 ? ferryKm : 0,
        plannedKm,
        navKm,
        cities: cities.map(({ city }) => this.cityName(city)),
        landmarks: chosenLandmarks.map((point) => point.name),
        fuelCount,
        tollCount,
      },
    );
  }

  private async loadLocalRoute(
    t: Ets2Telemetry,
    destination: { name: string; x: number; z: number },
    key: string,
  ): Promise<void> {
    const seq = ++this.routeRequestSeq;
    try {
      const reply = await requestRoute(
        this.opts.cfg.navServiceUrl,
        this.game,
        { x: t.truck.world.x, z: t.truck.world.z },
        { x: destination.x, z: destination.z },
      );
      if (seq !== this.routeRequestSeq || this.routeKey !== key) return;
      this.routeFollower = new RouteFollower(reply.path);
      this.routeDistanceKm = reply.distanceKm;
      this.routeDisplayScale = this.routeFollower.lengthKm > 0
        ? reply.distanceKm / this.routeFollower.lengthKm
        : 1;
      this.lastRouteDestination = destination;
      this.lastJobRoutePublishedAt = Date.now();
      this.jobRoutePublished = true;
      this.routeLastSuccessAt = Date.now();
      this.routeLastError = null;
      this.maybeRouteBrief(t, key);
      this.routeOffRouteSince = 0;
      this.routeOffRouteAnnounced = false;
      void this.publishJobRoute(t, destination, reply);
      this.host?.log.info(`Local route ready: ${destination.name}, ${reply.distanceKm.toFixed(1)} km`);
    } catch (error) {
      if (seq === this.routeRequestSeq && this.routeKey === key) {
        this.routeFollower = null;
        this.routeKey = null;
        this.routeLastErrorAt = Date.now();
        const detail = error instanceof Error ? error.message : String(error);
        this.routeLastError = detail;
        this.host?.log.warn(`Local route service failed: ${detail}`);
      }
    }
  }

  private clearPublishedJobRoute(): void {
    if (!this.jobRoutePublished || !this.opts.cfg.navServiceEnabled) return;
    this.jobRoutePublished = false;
    void fetch(`${this.opts.cfg.navServiceUrl.replace(/\/+$/, '')}/job-route`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(5_000),
    }).catch(() => undefined);
  }

  private maybePublishTelemetry(t: Ets2Telemetry): void {
    if (!this.opts.cfg.navServiceEnabled || !this.opts.cfg.mapVisualEnabled || this.telemetryPushInFlight) return;
    const now = Date.now();
    if (now - this.telemetryPushAt < 200) return;
    this.telemetryPushAt = now;
    this.telemetryPushInFlight = true;
    void fetch(`${this.opts.cfg.navServiceUrl.replace(/\/+$/, '')}/telemetry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        game: this.game,
        x: t.truck.world.x,
        y: t.truck.world.z,
        heading: t.truck.world.heading,
        speedKmh: t.truck.speedKmh,
        navDistanceM: t.truck.navDistanceM,
        navTimeS: t.truck.navTimeS,
        nextRestStopMin: t.nextRestStopMin,
        connected: t.connected,
        paused: t.paused,
        job: {
          active: t.job.active,
          cargoLoaded: t.job.cargoLoaded,
          cargo: t.job.cargo,
          sourceCity: t.job.sourceCity,
          sourceCompany: t.job.sourceCompany,
          destinationCity: t.job.destinationCity,
          destinationCompany: t.job.destinationCompany,
          plannedKm: t.job.plannedDistanceKm,
          remainingKm: t.job.remainingDistanceKm,
          income: t.job.income,
        },
        coach: {
          available: t.coach.available,
          active: t.coach.active,
          market: t.coach.market,
          stagesCount: t.coach.stagesCount,
          stageIndex: t.coach.stageIndex,
          satisfaction: t.coach.satisfaction,
          plannedKm: t.coach.plannedDistanceKm,
          income: t.coach.income,
          stages: t.coach.stages,
        },
        truck: {
          speedLimitKmh: t.truck.speedLimitKmh,
          fuelRatio: t.truck.fuelRatio,
          fuelL: t.truck.fuelL,
          fuelRangeKm: t.truck.fuelRangeKm,
          adblueRatio: t.truck.adblueRatio,
          damageMax: t.truck.damageMax,
          odometerKm: t.truck.odometerKm,
        },
      }),
      signal: AbortSignal.timeout(3_000),
    })
      .catch(() => undefined)
      .finally(() => {
        this.telemetryPushInFlight = false;
      });
  }

  private async publishJobRoute(
    t: Ets2Telemetry,
    destination: { name: string; x: number; z: number },
    reply: { distanceKm: number; path: Array<{ x: number; z: number }> },
  ): Promise<void> {
    if (!this.opts.cfg.navServiceEnabled) return;
    try {
      const response = await fetch(`${this.opts.cfg.navServiceUrl.replace(/\/+$/, '')}/job-route`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          game: this.game,
          label: destination.name,
          start: { x: t.truck.world.x, y: t.truck.world.z },
          dest: { x: destination.x, y: destination.z },
          distanceKm: reply.distanceKm,
          path: reply.path.map((point) => ({ x: point.x, y: point.z })),
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        this.host?.log.warn(`Publish job route failed: HTTP ${response.status}`);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.host?.log.warn(`Publish job route failed: ${detail}`);
    }
  }

  private maybeRepublishJobRoute(t: Ets2Telemetry): void {
    if (
      !this.opts.cfg.navServiceEnabled ||
      !this.opts.cfg.mapUiEnabled ||
      !this.opts.cfg.mapVisualEnabled ||
      !this.opts.cfg.routeDataEnabled
    ) return;
    if (Date.now() - this.lastJobRoutePublishedAt < 5_000) return;
    if (t.coach.active && this.coachRoute && this.coachRouteDestination) {
      this.lastJobRoutePublishedAt = Date.now();
      void this.publishJobRoute(t, this.coachRouteDestination, {
        distanceKm: this.coachRouteDistanceKm,
        path: this.coachRoute.path,
      });
      return;
    }
    if (!this.routeFollower || !this.lastRouteDestination) return;
    this.lastJobRoutePublishedAt = Date.now();
    void this.publishJobRoute(t, this.lastRouteDestination, {
      distanceKm: this.routeDistanceKm,
      path: this.routeFollower.path,
    });
  }

  /**
   * 休息提醒默认值在 1.3.5 的中间版本里被改成了 60 分钟（1 小时），现在恢复 120 分钟。
   * 只迁移「仍然是 60」的情况，用户自己改过的不动。
   */
  private migrateAlertThresholds(): void {
    if (this.opts.cfg.restAlertMinutes !== 60) return;
    const patch: Partial<Ets2ConfigSection> = { restAlertMinutes: 120 };
    Object.assign(this.opts.cfg, patch);
    this.opts.persist?.(patch);
    this.host?.log.info('休息提醒阈值已恢复为 120 分钟（2 小时）。');
  }

  private maybeResourceAlerts(t: Ets2Telemetry): void {
    // 这两条提醒只依赖遥测本身。它们以前被挂在「地图 + 本地路线」上，
    // 没装路网（或关掉地图）的机器就再也不会提醒，属于静默失效。
    if (!this.opts.cfg.eventsEnabled || t.paused) return;

    // 有路线就给「前方 X 公里」的距离提示，没有就退化成不带距离的提醒。
    const hasRoute = Boolean(this.routeFollower) && this.facilities.length > 0;
    if (!hasRoute && !this.resourceRouteWarned) {
      this.resourceRouteWarned = true;
      this.host?.log.warn(
        '低油量/休息提醒已启用，但没有可用的本地路线，距离提示会省略（路网未安装或路线服务不可用）。',
      );
    }
    const aheadDistance = (type: 'fuel' | 'parking' | 'service'): number | null => {
      if (!hasRoute || !this.routeFollower) return null;
      const best = this.routeFollower.nearestAhead(
        this.facilities.filter((point) => point.type === type),
        400,
      );
      return best ? Math.max(0, best.distanceM * this.routeDisplayScale / 1000) : null;
    };

    // ---- 休息 ----
    const restMin = t.nextRestStopMin;
    if (restMin > 0 && this.lastRestStopMin > 0 && restMin > this.lastRestStopMin + 10) {
      this.restAlerted = false;
    }
    this.lastRestStopMin = restMin;
    if (restMin > 0 && restMin <= this.opts.cfg.restAlertMinutes && !this.restAlerted) {
      this.restAlerted = true;
      const distance = aheadDistance('parking');
      const hours = (restMin / 60).toFixed(1);
      const text = distance != null
        ? `${this.short} 休息提醒：距离下次休息约 ${hours} 小时，前方约 ${fmt(distance, 1)} 公里有停车/休息区。`
        : hasRoute
          ? `${this.short} 休息提醒：距离下次休息约 ${hours} 小时，前方路线附近未找到停车/休息区，建议尽快休息。`
          : `${this.short} 休息提醒：距离下次休息约 ${hours} 小时，建议尽快休息。`;
      this.pushEvent('ets2.rest-alert', text, 'preempt', {
        kind: 'rest-alert',
        restMinutes: restMin,
        distanceKm: distance,
      });
    }

    const damage = t.truck.damageMax;
    if (damage < Math.max(0.3, this.opts.cfg.damageAlertRatio - 0.05)) {
      this.damageAlerted = false;
    }
    if (damage > this.opts.cfg.damageAlertRatio && !this.damageAlerted) {
      this.damageAlerted = true;
      const distance = aheadDistance('service');
      const percent = Math.round(damage * 100);
      const text = distance != null
        ? `${this.short} 车辆受损：车损已超过 ${percent}%，前方约 ${fmt(distance, 1)} 公里有维修站。`
        : hasRoute
          ? `${this.short} 车辆受损：车损已超过 ${percent}%，前方路线附近未找到维修站，建议尽快维修。`
          : `${this.short} 车辆受损：车损已超过 ${percent}%，建议尽快维修。`;
      this.pushEvent('ets2.damage-alert', text, 'preempt', {
        kind: 'damage-alert',
        damageRatio: damage,
        distanceKm: distance,
      });
    }
  }

  private updateLocalRoute(t: Ets2Telemetry): void {
    if (!this.routeFollower) return;
    // Do not judge deviation from a paused/menu/not-yet-loaded telemetry frame.
    // (0, 0) is especially dangerous: it is not a legal truck position.
    const positionValid =
      t.connected &&
      !t.paused &&
      Number.isFinite(t.truck.world.x) &&
      Number.isFinite(t.truck.world.z) &&
      (Math.abs(t.truck.world.x) > 0.01 || Math.abs(t.truck.world.z) > 0.01);
    if (!positionValid) {
      this.routeOffRouteSince = 0;
      this.routeOffRouteAnnounced = false;
      return;
    }
    const progress = this.routeFollower.update(
      t.truck.world.x,
      t.truck.world.z,
      Math.max(50, this.opts.cfg.navOffRouteM || 250),
    );
    if (!progress.offRoute) {
      this.routeOffRouteSince = 0;
      this.routeOffRouteAnnounced = false;
      return;
    }
    if (this.routeReplanBlocked) {
      const moved = Math.hypot(t.truck.world.x - this.routeReplanBlockedX, t.truck.world.z - this.routeReplanBlockedZ);
      if (moved < 500) return;
      this.routeReplanBlocked = false;
      this.routeReplanCount = 0;
      this.routeReplanNotBefore = 0;
    }
    if (!this.routeOffRouteSince) this.routeOffRouteSince = Date.now();
    if (Date.now() < this.routeReplanNotBefore) return;
    if (Date.now() - this.routeOffRouteSince < 2000 || this.routeOffRouteAnnounced) return;
    this.routeOffRouteAnnounced = true;
    this.routeReplanCount += 1;
    const replayLimitReached = this.routeReplanCount >= 2;
    // The same start/destination can reproduce the same 700 m miss forever.
    // After the second failed attempt, stop until the truck moves 500 m or the job changes.
    this.routeReplanNotBefore = Date.now() + (replayLimitReached ? 60_000 : 30_000);
    if (replayLimitReached) {
      this.routeReplanBlocked = true;
      this.routeReplanBlockedX = t.truck.world.x;
      this.routeReplanBlockedZ = t.truck.world.z;
    }
    this.pushEvent(
      'ets2.nav-offroute',
      `${this.short} 本地导航：偏离路线约 ${Math.round(progress.distanceToRouteM)} 米，正在重新规划。`,
      'debounce',
      { kind: 'nav-offroute', distanceM: progress.distanceToRouteM },
    );
    if (replayLimitReached) {
      this.host?.log.warn('Local route still off-route after 2 replans; pausing replans until the truck moves 500 m');
    }
    this.routeFollower = null;
    this.routeKey = null;
    this.routeOffRouteSince = 0;
  }

  private routeStatus(): string {
    if (!this.opts.cfg.navServiceEnabled) return '本地路线：关闭。';
    if (this.routeFollower) return `本地路线：已接入，路线约 ${fmt(this.routeDistanceKm, 1)} 公里。`;
    if (this.routeKey) return '本地路线：正在规划。';
    return '本地路线：未接入。';
  }

  private makeRadar(game: GameKind): RadarBook {
    const suffix = game === 'ats' ? '_ats' : '';
    return new RadarBook(
      join(this.opts.dataDir, `${game}-radar-points.json`),
      this.opts.cfg,
      this.asset(`radar_points${suffix}.json`),
    );
  }

  private makeCities(game: GameKind): CityBook {
    const suffix = game === 'ats' ? '_ats' : '';
    return new CityBook(
      join(this.opts.dataDir, `${game}-cities.json`),
      this.opts.cfg,
      this.asset(`cities${suffix}.json`),
      game,
      join(this.opts.dataDir, `${game}-city-boundaries.geojson`),
      this.asset(`city-boundaries${suffix}.json`),
    );
  }

  private makeCountries(game: GameKind): CountryBook {
    return new CountryBook(this.asset(`borders${game === 'ats' ? '_ats' : ''}.json`));
  }

  private makeCompanies(game: GameKind): CompanyBook {
    const suffix = game === 'ats' ? '_ats' : '';
    return new CompanyBook(
      this.asset(`company_sites${suffix}.json`),
      join(this.opts.dataDir, `${game}-company-sites.json`),
    );
  }

  private makeGarages(game: GameKind): Array<{ x: number; z: number }> {
    const suffix = game === 'ats' ? '_ats' : '';
    try {
      const raw = JSON.parse(readFileSync(this.asset(`garages${suffix}.json`), 'utf8')) as {
        points?: Array<{ x?: number; z?: number }>;
      };
      return (raw.points ?? [])
        .map((point) => ({ x: Number(point.x), z: Number(point.z) }))
        .filter((point) => Number.isFinite(point.x) && Number.isFinite(point.z));
    } catch {
      return [];
    }
  }

  private isNearGarage(point: { x: number; z: number }): boolean {
    return this.garages.some(
      (garage) => Math.hypot(point.x - garage.x, point.z - garage.z) <= 300,
    );
  }

  private groupNearby<T extends { x: number; z: number }>(points: T[], radiusM = 200): T[] {
    const groups: T[] = [];
    for (const point of points) {
      const group = groups.find(
        (existing) => Math.hypot(point.x - existing.x, point.z - existing.z) <= radiusM,
      );
      if (!group) groups.push(point);
    }
    return groups;
  }

  private makeFacilities(game: GameKind): FacilityPoint[] {
    const suffix = game === 'ats' ? '_ats' : '';
    try {
      const raw = JSON.parse(readFileSync(this.asset(`facilities${suffix}.json`), 'utf8')) as {
        points?: Array<{ type?: string; x?: number; z?: number }>;
      };
      return (raw.points ?? [])
        .filter((point) =>
          (point.type === 'fuel' || point.type === 'parking' || point.type === 'service') &&
          Number.isFinite(Number(point.x)) &&
          Number.isFinite(Number(point.z)),
        )
        .map((point) => ({
          type: point.type as FacilityPoint['type'],
          x: Number(point.x),
          z: Number(point.z),
        }));
    } catch {
      return [];
    }
  }

  private makeLandmarks(game: GameKind): LandmarkPoint[] {
    const suffix = game === 'ats' ? '_ats' : '';
    try {
      const raw = JSON.parse(readFileSync(this.asset(`landmarks${suffix}.json`), 'utf8')) as {
        points?: Array<{ name?: string; type?: string; x?: number; z?: number }>;
      };
      return (raw.points ?? [])
        .filter((point) =>
          Boolean(point.name) &&
          (point.type === 'landmark' || point.type === 'viewpoint') &&
          Number.isFinite(Number(point.x)) &&
          Number.isFinite(Number(point.z)),
        )
        .map((point) => {
          const original = String(point.name);
          const zh = this.landmarkNames[original];
          return {
            name: zh ? `${zh}（${original}）` : original,
            type: point.type as 'landmark' | 'viewpoint',
            x: Number(point.x),
            z: Number(point.z),
          };
        });
    } catch {
      return [];
    }
  }

  private maybeLandmark(t: Ets2Telemetry): void {
    if (!this.opts.cfg.eventsEnabled || t.paused || !this.landmarks.length) return;
    if (Date.now() < this.landmarkCooldownUntil) return;
    let nearest: LandmarkPoint | null = null;
    let nearestDistance = Infinity;
    for (const landmark of this.landmarks) {
      const distance = Math.hypot(landmark.x - t.truck.world.x, landmark.z - t.truck.world.z);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearest = landmark;
      }
    }
    if (!nearest || nearestDistance > 700) {
      this.activeLandmarkKey = null;
      return;
    }
    if (nearestDistance > 500) return;
    const key = `${nearest.name}|${Math.round(nearest.x / 80)}|${Math.round(nearest.z / 80)}`;
    if (this.activeLandmarkKey === key) return;
    if (Date.now() < this.landmarkCooldownUntil) return;
    this.activeLandmarkKey = key;
    this.landmarkCooldownUntil = Date.now() + 10_000;
    const kind = nearest.type === 'viewpoint' ? '观景点' : '景点';
    const distance = nearestDistance >= 1000
      ? `${fmt(nearestDistance / 1000, 1)} 公里`
      : `${Math.round(nearestDistance)} 米`;
    this.pushEvent(
      'ets2.landmark',
      `${this.short} ${kind}：附近是 ${nearest.name}，距离约 ${distance}。`,
      'debounce',
      {
        kind: 'landmark',
        landmark: nearest.name,
        landmarkType: nearest.type,
        distanceM: Math.round(nearestDistance),
      },
    );
  }

  private learnCompany(t: Ets2Telemetry, side: 'source' | 'destination'): void {
    if (!this.opts.cfg.companyLearningEnabled) return;
    const cityName = side === 'source' ? t.job.sourceCity : t.job.destinationCity;
    const cityId = side === 'source' ? t.job.sourceCityId : t.job.destinationCityId;
    const companyName = side === 'source' ? t.job.sourceCompany : t.job.destinationCompany;
    const companyId = side === 'source' ? t.job.sourceCompanyId : t.job.destinationCompanyId;
    const normalizedId = cityId.replace(/^city\./i, '').toLowerCase();
    const city = this.cities.list().find((c) =>
      c.token?.toLowerCase() === normalizedId || c.name.toLowerCase() === cityName.toLowerCase(),
    );
    const cityToken = city?.token ?? normalizedId ?? cityName;
    const site = this.companies.learn(
      {
        cityToken,
        cityId,
        cityName,
        companyToken: companyId,
        companyId,
        companyName,
        cityX: city?.x ?? t.truck.world.x,
        cityZ: city?.z ?? t.truck.world.z,
      },
      t.truck.world.x,
      t.truck.world.z,
    );
    if (site) {
      this.host?.log.info(
        `Learned ${side} company site: ${cityName || cityId} / ${companyName || companyId} (${Math.round(site.x)}, ${Math.round(site.z)})`,
      );
    }
  }

  /** Switch datasets when telemetry reports a different SCS game. */
  private applyGame(game: number): void {
    const kind = gameKind(game);
    if (kind === this.game) return;
    this.game = kind;
    this.engine = new EventEngine(this.opts.cfg, kind);
    this.radar = this.makeRadar(kind);
    this.cities = this.makeCities(kind);
    this.countries = this.makeCountries(kind);
    this.companies = this.makeCompanies(kind);
    this.garages = this.makeGarages(kind);
    this.facilities = this.makeFacilities(kind);
    this.landmarks = this.makeLandmarks(kind);
    this.activeLandmarkKey = null;
    this.landmarkCooldownUntil = 0;
    this.vehicleWelcomeAnnounced.clear();
    this.pendingWelcome = null;
    this.navDestination = null;
    this.navPhase = null;
    this.navPickupArrived = false;
    this.navMilestones.clear();
    this.navArrived = false;
    this.navHadDistance = false;
    this.navTotalKm = 0;
    this.navProgressBucket = 0;
    this.navVehicleKey = null;
    this.navLastX = null;
    this.navLastZ = null;
    this.navArrivalSuppressedUntil = 0;
    this.clearLocalRoute();
    this.routeLastErrorAt = 0;
    this.routeLastSuccessAt = 0;
    this.routeLastError = null;
    // Let the first tick of the new game emit its own connected event.
    this.lastConnected = null;
    this.host?.log.info(`Switched SCS World dataset to ${kind}.`);
  }

  private get short(): string {
    return gameShort(this.game);
  }

  /** SCS telemetry carries no currency field; the game dataset determines it. */
  private get currency(): string {
    return this.game === 'ats' ? '$' : '€';
  }

  private get title(): string {
    return gameTitle(this.game);
  }

  private get region(): string {
    return gameRegion(this.game);
  }

  private telemetryLamp(): WorldLamp {
    const t = this.latest;
    if (!t) {
      return { label: '遥测', state: 'loading', hint: '正在等待游戏遥测' };
    }
    if (t.connected) {
      return {
        label: '遥测',
        state: 'online',
        hint: `${this.short} 遥测已连接${t.paused ? '（游戏暂停）' : ''}`,
      };
    }
    return {
      label: '遥测',
      state: 'offline',
      hint: '未连接：请启动游戏并进入驾驶界面',
    };
  }

  private mapLamp(): WorldLamp {
    if (!this.opts.cfg.navServiceEnabled || !this.opts.cfg.mapUiEnabled || !this.opts.cfg.mapVisualEnabled) {
      return { label: '地图服务', state: 'offline', hint: '地图服务已关闭' };
    }
    if (this.mapServiceManualStop) {
      return { label: '地图服务', state: 'offline', hint: '地图服务已手动停止' };
    }
    if (this.mapServiceState === 'online') {
      return { label: '地图服务', state: 'online', hint: `${this.opts.cfg.navServiceUrl} 在线` };
    }
    if (this.mapServiceState === 'starting') {
      return { label: '地图服务', state: 'loading', hint: '正在启动地图服务' };
    }
    if (this.mapServiceState === 'error') {
      return {
        label: '地图服务',
        state: 'error',
        hint: this.mapServiceLastError ?? '地图服务启动失败',
      };
    }
    return { label: '地图服务', state: 'offline', hint: '地图服务未启动' };
  }

  private routeLamp(): WorldLamp {
    if (!this.opts.cfg.navServiceEnabled || !this.opts.cfg.routeDataEnabled) {
      return { label: '路网', state: 'offline', hint: '本地路线/路网已关闭' };
    }
    if (this.routeFollower) {
      return {
        label: '路网',
        state: 'online',
        hint: `路线已就绪，约 ${fmt(this.routeDistanceKm, 1)} 公里`,
      };
    }
    if (this.routeKey) {
      return { label: '路网', state: 'loading', hint: '正在规划本地路线' };
    }
    if (this.routeLastError && this.routeLastErrorAt >= this.routeLastSuccessAt) {
      return { label: '路网', state: 'error', hint: this.routeLastError };
    }
    if (this.routeLastSuccessAt > 0) {
      return { label: '路网', state: 'online', hint: '本地路线服务可用，当前没有路线' };
    }
    return { label: '路网', state: 'offline', hint: '等待任务路线' };
  }

  envPromptVars(): Record<string, string> | null {
    const t = this.latest;
    if (!t) {
      return {
        'game.title': this.title,
        'game.short': this.short,
        'ets2.status': `${this.short} 遥测：未连接（请启动游戏并进入驾驶界面）。`,
        'ets2.job': '当前任务：未知。',
        'ets2.city': '当前城市：未知（遥测未连接）。',
        'ets2.nav': '导航：无（遥测未连接）。',
        'ets2.route': '本地路线：未接入。',
        'ets2.radar': `电子狗：${this.radar.count} 个点位。`,
        'ets2.recent': '最近事件：无。',
        'ets2.coach': '客运：遥测未连接。',
      };
    }
    if (!t.connected) {
      return {
        'game.title': this.title,
        'game.short': this.short,
        'ets2.status': `${this.short} 遥测：共享内存未连接（游戏可能没开，或没进驾驶界面）。`,
        'ets2.job': '当前任务：未知。',
        'ets2.city': '当前城市：未知（遥测未连接）。',
        'ets2.nav': this.navText(t),
        'ets2.route': this.routeStatus(),
        'ets2.radar': `电子狗：${this.radar.count} 个点位。`,
        'ets2.recent': this.recentText(3),
        'ets2.coach': this.coachText(t),
      };
    }
    const tr = t.truck;
    const limit = tr.speedLimitKmh > 1 ? `，限速 ${fmt(tr.speedLimitKmh)}` : '';
    const paused = t.paused ? '（游戏暂停）' : '';
    const cargoLoss = t.job.active && t.job.cargoLoaded
      ? `，货损 ${fmt(t.job.cargoDamage * 100, 1)}%`
      : '';
    const status =
      `${this.short} 遥测已连接${paused}：${fmt(tr.speedKmh)} km/h${limit}，` +
      `档位 ${tr.displayedGear || tr.gear}，油量 ${tr.fuelRatio == null ? '--' : `${fmt(tr.fuelRatio * 100)}%`}，` +
      `${this.wearText(tr, true)}${cargoLoss}，总里程 ${fmt(tr.odometerKm)} 公里。`;
    const cargo = t.job.cargo || '货物';
    const job = t.job.destinationCity
      ? t.job.cargoLoaded
        ? `当前任务：${cargo}，${this.cityLabelByName(t.job.sourceCity) || '?'} → ${this.cityLabelByName(t.job.destinationCity)}，` +
          `剩余约 ${fmt(t.truck.navDistanceM / 1000, 1)} 公里，运费 ${this.currency}${fmt(t.job.income)}。`
        : `当前任务：${cargo}，${this.cityLabelByName(t.job.sourceCity) || '?'} → ${this.cityLabelByName(t.job.destinationCity)}，` +
          `任务全程约 ${fmt(t.job.plannedDistanceKm, 1)} 公里，当前前往取货点，` +
          `距取货点约 ${fmt(t.truck.navDistanceM / 1000, 1)} 公里，运费 ${this.currency}${fmt(t.job.income)}。`
      : '当前任务：没有接单。';
    const radar = `电子狗：${this.radar.count} 个点位；${this.radar.lastHit ? `上次提醒：${this.radar.lastHit.text}` : '最近没有提醒。'}`;
    const currentCity = this.cities.current;
    return {
      'game.title': this.title,
      'game.short': this.short,
      'ets2.status': status,
      'ets2.job': job,
      'ets2.city': currentCity
        ? `当前城市：${this.cityName(currentCity)}（距中心约 ${Math.round(Math.hypot(tr.world.x - currentCity.x, tr.world.z - currentCity.z))} 米）。`
        : `当前城市：不在已记录的城市范围内（本地共 ${this.cities.count} 个城市）。`,
      'ets2.nav': this.navText(t),
      'ets2.route': this.routeStatus(),
      'ets2.radar': radar,
      'ets2.recent': this.recentText(4),
      'ets2.coach': this.coachText(t),
    };
  }

  tools(): ToolDef[] {
    return [
      {
        ...TOOL_DECLS[0]!,
        handler: async () => this.statusText(),
      },
      {
        ...TOOL_DECLS[1]!,
        handler: async (args) => this.recentText(Number(args.limit) || 8),
      },
      {
        ...TOOL_DECLS[2]!,
        handler: async (args) => this.radarText(Number(args.limit) || 10),
      },
      {
        ...TOOL_DECLS[3]!,
        handler: async (args) => this.aheadText(args),
      },
      {
        ...TOOL_DECLS[4]!,
        handler: async (args) => this.recordRadar(args),
      },
      {
        ...TOOL_DECLS[5]!,
        handler: async (args) => this.installTelemetryTool(args),
      },
      {
        ...TOOL_DECLS[6]!,
        handler: async (args) => this.cityText(Number(args.limit) || 15),
      },
      {
        ...TOOL_DECLS[7]!,
        handler: async (args) => this.recordCityTool(args),
      },
      {
        ...TOOL_DECLS[8]!,
        handler: async () => this.coachRouteText(),
      },
    ];
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const zh = language === 'zh' || language === 'zh-Hant';
    const mapConfigKeys = new Set([
      'worlds.ets2-dafeiyu.mapUiEnabled',
      'worlds.ets2-dafeiyu.mapVisualEnabled',
      'worlds.ets2-dafeiyu.routeDataEnabled',
      'worlds.ets2-dafeiyu.mapAutoStop',
      'worlds.ets2-dafeiyu.navServiceEnabled',
      'worlds.ets2-dafeiyu.navServiceUrl',
      'worlds.ets2-dafeiyu.navOffRouteM',
      'worlds.ets2-dafeiyu.companyLearningEnabled',
      'worlds.ets2-dafeiyu.restAlertMinutes',
      'worlds.ets2-dafeiyu.damageAlertRatio',
    ]);
    const visibleConfig: ConfigGroup = {
      ...ETS2_CONFIG_GROUP,
      schema: {
        ...ETS2_CONFIG_GROUP.schema,
        properties: Object.fromEntries(
          Object.entries(ETS2_CONFIG_GROUP.schema.properties ?? {}).filter(([key]) => !mapConfigKeys.has(key)),
        ),
      },
    };
    return {
      label: zh ? '欧卡/美卡桌宠副驾' : 'ETS2 / ATS Truck Copilot',
      lamps: [this.telemetryLamp(), this.mapLamp(), this.routeLamp()],
      panels: [
        {
          id: 'install',
          title: zh ? '遥测安装' : 'Telemetry installer',
          description: zh
            ? '选择 ETS2 或 ATS 游戏根目录，一键安装合并版遥测插件 scs_direct_telemetry.dll。安装后重启游戏生效。'
            : 'Pick the ETS2 or ATS game folder to install the merged scs_direct_telemetry.dll. Restart the game afterwards.',
          getMethods: ['state'],
        },
        {
          id: 'cities',
          title: zh ? '城市记录' : 'City records',
          description: zh
            ? '记录城市坐标、查看当前所在城市；接单/送达时也会自动学习。'
            : 'Record city centres, see the current city, and learn endpoints from jobs.',
          getMethods: ['state'],
        },
        {
          id: 'map',
          title: zh ? '地图与路网' : 'Map and road network',
          description: zh
            ? '查看地图/路网开关、服务状态和当前数据目录。'
            : 'Map/road-network switches, service status and local data paths.',
          getMethods: ['state'],
        },
      ],
      links: this.opts.cfg.mapUiEnabled && this.opts.cfg.mapVisualEnabled
        ? [{
            label: zh ? '打开 TruckNav 地图' : 'Open TruckNav map',
            href: this.opts.cfg.navServiceUrl,
            inheritTheme: true,
          }]
        : [],
      invoke: (panel: string, method: string, args: unknown[]) => this.invokePanel(panel, method, args),
      config: [visibleConfig],
      promptDocs: [
        {
          key: 'worlds.ets2-dafeiyu.envPrompt',
          title: 'ETS2 · 环境提示词',
          description: '告诉 Coo 当前车况、任务和电子狗状态。',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [
            { name: 'ets2.status', description: '连接、速度、限速、油量、车损。' },
            { name: 'ets2.job', description: '当前任务和剩余距离。' },
            { name: 'ets2.city', description: '当前城市与本地城市记录数。' },
            { name: 'ets2.radar', description: '电子狗点位数和上次提醒。' },
            { name: 'ets2.recent', description: '最近几条 ETS2 事件。' },
            { name: 'ets2.coach', description: '客运任务、第几段、起终点和满意度。' },
          ],
        },
      ],
    };
  }

  private async mapServiceHealthy(): Promise<boolean> {
    try {
      const response = await fetch(`${this.opts.cfg.navServiceUrl.replace(/\/+$/, '')}/health`, {
        signal: AbortSignal.timeout(1_500),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  private ensureMapService(): Promise<void> {
    if (this.mapServiceStarting) return this.mapServiceStarting;
    this.mapServiceStarting = this.startMapService().finally(() => {
      this.mapServiceStarting = null;
    });
    return this.mapServiceStarting;
  }

  /**
   * Restart the map service after an unexpected exit. Gives up (error lamp)
   * after 5 restarts within 5 minutes to avoid a tight crash loop.
   */
  private scheduleMapServiceRestart(delayMs: number): void {
    const now = Date.now();
    this.mapServiceRestartAt = this.mapServiceRestartAt.filter((t) => now - t < 5 * 60_000);
    if (this.mapServiceRestartAt.length >= 5) {
      this.mapServiceState = 'error';
      this.mapServiceLastError = '地图服务反复退出，已停止自动重启';
      this.mapServiceOffline = true;
      return;
    }
    this.mapServiceRestartAt.push(now);
    this.mapServiceState = 'starting';
    this.mapServiceOffline = false;
    this.host?.log.info(`Map service exited unexpectedly; restarting in ${delayMs}ms`);
    setTimeout(() => {
      if (!this.started || this.mapService || this.mapServiceManualStop || this.mapServiceOffline) return;
      void this.ensureMapService();
    }, delayMs);
  }

  private async startMapService(): Promise<void> {
    if (
      this.mapServiceManualStop ||
      !this.opts.cfg.navServiceEnabled ||
      !this.opts.cfg.mapUiEnabled ||
      !this.opts.cfg.mapVisualEnabled
    ) {
      this.mapServiceState = 'offline';
      this.mapServiceLastError = null;
      return;
    }
    if (this.mapService) return;
    this.mapServiceState = 'starting';
    this.mapServiceLastError = null;
    this.mapServiceOffline = false;
    if (await this.mapServiceHealthy()) {
      this.mapServiceState = 'online';
      return;
    }
    const servicePath = fileURLToPath(new URL('../services/trucknav/server.mjs', import.meta.url));
    if (!existsSync(servicePath)) {
      this.mapServiceState = 'error';
      this.mapServiceLastError = `Map service not found: ${servicePath}`;
      this.host?.log.warn(`Map service not found: ${servicePath}`);
      return;
    }
    try {
      const port = new URL(this.opts.cfg.navServiceUrl).port || '17890';
      const child = spawn(process.execPath, [servicePath], {
        cwd: fileURLToPath(new URL('../services/trucknav', import.meta.url)),
        env: { ...process.env, TRUCKNAV_PORT: port, TRUCKNAV_USER_DIR: this.opts.dataDir },
        stdio: 'ignore',
        windowsHide: true,
      });
      this.mapService = child;
      child.once('spawn', () => {
        if (this.mapService !== child) return;
        this.mapServiceState = 'online';
        this.mapServiceLastError = null;
        this.mapServiceOffline = false;
      });
      child.once('error', (error) => {
        if (this.mapService !== child) return;
        this.mapServiceState = 'error';
        this.mapServiceLastError = error instanceof Error ? error.message : String(error);
      });
      child.once('exit', (code) => {
        if (this.mapService !== child) return;
        // stopMapService() sets mapServiceOffline before killing the child,
        // so an already-true value means the exit was requested from inside.
        const intentional = this.mapServiceManualStop || this.mapServiceOffline;
        this.mapService = null;
        this.mapServiceOffline = true;
        if (this.mapServiceManualStop) {
          this.mapServiceState = 'offline';
          return;
        }
        if (intentional) {
          this.mapServiceState = 'offline';
          return;
        }
        if (code === 0) {
          // Graceful exit without any stop request (e.g. an external
          // /shutdown call). Restart so the map UI stays available.
          this.scheduleMapServiceRestart(3_000);
          return;
        }
        this.mapServiceState = 'error';
        this.mapServiceLastError = `地图服务退出（代码 ${code ?? '?'}）`;
        // A duplicate/external instance may still be serving the same port.
        // Do not show a red lamp if the health endpoint is actually healthy.
        void this.mapServiceHealthy().then((healthy) => {
          if (this.mapService || this.mapServiceManualStop) return;
          if (healthy) {
            this.mapServiceState = 'online';
            this.mapServiceLastError = null;
            return;
          }
          this.scheduleMapServiceRestart(5_000);
        }).catch(() => this.scheduleMapServiceRestart(5_000));
      });
      child.unref();
      this.host?.log.info(`Map service started on port ${port}`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.mapServiceState = 'error';
      this.mapServiceLastError = detail;
      this.host?.log.warn(`Map service start failed: ${detail}`);
    }
  }

  async start(host: WorldHost): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.host = host;
    host.log.info('ETS2 World starting; watching Local\\SCSTelemetry');
    this.migrateAlertThresholds();
    this.dump.setPath(this.opts.cfg.telemetryDumpPath);
    void this.ensureMapService();
    if (this.opts.cfg.autoInstallTelemetry && this.opts.cfg.gameRoot) {
      const info = inspectGameRoot(this.opts.cfg.gameRoot);
      if (info.valid && !info.dllInstalled) {
        void this.installFromConfig(false)
          .then((state) => host.log.info(`ETS2 telemetry auto-install: ${JSON.stringify(state.lastInstall ?? {})}`))
          .catch((error) => host.log.warn(`ETS2 telemetry auto-install failed: ${error instanceof Error ? error.message : String(error)}`));
      } else if (!info.valid) {
        host.log.warn(`ETS2 telemetry auto-install skipped: ${info.error}`);
      }
    }
    this.tick();
  }

  private async stopMapService(): Promise<void> {
    this.mapServiceState = 'offline';
    this.mapServiceLastError = null;
    if (this.mapService) {
      this.mapService.kill();
      this.mapService = null;
      this.mapServiceOffline = true;
      return;
    }
    try {
      await fetch(`${this.opts.cfg.navServiceUrl.replace(/\/+$/, '')}/shutdown`, {
        method: 'POST',
        signal: AbortSignal.timeout(3_000),
      });
    } catch {
      // Service was already offline.
    }
    this.mapServiceOffline = true;
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.shm.close();
    this.jsonShm.close();
    await this.stopMapService();
    this.host = null;
  }

  private schedule(): void {
    if (!this.started) return;
    const delay = clampPoll(this.opts.cfg.pollMs);
    this.timer = setTimeout(() => {
      this.tick();
    }, delay);
    this.timer.unref?.();
  }

  private warnMissingDumpOnce(): void {
    if (this.dump.available || this.dumpWarned) return;
    this.dumpWarned = true;
    this.host?.log.warn(
      `ETS2 遥测事件日志缺失：${this.dump.currentPath}；罚款、收费站、渡轮、火车、送达、取消将不会播报（客车线路退化为 JSON 单段）。`,
    );
  }

  private tick(): void {
    if (!this.started) return;
    try {
      if (!this.jsonShm.open) this.jsonShm.connect();
      if (!this.shm.open && Date.now() - this.lastOldShmAttempt > 5000) {
        // The merged plugin publishes coordinates itself; keep this only as a
        // fallback for machines that still run the legacy plugin.
        this.lastOldShmAttempt = Date.now();
        this.shm.connect();
      }
      const jsonText = this.jsonShm.read();
      const posData = this.shm.read();
      const position = posData ? parseWorldPosition(posData) : null;
      let telemetry: Ets2Telemetry | null = null;
      if (jsonText) {
        let parsed: NewTelemetryRaw | null = null;
        try {
          parsed = JSON.parse(jsonText) as NewTelemetryRaw;
        } catch {
          parsed = null;
        }
        if (parsed) {
          // Read the dump only after the JSON parsed: DumpReader consumes
          // gameplay events on read, so a broken JSON tick must not eat them.
          const dump = this.dump.read();
          this.warnMissingDumpOnce();
          telemetry = parseJsonTelemetry(parsed, position, dump);
        }
      }
      if (!telemetry && posData) {
        // Fallback for machines that still run only the old plugin.
        telemetry = parseTelemetry(posData);
        telemetry.coach = emptyCoach();
      }
      if (!telemetry) {
        this.setConnected(false);
      } else {
        this.latest = telemetry;
        this.applyGame(telemetry.game);
        this.maybePublishTelemetry(telemetry);
        this.setConnected(telemetry.connected);
        if (telemetry.connected) {
          if (!this.wasGameConnected) {
            this.gameDisconnectedAt = 0;
            void this.ensureMapService();
          }
          this.wasGameConnected = true;
        } else {
          if (this.wasGameConnected) {
            this.wasGameConnected = false;
            this.gameDisconnectedAt = Date.now();
          }
          if (
            this.opts.cfg.mapAutoStop &&
            !this.mapServiceManualStop &&
            !this.mapServiceOffline &&
            this.gameDisconnectedAt > 0 &&
            Date.now() - this.gameDisconnectedAt > 30_000
          ) {
            void this.stopMapService();
          }
        }
        const positionAvailable = telemetry.meta?.positionAvailable !== false;
        if (telemetry.connected) {
          if (positionAvailable) {
            this.maybeLocalRoute(telemetry);
            this.maybeLandmark(telemetry);
            this.maybeRepublishJobRoute(telemetry);
          }
          this.maybeResourceAlerts(telemetry);
        }
        if (telemetry.connected && !telemetry.paused) {
          if (positionAvailable || !telemetry.coach.active) this.maybeNavigation(telemetry);
          for (const event of this.coachTracker.update(telemetry, this.opts.cfg, this.coachStageRemainingKm)) {
            this.pushEvent(
              ETS2_EVENT_TYPES[event.kind] ?? 'ets2.coach',
              event.text,
              event.priority >= 80 ? 'preempt' : 'debounce',
              { kind: event.kind },
            );
          }
          this.maybeDerivedRefuel(telemetry);
          const gameEvents = this.engine.update(telemetry);
          for (const event of gameEvents) {
            if (this.opts.cfg.cityLearnEnabled && positionAvailable) {
              if (event.kind === 'job_started' && telemetry.job.sourceCity) {
                this.cities.recordAuto(
                  telemetry.job.sourceCity,
                  telemetry.truck.world.x,
                  telemetry.truck.world.z,
                );
              } else if (event.kind === 'job_delivered' && telemetry.job.destinationCity) {
                this.cities.recordAuto(
                  telemetry.job.destinationCity,
                  telemetry.truck.world.x,
                  telemetry.truck.world.z,
                );
              }
            }
            if (event.kind === 'job_started') this.learnCompany(telemetry, 'source');
            if (event.kind === 'job_delivered') this.learnCompany(telemetry, 'destination');
            this.pushGameEvent(event);
          }
          if (positionAvailable) {
            const enteredCity = this.cities.detect(telemetry);
            if (enteredCity && this.opts.cfg.cityAnnounceEnabled) {
              this.announceCityEntry(enteredCity);
            }
          }
          this.maybeVehicleWelcome(telemetry);
          if (positionAvailable) {
            const crossing = this.countries.detect(telemetry);
            if (crossing && this.opts.cfg.countryAnnounceEnabled) {
              this.announceCountryEntry(crossing);
            }
          }
          if (positionAvailable && this.opts.cfg.radarEnabled) {
            const hit = this.radar.detect(telemetry);
            if (hit) {
              this.pushEvent(
                'ets2.radar',
                `${this.short} 电子狗：${hit.text}`,
                'preempt',
                { kind: 'radar', distanceM: hit.distanceM, type: hit.point.type },
              );
            }
          }
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.host?.log.warn(`${this.short} poll failed: ${detail}`);
      this.setConnected(false);
    } finally {
      this.schedule();
    }
  }

  /**
   * ETS2 fills the tank gradually and scs_direct_telemetry has no refuel
   * event, so a poll can see a 15-20 L jump. Reporting every jump produced a
   * burst of "加油 16 升" lines for one fill; accumulate the whole session and
   * only report after the level has been steady for a moment (or the tank is
   * full).
   *
   * Regenerative braking on electric trucks also raises the level, so a fill
   * only counts while the truck stands still: the poll right after driving is
   * a baseline (it still carries the last moving frame's regen), and sustained
   * movement discards the pending session.
   */
  private maybeDerivedRefuel(t: Ets2Telemetry): void {
    // 车牌一起进 key：同型号换车时 truckId 不变，只有车牌能看出来
    const key = `${t.truck.brand}|${t.truck.truckId}|${t.truck.licensePlate}`;
    // 里程倒退也只能是换了车，用来兜住「同型号且没车牌」的情况
    const odometerWentBack = this.fuelLastOdometerKm > 0 && t.truck.odometerKm + 1 < this.fuelLastOdometerKm;
    if (key !== this.lastFuelTruckKey || odometerWentBack) {
      this.lastFuelTruckKey = key;
      this.fuelLastOdometerKm = t.truck.odometerKm;
      this.fuelLastL = t.truck.fuelL;
      this.fuelSessionL = 0;
      // The first poll may already be rolling; remember that so its delta is
      // not mistaken for a fill on the next (stationary) poll.
      this.fuelMovingPolls = t.truck.speedKmh >= 1 ? 1 : 0;
      return;
    }
    const now = Date.now();
    const fuel = t.truck.fuelL;
    const delta = fuel - this.fuelLastL;
    this.fuelLastL = fuel;
    this.fuelLastOdometerKm = t.truck.odometerKm;
    if (t.paused) {
      this.fuelSessionL = 0;
      this.fuelMovingPolls = 0;
      return;
    }

    if (t.truck.speedKmh >= 1) {
      this.fuelMovingPolls += 1;
      // A single jittery poll should not split one fill in half; real driving
      // clears it so miles of regen can never add up to a "refuel".
      if (this.fuelMovingPolls >= 2) this.fuelSessionL = 0;
      return;
    }

    const justStopped = this.fuelMovingPolls > 0;
    this.fuelMovingPolls = 0;
    if (!justStopped && delta > 0.2) {
      this.fuelSessionL += delta;
      this.fuelSessionAt = now;
    }
    if (this.fuelSessionL < 0.5) return;
    const full =
      t.truck.fuelCapacityL > 0 && fuel >= t.truck.fuelCapacityL - 0.5;
    const settled = now - this.fuelSessionAt >= 1500;
    if (!full && !settled) return;
    const amount = this.fuelSessionL;
    this.fuelSessionL = 0;
    if (amount < 5) return;
    if (!t.events.special.refuel) {
      t.events.special.refuel = true;
      t.events.refuel.amount = amount;
    }
  }

  private connectionStatePath(): string {
    return join(this.opts.dataDir, 'announce-connection.json');
  }

  private loadConnectionState(): void {
    if (this.connectionStateLoaded) return;
    this.connectionStateLoaded = true;
    try {
      const path = this.connectionStatePath();
      if (!existsSync(path)) return;
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { state?: string };
      if (parsed.state === 'connected' || parsed.state === 'disconnected') {
        this.announcedConnectionState = parsed.state;
      }
    } catch {
      // Ignore a corrupt state file; the next connection will announce.
    }
  }

  private saveConnectionState(): void {
    try {
      writeFileSync(
        this.connectionStatePath(),
        JSON.stringify({ state: this.announcedConnectionState, at: Date.now() }),
        'utf8',
      );
    } catch {
      // Read-only data dirs still keep the in-memory state.
    }
  }

  private setConnected(connected: boolean): void {
    if (this.lastConnected === connected) return;
    const first = this.lastConnected === null;
    // A real disconnect means the game was closed or returned to the menu;
    // the next connected engine start is a new welcome session.
    if (!connected && this.lastConnected === true) {
      this.vehicleWelcomeAnnounced.clear();
      this.pendingWelcome = null;
    }
    this.lastConnected = connected;
    if (first && !connected) return;
    this.loadConnectionState();
    // Recreating the world while telemetry stayed connected must not repeat
    // "遥测已连接"; only announce a connected edge after a real disconnect.
    const duplicateConnected = connected && this.announcedConnectionState === 'connected';
    this.announcedConnectionState = connected ? 'connected' : 'disconnected';
    this.saveConnectionState();
    if (duplicateConnected) return;
    this.pushEvent(
      'ets2.connection',
      connected
        ? `${this.short} 遥测已连接，可以读取车况了。`
        : `${this.short} 遥测断开（游戏关闭或退回菜单）。`,
      'debounce',
      { kind: 'connection', connected },
    );
  }

  private pushGameEvent(event: GameEvent): void {
    this.pushEvent(
      ETS2_EVENT_TYPES[event.kind],
      event.text.replace(/^ETS2\b/, this.short),
      event.priority >= 80 ? 'preempt' : 'debounce',
      { kind: event.kind },
    );
  }

  /**
   * Suppresses an identical high-level announcement that another world
   * instance (or an earlier run after a restart) already pushed recently.
   * Stored in the world data dir so it survives Coopanion restarts.
   */
  private shouldSkipAnnouncement(type: string, text: string): boolean {
    const windowMs = ANNOUNCE_DEDUPE_MS[type];
    if (!windowMs) return false;
    const path = join(this.opts.dataDir, 'announce-dedupe.json');
    const now = Date.now();
    let map: Record<string, number> = {};
    try {
      if (existsSync(path)) {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, number>;
        if (parsed && typeof parsed === 'object') map = parsed;
      }
    } catch {
      map = {};
    }
    for (const [key, at] of Object.entries(map)) {
      if (!Number.isFinite(at) || now - at > ANNOUNCE_DEDUPE_MAX_AGE_MS) delete map[key];
    }
    const key = `${type}\u0000${text}`;
    const last = map[key] ?? 0;
    if (now - last < windowMs) return true;
    map[key] = now;
    try {
      writeFileSync(path, JSON.stringify(map), 'utf8');
    } catch {
      // A read-only data dir must not stop announcements.
    }
    return false;
  }

  private pushEvent(
    type: string,
    text: string,
    trigger: 'preempt' | 'interrupt' | 'flush' | 'debounce' | 'piggyback',
    meta: Record<string, unknown>,
  ): void {
    if (!this.host) return;
    if (this.shouldSkipAnnouncement(type, text)) return;
    const ts = new Date().toISOString();
    this.events.push({ ts, kind: type, text });
    this.events = this.events.slice(-60);
    void this.host.pushEvent(
      {
        type,
        ts,
        source: this.id,
        origin: 'external',
        senderKey: this.id,
        text,
        meta,
      },
      { trigger },
    ).catch(() => undefined);
  }

  private mapDataRoot(): string {
    return fileURLToPath(new URL('../data/trucknav', import.meta.url));
  }

  private mapDataFiles(game: 'ets2' | 'ats', part: 'visual' | 'road'): Array<{ url: string; target: string }> {
    const base = `https://raw.githubusercontent.com/KongGithubDev/TruckNav-Sim-Advanced/master/public/data/${game}`;
    const root = join(this.mapDataRoot(), game);
    if (part === 'visual') {
      return [
        { url: `${base}/map-data/tiles/roads.mp3`, target: join(root, 'map-data', 'tiles', 'roads.mp3') },
        { url: `${base}/map-data/tiles/map-data-combined.mp3`, target: join(root, 'map-data', 'tiles', 'map-data-combined.mp3') },
      ];
    }
    return [
      { url: `${base}/roadnetwork/graph.bin`, target: join(root, 'roadnetwork', 'graph.bin') },
      { url: `${base}/roadnetwork/geometry.bin`, target: join(root, 'roadnetwork', 'geometry.bin') },
    ];
  }

  private async downloadMapData(gameValue: unknown, partValue: unknown): Promise<Record<string, unknown>> {
    const game = gameValue === 'ats' ? 'ats' : 'ets2';
    const part = partValue === 'road' ? 'road' : 'visual';
    for (const file of this.mapDataFiles(game, part)) {
      mkdirSync(dirname(file.target), { recursive: true });
      const response = await fetch(file.url, { signal: AbortSignal.timeout(10 * 60_000) });
      if (!response.ok) throw new Error(`download ${file.url} failed: HTTP ${response.status}`);
      const temp = `${file.target}.download`;
      writeFileSync(temp, Buffer.from(await response.arrayBuffer()));
      renameSync(temp, file.target);
    }
    return this.mapState();
  }

  private async deleteMapData(gameValue: unknown, partValue: unknown): Promise<Record<string, unknown>> {
    const game = gameValue === 'ats' ? 'ats' : 'ets2';
    const part = partValue === 'road' ? 'road' : 'visual';
    for (const file of this.mapDataFiles(game, part)) {
      if (existsSync(file.target)) rmSync(file.target, { force: true });
    }
    return this.mapState();
  }

  private async setMapConfig(patch: unknown): Promise<Record<string, unknown>> {
    if (!patch || typeof patch !== 'object') throw new Error('invalid config');
    const input = patch as Record<string, unknown>;
    const allowed: Record<string, 'boolean' | 'string' | 'number'> = {
      mapUiEnabled: 'boolean',
      mapVisualEnabled: 'boolean',
      routeDataEnabled: 'boolean',
      mapAutoStop: 'boolean',
      navServiceEnabled: 'boolean',
      companyLearningEnabled: 'boolean',
      navServiceUrl: 'string',
      navOffRouteM: 'number',
      restAlertMinutes: 'number',
      damageAlertRatio: 'number',
    };
    const next: Partial<Ets2ConfigSection> = {};
    for (const [key, kind] of Object.entries(allowed)) {
      if (!(key in input)) continue;
      const value = input[key];
      if (kind === 'boolean') (next as Record<string, unknown>)[key] = Boolean(value);
      else if (kind === 'string') (next as Record<string, unknown>)[key] = String(value);
      else (next as Record<string, unknown>)[key] = Number(value);
    }
    Object.assign(this.opts.cfg, next);
    this.opts.persist?.(next);
    return this.mapState();
  }

  private async mapState(): Promise<Record<string, unknown>> {
    let serviceOnline = false;
    try {
      const response = await fetch(`${this.opts.cfg.navServiceUrl.replace(/\/+$/, '')}/health`, {
        signal: AbortSignal.timeout(1_500),
      });
      serviceOnline = response.ok;
    } catch {
      serviceOnline = false;
    }
    const root = fileURLToPath(new URL('../data/trucknav', import.meta.url));
    const data = ['ets2', 'ats'].map((game) => {
      const base = join(root, game);
      const roads = join(base, 'map-data', 'tiles', 'roads.mp3');
      const mapData = join(base, 'map-data', 'tiles', 'map-data-combined.mp3');
      const graph = join(base, 'roadnetwork', 'graph.bin');
      const geometry = join(base, 'roadnetwork', 'geometry.bin');
      const bytes = [roads, mapData, graph, geometry]
        .filter((path) => existsSync(path))
        .reduce((sum, path) => sum + statSync(path).size, 0);
      return {
        game,
        mapTiles: existsSync(roads) && existsSync(mapData),
        roadNetwork: existsSync(graph) && existsSync(geometry),
        bytes,
      };
    });
    return {
      mapUiEnabled: this.opts.cfg.mapUiEnabled,
      mapVisualEnabled: this.opts.cfg.mapVisualEnabled,
      routeDataEnabled: this.opts.cfg.routeDataEnabled,
      mapAutoStop: this.opts.cfg.mapAutoStop,
      navServiceEnabled: this.opts.cfg.navServiceEnabled,
      navServiceUrl: this.opts.cfg.navServiceUrl,
      navOffRouteM: this.opts.cfg.navOffRouteM,
      companyLearningEnabled: this.opts.cfg.companyLearningEnabled,
      restAlertMinutes: this.opts.cfg.restAlertMinutes,
      damageAlertRatio: this.opts.cfg.damageAlertRatio,
      serviceOnline,
      dataRoot: root,
      data,
    };
  }

  private installState(): Record<string, unknown> {
    const info = inspectGameRoot(this.opts.cfg.gameRoot);
    return {
      gameRoot: info.gameRoot,
      valid: info.valid,
      error: info.error,
      dllInstalled: info.dllInstalled,
      dllBytes: info.dllBytes,
      dllPath: info.dllPath,
      autoInstallTelemetry: this.opts.cfg.autoInstallTelemetry,
      lastInstall:
        this.lastInstall &&
        info.gameRoot &&
        this.lastInstall.dllPath.toLowerCase().startsWith(info.gameRoot.toLowerCase())
          ? this.lastInstall
          : null,
    };
  }

  private async invokePanel(
    panel: string,
    method: string,
    args: unknown[],
  ): Promise<unknown> {
    if (panel === 'install') {
      switch (method) {
        case 'state':
          return this.installState();
        case 'setPath':
          return this.setGameRoot(typeof args[0] === 'string' ? args[0] : '');
        case 'setAuto':
          return this.setAutoInstall(args[0] === true);
        case 'install':
          return this.installFromConfig(true, typeof args[0] === 'string' ? args[0] : undefined);
        default:
          throw new Error(`unknown method: ${method}`);
      }
    }
    if (panel === 'map') {
      switch (method) {
        case 'state':
          return this.mapState();
        case 'setConfig':
          return this.setMapConfig(args[0]);
        case 'download':
          return this.downloadMapData(args[0], args[1]);
        case 'delete':
          return this.deleteMapData(args[0], args[1]);
        case 'startService':
          this.mapServiceManualStop = false;
          await this.ensureMapService();
          return this.mapState();
        case 'stopService':
          this.mapServiceManualStop = true;
          await this.stopMapService();
          return this.mapState();
      }
    }
    if (panel === 'cities') {
      switch (method) {
        case 'state':
          return this.cityState();
        case 'record': {
          const payload = args[0] && typeof args[0] === 'object'
            ? (args[0] as Record<string, unknown>)
            : {};
          return this.recordCity(payload);
        }
        case 'delete':
          return this.deleteCity(typeof args[0] === 'string' ? args[0] : '');
        case 'clear':
          return this.clearCities();
        default:
          throw new Error(`unknown method: ${method}`);
      }
    }
    throw new Error(`unknown panel: ${panel}`);
  }

  private setGameRoot(raw: string): Record<string, unknown> {
    const input = raw.trim();
    if (!input) {
      this.opts.cfg.gameRoot = '';
      this.opts.persist?.({ gameRoot: '' });
      return this.installState();
    }
    const info = inspectGameRoot(input);
    if (!info.valid) throw new Error(info.error ?? '无效的游戏根目录');
    this.opts.cfg.gameRoot = info.gameRoot;
    this.opts.persist?.({ gameRoot: info.gameRoot });
    return this.installState();
  }

  private setAutoInstall(enabled: boolean): Record<string, unknown> {
    this.opts.cfg.autoInstallTelemetry = enabled;
    this.opts.persist?.({ autoInstallTelemetry: enabled });
    return this.installState();
  }

  private async installFromConfig(force: boolean, rawRoot?: string): Promise<Record<string, unknown>> {
    const input = (rawRoot ?? this.opts.cfg.gameRoot).trim();
    if (!input) throw new Error('请先选择 ETS2 游戏根目录');
    const info = inspectGameRoot(input);
    if (!info.valid) throw new Error(info.error ?? '无效的游戏根目录');
    if (this.opts.cfg.gameRoot !== info.gameRoot) {
      this.opts.cfg.gameRoot = info.gameRoot;
      this.opts.persist?.({ gameRoot: info.gameRoot });
    }
    if (!force && info.dllInstalled) return this.installState();
    const result = await installScsTelemetry(info.gameRoot);
    this.lastInstall = { ...result, at: new Date().toISOString() };
    this.host?.log.info(`ETS2 telemetry installed: ${result.dllPath}`);
    return this.installState();
  }

  private async installTelemetryTool(args: Record<string, unknown>): Promise<string> {
    const root = typeof args.game_root === 'string' ? args.game_root : undefined;
    await this.installFromConfig(true, root);
    return this.lastInstall?.message ?? '遥测已安装。重启游戏后生效。';
  }

  private cityState(): Record<string, unknown> {
    if (this.latest) this.cities.remember(this.latest);
    return {
      count: this.cities.count,
      current: this.cities.current,
      cities: this.cities.nearest(500),
      hasTelemetry: Boolean(this.latest?.connected),
    };
  }

  private recordCity(args: Record<string, unknown>): Record<string, unknown> {
    const t = this.latest;
    if (!t?.connected) throw new Error('ETS2 还没连接，先进入驾驶界面');
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!name) throw new Error('请填写城市名');
    this.cities.record(
      name,
      t.truck.world.x,
      t.truck.world.z,
      args.radius_m == null ? this.opts.cfg.cityRadiusM : Number(args.radius_m),
      'manual',
    );
    return this.cityState();
  }

  private deleteCity(id: string): Record<string, unknown> {
    if (!id) throw new Error('缺少城市 id');
    this.cities.remove(id);
    return this.cityState();
  }

  private clearCities(): Record<string, unknown> {
    this.cities.clear();
    return this.cityState();
  }

  private cityText(limit: number): string {
    if (this.latest) this.cities.remember(this.latest);
    const current = this.cities.current;
    const rows = this.cities.nearest(limit);
    const head = current
      ? `当前在 ${this.cityName(current)}（半径 ${current.radiusM} 米）`
      : `当前不在已记录的城市范围内（本地共 ${this.cities.count} 个）`;
    if (!rows.length) return `${head}。还没有城市记录：接单/送达会自动学习，或在「城市记录」面板手动记录。`;
    return [
      head,
      ...rows.map((p) => {
        const distance = p.distanceM == null ? '--' : `${fmt(p.distanceM)} m`;
        return `${this.cityName(p)}（${p.source === 'manual' ? '手动' : '自动'}，${distance}，半径 ${p.radiusM} m）`;
      }),
    ].join('\n');
  }

  private recordCityTool(args: Record<string, unknown>): string {
    this.recordCity(args);
    const name = String(args.name ?? '').trim();
    return `已记录城市：${name}。以后进入它 ${args.radius_m ?? this.opts.cfg.cityRadiusM} 米范围时会播报。`;
  }

  private statusText(): string {
    const t = this.latest;
    if (!t) {
      const info = inspectGameRoot(this.opts.cfg.gameRoot);
      const hint = info.dllInstalled
        ? '请启动游戏并进入驾驶界面。'
        : '可先在 World 的「遥测安装」面板选择游戏根目录并安装 scs_direct_telemetry.dll。';
      return `${this.short} 遥测未连接：${hint}`;
    }
    if (!t.connected) return `${this.short} 共享内存没连上：确认 scs_direct_telemetry.dll 在 bin\\win_x64\\plugins。`;
    const tr = t.truck;
    const job = t.job;
    const cargoLoss = job.active && job.cargoLoaded ? `，货损：${fmt(job.cargoDamage * 100, 1)}%` : '';
    return [
      `连接：${t.connected ? '是' : '否'}${t.paused ? '（暂停）' : ''}`,
      `速度：${fmt(tr.speedKmh)} km/h${tr.speedLimitKmh > 1 ? ` / 限速 ${fmt(tr.speedLimitKmh)}` : ''}`,
      `档位：${tr.displayedGear || tr.gear}，转速：${fmt(tr.rpm)}`,
      `油量：${tr.fuelRatio == null ? '--' : `${fmt(tr.fuelRatio * 100)}%`}（${fmt(tr.fuelL, 1)} L，续航 ${fmt(tr.fuelRangeKm)} km）`,
      `AdBlue：${tr.adblueRatio == null ? '--' : `${fmt(tr.adblueRatio * 100)}%`}`,
      `${this.wearText(tr, true)}${cargoLoss}，总里程：${fmt(tr.odometerKm)} km`,
      job.destinationCity
        ? `任务：${job.cargo || '货物'}，${job.sourceCity || '?'} → ${job.destinationCity}，剩余 ${fmt(tr.navDistanceM / 1000, 1)} km，运费 ${this.currency}${fmt(job.income)}`
        : '任务：无',
      ...(t.coach.active ? [this.coachText(t)] : []),
      `电子狗：${this.radar.count} 个点位`,
    ].join('\n');
  }

  private coachText(t: Ets2Telemetry): string {
    const coach = t.coach;
    if (!coach.available) return '客运：未检测到新遥测（需要 scs_direct_telemetry.dll）。';
    if (!coach.active) return '客运：当前没有客运任务。';
    const stage = coach.stages[coach.stageIndex];
    if (!stage) return '客运：任务进行中，但还没有分段站点数据。';
    const kind = coach.market === 'tourist_job'
      ? '观光'
      : coach.market === 'quick_job'
        ? '快速客运'
        : '合同客运';
    return `客运：${kind}，第 ${coach.stageIndex + 1}/${coach.stagesCount} 段，` +
      `${stage.source.name || '?'} → ${stage.destination.name || '?'}，` +
      `满意度 ${Math.round(coach.satisfaction * 100)}%，` +
      `计划 ${this.gameClock(stage.departurePlanned)} 发 / ${this.gameClock(stage.arrivalPlanned)} 到，` +
      `上 ${stage.entering} 人 / 下 ${stage.leaving} 人。`;
  }

  private coachRouteText(): string {
    const coach = this.latest?.coach;
    if (!coach?.available) return '未检测到客车遥测（需要 scs_direct_telemetry.dll）。';
    if (!coach.active) return '当前没有客运任务。';
    const lines = [
      `客运：${coach.market || '客运任务'}，第 ${coach.stageIndex + 1}/${coach.stagesCount} 段，` +
      `${Math.round(coach.plannedDistanceKm)} 公里，${this.currency}${fmt(coach.income)}，` +
      `满意度 ${Math.round(coach.satisfaction * 100)}%。`,
    ];
    coach.stages.forEach((stage, index) => {
      lines.push(
        `${index + 1}. ${stage.source.name || '?'} → ${stage.destination.name || '?'}；` +
        `计划 ${this.gameClock(stage.departurePlanned)} 发，${this.gameClock(stage.arrivalPlanned)} 到；` +
        `上 ${stage.entering} 人 / 下 ${stage.leaving} 人。`,
      );
    });
    return lines.join('\n');
  }

  private recentText(limit: number): string {
    const n = Math.max(1, Math.min(30, Math.round(limit)));
    const recent = this.events.slice(-n).reverse();
    if (!recent.length) return `没有 ${this.short} 事件。`;
    return recent
      .map((e) => {
        const time = new Date(e.ts).toLocaleTimeString('zh-CN', { hour12: false });
        return `${time} ${e.text}`;
      })
      .join('\n');
  }

  private aheadText(args: Record<string, unknown>): string {
    if (!this.routeFollower) return '当前没有可用的本地路线，无法查询前方设施。';
    const allowed = new Set(['fuel', 'parking', 'service', 'toll']);
    const requested = Array.isArray(args.types)
      ? args.types.map((value) => String(value)).filter((value) => allowed.has(value))
      : [...allowed];
    const types = requested.length ? requested : [...allowed];
    const maxKm = Math.max(1, Math.min(1000, Number(args.maxKm) || 50));
    const limit = Math.max(1, Math.min(20, Math.round(Number(args.limit) || 20)));
    const route = this.routeFollower;
    const currentKm = route.progressKm;
    const displayScale = this.routeDisplayScale > 0 ? this.routeDisplayScale : 1;
    const labels: Record<string, string> = {
      fuel: '加油站',
      parking: '停车/休息区',
      service: '维修站',
      toll: '收费站',
    };
    type Candidate = { type: string; name: string; x: number; z: number };
    const candidates: Candidate[] = [];
    const fuelCandidates: Candidate[] = [];
    for (const point of this.facilities) {
      if (
        (point.type === 'fuel' || point.type === 'parking' || point.type === 'service') &&
        !this.isNearGarage(point)
      ) {
        const candidate = { type: point.type, name: labels[point.type]!, x: point.x, z: point.z };
        (point.type === 'fuel' ? fuelCandidates : candidates).push(candidate);
      }
    }
    for (const point of this.radar.list()) {
      if (point.type === 'toll') {
        candidates.push({
          type: 'toll',
          name: point.name.startsWith('地图') ? labels.toll! : point.name,
          x: point.x,
          z: point.z,
        });
      }
    }
    for (const point of this.loadCustomPois()) {
      if (allowed.has(point.type)) {
        const candidate = {
          type: point.type,
          name: point.name || labels[point.type] || point.type,
          x: point.x,
          z: point.z,
        };
        (point.type === 'fuel' ? fuelCandidates : candidates).push(candidate);
      }
    }
    candidates.push(...this.groupNearby(fuelCandidates));

    const seen = new Set<string>();
    const items: Array<{ type: string; name: string; distanceKm: number; side: string }> = [];
    for (const candidate of candidates) {
      if (!types.includes(candidate.type)) continue;
      const projection = route.project({ x: candidate.x, z: candidate.z });
      const corridorM = candidate.type === 'fuel'
        ? (this.game === 'ats' ? 1600 : 800)
        : candidate.type === 'toll' ? 500 : 600;
      if (projection.offsetM > corridorM) continue;
      const distanceKm = (projection.alongKm - currentKm) * displayScale;
      if (distanceKm < 0.05 || distanceKm > maxKm) continue;
      const key = `${candidate.type}:${Math.round(candidate.x / 20)}:${Math.round(candidate.z / 20)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const side = projection.side < 0 ? '左侧' : projection.side > 0 ? '右侧' : '附近';
      items.push({ type: candidate.type, name: candidate.name, distanceKm, side });
    }
    items.sort((a, b) => a.distanceKm - b.distanceKm);
    const selected = items.slice(0, limit);
    if (!selected.length) {
      return `前方 ${maxKm} 公里内没有找到${types.map((type) => labels[type] ?? type).join('、')}。`;
    }
    if (selected.length === 1) {
      const item = selected[0]!;
      return `前方约 ${fmt(item.distanceKm, 1)} 公里有${item.name}（${item.side}）。`;
    }
    return [
      `前方 ${maxKm} 公里内的路线设施：`,
      ...selected.map((item) => `- 约 ${fmt(item.distanceKm, 1)} 公里：${item.name}（${item.side}）`),
    ].join('\n');
  }

  private radarText(limit: number): string {
    const n = Math.max(1, Math.min(30, Math.round(limit)));
    const points = this.radar.nearest(this.latest, n);
    if (!points.length) return '电子狗还没有点位。';
    return points
      .map((p) => {
        const distance = p.distanceM == null ? '--' : `${fmt(p.distanceM)} m`;
        const limit = p.speedLimitKmh ? `，限速 ${p.speedLimitKmh}` : '';
        return `${p.name}（${p.type}，${distance}${limit}）`;
      })
      .join('\n');
  }

  private recordRadar(args: Record<string, unknown>): string {
    if (!this.latest?.connected) throw new Error('ETS2 还没连接，先进入驾驶界面');
    const point = this.radar.record(this.latest, {
      type: typeof args.type === 'string' ? args.type : 'speed_camera',
      name: typeof args.name === 'string' ? args.name : undefined,
      radiusM: args.radius_m == null ? undefined : Number(args.radius_m),
    });
    return `已记录：${point.name}（${point.type}，半径 ${point.radiusM} m）。当前共 ${this.radar.count} 个点位。`;
  }
}
