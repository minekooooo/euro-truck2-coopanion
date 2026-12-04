/**
 * SCS Telemetry shared-memory reader.
 *
 * The byte layout is the SCS SDK 1.12 / `scs-sdk-plugin` revision 12 layout used by
 * `Local\SCSTelemetry`. It is a direct port of the Python reader in the standalone
 * D:\euro app; keep the zone offsets in sync with `SCSSdkConvert.cs`.
 */
import koffi from 'koffi';
import type { DumpGameplay } from './coach/dump.ts';
import { emptyCoach, type CoachState } from './coach/types.ts';

const MAP_SIZE = 32 * 1024;
const FILE_MAP_READ = 0x0004;
const AREAS = [0, 40, 500, 700, 1500, 1640, 2000, 2200, 2300, 4000, 4200, 4300, 4400, 6000];

export interface TruckState {
  brand: string;
  truckName: string;
  truckId: string;
  speedMs: number;
  speedKmh: number;
  rpm: number;
  gear: number;
  displayedGear: number;
  fuelL: number;
  fuelCapacityL: number;
  fuelRatio: number | null;
  fuelRangeKm: number;
  adblueRatio: number | null;
  /**
   * 车身最大磨损：发动机 / 变速箱 / 驾驶室 / 底盘 四项的最大值。
   * 轮胎（wheels）单列在 wear 里，不参与这个数——游戏里轮胎磨损和车损是分开的。
   */
  damageMax: number;
  wear: {
    engine: number;
    transmission: number;
    cabin: number;
    chassis: number;
    wheels: number;
  };
  /** 车牌，同型号的两台车也能区分开（换车时用来重置基线）。 */
  licensePlate: string;
  odometerKm: number;
  navDistanceM: number;
  navTimeS: number;
  speedLimitKmh: number;
  parkingBrake: boolean;
  engineOn: boolean;
  /** True for electric trucks (truck.electric.enabled): regen charges the level. */
  electric: boolean;
  warnings: Record<string, boolean>;
  world: { x: number; y: number; z: number; heading: number };
  accelMag: number;
}

export interface JobState {
  active: boolean;
  /** True once the job cargo is loaded; does not merely mean a trailer is attached. */
  cargoLoaded: boolean;
  cargo: string;
  cargoMassKg: number;
  cargoDamage: number;
  sourceCity: string;
  sourceCityId: string;
  sourceCompany: string;
  sourceCompanyId: string;
  destinationCity: string;
  destinationCityId: string;
  destinationCompany: string;
  destinationCompanyId: string;
  plannedDistanceKm: number;
  income: number;
  remainingDistanceKm: number;
}

export interface SpecialEvents {
  onJob: boolean;
  jobFinished: boolean;
  jobCancelled: boolean;
  jobDelivered: boolean;
  fined: boolean;
  tollgate: boolean;
  ferry: boolean;
  train: boolean;
  refuel: boolean;
  refuelPayed: boolean;
}

export interface GameEvents {
  special: SpecialEvents;
  /**
   * 一个轮询周期内可能落进多笔同类事件（例：一次连环碰撞连扣 3 次）。
   * amount / count 是该周期的合计，offences 按原因分开记，避免只留最后一笔。
   */
  fine: {
    amount: number;
    offence: string;
    count: number;
    offences: Record<string, { amount: number; count: number }>;
  };
  toll: { amount: number; count: number };
  ferry: { source: string; target: string; pay: number };
  train: { source: string; target: string; pay: number };
  delivery: {
    revenue: number;
    distanceKm: number;
    cargoDamage: number;
    xp: number;
  };
  cancelled: { penalty: number };
  refuel: { amount: number };
}

export interface Ets2Telemetry {
  mappingOpen: boolean;
  connected: boolean;
  sdkActive: boolean;
  paused: boolean;
  dllVersion: number;
  game: number;
  gameVersion: string;
  telemetryVersion: string;
  /** Absolute in-game minutes since 00:00 of the first in-game day. */
  gameTimeMin: number;
  /** Game minutes until the next rest stop; 0 when unavailable. */
  nextRestStopMin: number;
  /** SCS local.scale: game seconds per real second. */
  localScale: number;
  truck: TruckState;
  job: JobState;
  coach: CoachState;
  events: GameEvents;
  rawOk: boolean;
  errors: string[];
  readAt: number;
  meta?: Record<string, unknown>;
}

class Reader {
  off = 0;
  area = 0;
  truncated = false;

  constructor(private readonly b: Buffer) {}

  take(n: number): Buffer {
    if (this.off + n > this.b.length) {
      this.truncated = true;
      this.off = this.b.length;
      return Buffer.alloc(n);
    }
    const out = this.b.subarray(this.off, this.off + n);
    this.off += n;
    return out;
  }

  skip(n: number): void {
    this.take(n);
  }

  align4(): void {
    this.off += (-this.off) % 4;
  }

  bool(): boolean {
    return this.take(1)[0] !== 0;
  }

  u32(): number {
    this.align4();
    return this.take(4).readUInt32LE(0);
  }

  i32(): number {
    this.align4();
    return this.take(4).readInt32LE(0);
  }

  f32(): number {
    this.align4();
    return this.take(4).readFloatLE(0);
  }

  f64(): number {
    this.align4();
    return this.take(8).readDoubleLE(0);
  }

  u64(): number {
    return Number(this.take(8).readBigUInt64LE(0));
  }

  i64(): number {
    return Number(this.take(8).readBigInt64LE(0));
  }

  str(n: number): string {
    const raw = this.take(n);
    const zero = raw.indexOf(0);
    return (zero >= 0 ? raw.subarray(0, zero) : raw).toString('utf8').trim();
  }

  fvec(): { x: number; y: number; z: number } {
    return { x: this.f32(), y: this.f32(), z: this.f32() };
  }

  next(): void {
    this.area += 1;
    if (this.area < AREAS.length) this.off = AREAS[this.area]!;
  }
}

function emptyTruck(): TruckState {
  return {
    brand: '',
    truckName: '',
    truckId: '',
    speedMs: 0,
    speedKmh: 0,
    rpm: 0,
    gear: 0,
    displayedGear: 0,
    fuelL: 0,
    fuelCapacityL: 0,
    fuelRatio: null,
    fuelRangeKm: 0,
    adblueRatio: null,
    damageMax: 0,
    wear: { engine: 0, transmission: 0, cabin: 0, chassis: 0, wheels: 0 },
    licensePlate: '',
    odometerKm: 0,
    navDistanceM: 0,
    navTimeS: 0,
    speedLimitKmh: 0,
    parkingBrake: false,
    engineOn: false,
    electric: false,
    warnings: {},
    world: { x: 0, y: 0, z: 0, heading: 0 },
    accelMag: 0,
  };
}

function emptyJob(): JobState {
  return {
    active: false,
    cargoLoaded: false,
    cargo: '',
    cargoMassKg: 0,
    cargoDamage: 0,
    sourceCity: '',
    sourceCityId: '',
    sourceCompany: '',
    sourceCompanyId: '',
    destinationCity: '',
    destinationCityId: '',
    destinationCompany: '',
    destinationCompanyId: '',
    plannedDistanceKm: 0,
    income: 0,
    remainingDistanceKm: 0,
  };
}

function emptyEvents(): GameEvents {
  return {
    special: {
      onJob: false,
      jobFinished: false,
      jobCancelled: false,
      jobDelivered: false,
      fined: false,
      tollgate: false,
      ferry: false,
      train: false,
      refuel: false,
      refuelPayed: false,
    },
    fine: { amount: 0, offence: '', count: 0, offences: {} },
    toll: { amount: 0, count: 0 },
    ferry: { source: '', target: '', pay: 0 },
    train: { source: '', target: '', pay: 0 },
    delivery: { revenue: 0, distanceKm: 0, cargoDamage: 0, xp: 0 },
    cancelled: { penalty: 0 },
    refuel: { amount: 0 },
  };
}

export function parseTelemetry(data: Buffer): Ets2Telemetry {
  const t: Ets2Telemetry = {
    mappingOpen: true,
    connected: false,
    sdkActive: false,
    paused: false,
    dllVersion: 0,
    game: 0,
    gameVersion: '',
    telemetryVersion: '',
    gameTimeMin: 0,
    nextRestStopMin: 0,
    localScale: 1,
    truck: emptyTruck(),
    job: emptyJob(),
    coach: emptyCoach(),
    events: emptyEvents(),
    rawOk: true,
    errors: [],
    readAt: Date.now(),
  };
  const r = new Reader(data);

  // zone 0
  t.sdkActive = r.bool();
  r.skip(3);
  t.paused = r.bool();
  r.skip(3);
  r.u64(); // timestamp
  r.u64(); // simulation
  r.u64(); // render
  r.i64(); // multiplayer offset
  r.next();

  // zone 1
  t.dllVersion = r.u32();
  const gvMajor = r.u32();
  const gvMinor = r.u32();
  t.game = r.u32();
  const tvMajor = r.u32();
  const tvMinor = r.u32();
  t.gameVersion = `${gvMajor}.${gvMinor}`;
  t.telemetryVersion = `${tvMajor}.${tvMinor}`;
  const gameTimeMin = r.u32();
  r.u32(); // forward gear count
  r.u32(); // reverse gear count
  r.u32(); // retarder steps
  r.u32(); // wheel count
  r.u32(); // selector count
  const deliveryTime = r.u32();
  r.u32(); // max trailer count
  r.u32(); // cargo units
  const plannedDistanceKm = r.u32();
  r.u32(); // hshifter slot
  r.u32(); // retarder level
  r.u32(); // aux front
  r.u32(); // aux roof
  r.skip(16 * 4); // wheel substances
  r.skip(32 * 4); // slot handle positions
  r.skip(32 * 4); // slot selectors
  const jobDeliveryTime = r.u32();
  r.u32(); // job started
  r.u32(); // job finished
  r.next();

  // zone 2
  const nextRestStop = r.i32();
  const gear = r.i32();
  const displayedGear = r.i32();
  r.skip(32 * 4); // slot gears
  const earnedXp = r.i32();
  r.next();

  // zone 3: 193 floats (700..1472)
  const scale = r.f32();
  const fuelCapacityL = r.f32();
  r.f32(); // fuel warning factor
  const adblueCapacityL = r.f32();
  r.f32(); // adblue warning factor
  r.f32();
  r.f32();
  r.f32();
  r.f32();
  r.f32();
  r.f32(); // engine rpm max
  r.f32(); // differential ratio
  const cargoMassKg = r.f32();
  r.skip(16 * 4); // wheel radius
  r.skip(24 * 4); // forward gear ratios
  r.skip(8 * 4); // reverse gear ratios
  r.f32(); // cargo unit mass
  const speedMs = r.f32();
  const rpm = r.f32();
  r.f32();
  r.f32();
  r.f32();
  r.f32();
  r.f32();
  r.f32();
  r.f32();
  r.f32();
  r.f32(); // cruise control speed
  r.f32();
  r.f32();
  const fuelL = r.f32();
  r.f32(); // avg consumption
  const fuelRangeKm = r.f32();
  const adblueAmount = r.f32();
  r.f32();
  r.f32();
  r.f32();
  r.f32();
  r.f32(); // dashboard backlight
  const damageEngine = r.f32();
  const damageTransmission = r.f32();
  const damageCabin = r.f32();
  const damageChassis = r.f32();
  const damageWheels = r.f32();
  const odometerKm = r.f32();
  const navDistanceM = r.f32();
  const navTimeS = r.f32();
  const speedLimitMs = r.f32();
  r.skip(16 * 4 * 6); // susp, velocity, steering, rotation, lift, lift offset
  const deliveredCargoDamage = r.f32();
  const deliveredDistanceKm = r.f32();
  const refuelAmount = r.f32();
  const jobCargoDamage = r.f32();
  if (r.off !== 1472) {
    t.rawOk = false;
    t.errors.push(`zone3 offset ${r.off}, expected 1472`);
  }
  r.next();

  // zone 4: booleans
  r.skip(16 * 4); // steerable/simulated/powered/liftable
  const cargoLoaded = r.bool();
  const specialJob = r.bool();
  const parkingBrake = r.bool();
  r.bool(); // motor brake
  const warnAir = r.bool();
  const warnAirEmergency = r.bool();
  const warnFuel = r.bool();
  const warnAdblue = r.bool();
  const warnOil = r.bool();
  const warnWater = r.bool();
  const warnBattery = r.bool();
  const electricOn = r.bool();
  const engineOn = r.bool();
  r.bool(); // wipers
  r.bool();
  r.bool();
  r.bool();
  r.bool(); // blinkers
  r.skip(7); // lights
  r.bool(); // cruise
  r.skip(16); // wheels on ground
  r.skip(2); // hshifter selectors
  r.skip(5); // diff/lift/trailer
  const autoParked = r.bool();
  const autoLoaded = r.bool();
  if (r.off !== 1615) {
    t.rawOk = false;
    t.errors.push(`zone4 offset ${r.off}, expected 1615`);
  }
  r.next();

  // zone 5
  r.skip(3 * 4); // cabin position
  r.skip(3 * 4); // head position
  r.skip(3 * 4); // hook position
  r.skip(16 * 3 * 4); // wheel positions
  r.skip(3 * 4); // linear velocity
  r.skip(3 * 4); // angular velocity
  const accel = r.fvec();
  r.skip(3 * 4); // angular acceleration
  r.skip(3 * 4);
  r.skip(3 * 4);
  if (r.off !== 1940) {
    t.rawOk = false;
    t.errors.push(`zone5 offset ${r.off}, expected 1940`);
  }
  r.next();

  // zone 6
  r.skip(12 * 4);
  r.next();

  // zone 7: world placement (three doubles + three doubles orientation)
  const worldX = r.f64();
  const worldY = r.f64();
  const worldZ = r.f64();
  const heading = r.f64();
  r.skip(16);
  r.next();

  // zone 8: strings
  const brandId = r.str(64);
  const brand = r.str(64);
  const truckId = r.str(64);
  const truckName = r.str(64);
  r.str(64); // cargo id
  const cargoName = r.str(64);
  const destinationCityId = r.str(64);
  const destinationCity = r.str(64);
  const destinationCompanyId = r.str(64);
  const destinationCompany = r.str(64);
  const sourceCityId = r.str(64);
  const sourceCity = r.str(64);
  const sourceCompanyId = r.str(64);
  const sourceCompany = r.str(64);
  r.str(16); // shifter type
  r.str(64); // license plate
  r.str(64); // license country id
  r.str(64); // license country
  r.str(32); // job market
  const fineOffence = r.str(32);
  const ferrySource = r.str(64);
  const ferryTarget = r.str(64);
  r.str(64);
  r.str(64);
  const trainSource = r.str(64);
  const trainTarget = r.str(64);
  r.str(64);
  r.str(64);
  if (r.off !== 3980) {
    t.rawOk = false;
    t.errors.push(`zone8 offset ${r.off}, expected 3980`);
  }
  r.next();

  // zone 9: income
  const income = r.u64();
  r.next();

  // zone 10: amounts
  const cancelledPenalty = r.i64();
  const deliveryRevenue = r.i64();
  const fineAmount = r.i64();
  const tollAmount = r.i64();
  const ferryPay = r.i64();
  const trainPay = r.i64();
  r.next();

  // zone 11: special events
  const onJob = r.bool();
  const jobFinished = r.bool();
  const jobCancelled = r.bool();
  const jobDelivered = r.bool();
  const fined = r.bool();
  const tollgate = r.bool();
  const ferry = r.bool();
  const train = r.bool();
  const refuel = r.bool();
  const refuelPayed = r.bool();
  r.next();

  // zone 12/13: substances/trailers are not needed
  if (r.truncated) {
    t.rawOk = false;
    t.errors.push('shared memory truncated');
  }

  const fuelRatio =
    fuelCapacityL > 0.01 ? Math.max(0, Math.min(1, fuelL / fuelCapacityL)) : null;
  const adblueRatio =
    adblueCapacityL > 0.01 ? Math.max(0, Math.min(1, adblueAmount / adblueCapacityL)) : null;
  const wear = {
    engine: damageEngine,
    transmission: damageTransmission,
    cabin: damageCabin,
    chassis: damageChassis,
    wheels: damageWheels,
  };
  // 轮胎磨损单独看，不并入车损（游戏里也是分开显示的）
  const damageMax = Math.max(wear.engine, wear.transmission, wear.cabin, wear.chassis);
  const jobActive =
    Boolean(destinationCity) &&
    Boolean(onJob || cargoLoaded || plannedDistanceKm > 0);

  t.truck = {
    brand,
    truckName,
    truckId,
    speedMs,
    speedKmh: speedMs * 3.6,
    rpm,
    gear,
    displayedGear,
    fuelL,
    fuelCapacityL,
    fuelRatio,
    fuelRangeKm,
    adblueRatio,
    damageMax,
    wear,
    licensePlate: '',
    odometerKm,
    navDistanceM,
    navTimeS,
    speedLimitKmh: speedLimitMs * 3.6,
    parkingBrake,
    engineOn,
    electric: electricOn,
    warnings: {
      airPressure: warnAir,
      airPressureEmergency: warnAirEmergency,
      fuel: warnFuel,
      adblue: warnAdblue,
      oilPressure: warnOil,
      waterTemperature: warnWater,
      battery: warnBattery,
    },
    world: { x: worldX, y: worldY, z: worldZ, heading },
    accelMag: Math.hypot(accel.x, accel.y, accel.z),
  };
  t.job = {
    active: jobActive,
    cargoLoaded,
    cargo: cargoName,
    cargoMassKg,
    cargoDamage: jobCargoDamage,
    sourceCity,
    sourceCityId,
    sourceCompany,
    sourceCompanyId,
    destinationCity,
    destinationCityId,
    destinationCompany,
    destinationCompanyId,
    plannedDistanceKm,
    income,
    remainingDistanceKm: Math.max(0, navDistanceM) / 1000,
  };
  t.events = {
    special: {
      onJob, jobFinished, jobCancelled, jobDelivered, fined, tollgate, ferry, train,
      refuel, refuelPayed,
    },
    // 旧共享内存通道给的是累计值，没有「这一拍几笔」的概念，count 留 0，
    // 让 events.ts 继续走边沿/累计值判断，避免每拍重复播报。
    fine: {
      amount: Math.abs(fineAmount),
      offence: fineOffence,
      count: 0,
      offences: {},
    },
    toll: { amount: Math.abs(tollAmount), count: 0 },
    ferry: { source: ferrySource, target: ferryTarget, pay: Math.abs(ferryPay) },
    train: { source: trainSource, target: trainTarget, pay: Math.abs(trainPay) },
    delivery: {
      revenue: deliveryRevenue,
      distanceKm: deliveredDistanceKm,
      cargoDamage: deliveredCargoDamage,
      xp: earnedXp,
    },
    cancelled: { penalty: Math.abs(cancelledPenalty) },
    refuel: { amount: refuelAmount },
  };
  // Metadata fields that are useful in tool output.
  t.meta = {
    brand, brandId, truckName, truckId, scale, nextRestStop, deliveryTime, jobDeliveryTime,
    autoParked, autoLoaded, electricOn,
  };
  t.gameTimeMin = gameTimeMin;
  t.nextRestStopMin = nextRestStop > 0 ? nextRestStop : 0;
  t.localScale = scale > 0 ? scale : 1;
  t.connected = t.sdkActive && t.rawOk;
  return t;
}

/** A thin koffi wrapper around the game's named shared memory. */
export class ScsSharedMemory {
  private kernel32: ReturnType<typeof koffi.load> | null = null;
  private openFileMappingW:
    | ((access: number, inherit: number, name: string) => bigint | null)
    | null = null;
  private mapViewOfFile:
    | ((handle: bigint, access: number, hi: number, lo: number, size: number) => bigint | null)
    | null = null;
  private unmapViewOfFile: ((ptr: bigint) => number) | null = null;
  private closeHandle: ((handle: bigint) => number) | null = null;
  private handle: bigint | null = null;
  private view: bigint | null = null;
  name: string | null = null;
  lastError: string | null = null;

  constructor(private readonly names = ['Local\\SCSTelemetry', 'SCSTelemetry']) {}

  private init(): void {
    if (this.kernel32) return;
    this.kernel32 = koffi.load('kernel32.dll');
    const k = this.kernel32;
    this.openFileMappingW = k.func(
      'void *OpenFileMappingW(uint32_t access, int inherit, const char16_t *name)',
    );
    this.mapViewOfFile = k.func(
      'void *MapViewOfFile(void *handle, uint32_t access, uint32_t hi, uint32_t lo, size_t size)',
    );
    this.unmapViewOfFile = k.func('int UnmapViewOfFile(void *ptr)');
    this.closeHandle = k.func('int CloseHandle(void *handle)');
  }

  get open(): boolean {
    return this.view !== null;
  }

  connect(): boolean {
    if (this.open) return true;
    try {
      this.init();
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      return false;
    }
    for (const name of this.names) {
      const handle = this.openFileMappingW?.(FILE_MAP_READ, 0, name);
      if (!handle) continue;
      const view = this.mapViewOfFile?.(handle, FILE_MAP_READ, 0, 0, MAP_SIZE);
      if (!view) {
        this.closeHandle?.(handle);
        continue;
      }
      this.handle = handle;
      this.view = view;
      this.name = name;
      this.lastError = null;
      return true;
    }
    this.lastError = 'SCSTelemetry shared memory not found';
    return false;
  }

  read(): Buffer | null {
    if (!this.view) return null;
    try {
      const bytes = koffi.decode(this.view, koffi.array('uint8_t', MAP_SIZE)) as Uint8Array;
      return Buffer.from(bytes);
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.close();
      return null;
    }
  }

  close(): void {
    if (this.view && this.unmapViewOfFile) this.unmapViewOfFile(this.view);
    if (this.handle && this.closeHandle) this.closeHandle(this.handle);
    this.view = null;
    this.handle = null;
    this.name = null;
  }
}

// ---------------------------------------------------------------------------
// New telemetry source: scs_direct_telemetry.dll
// ---------------------------------------------------------------------------

type JsonObject = Record<string, any>;

export interface NewTelemetryRaw {
  srv?: JsonObject;
  cfg?: JsonObject;
  tel?: JsonObject;
  /** Gameplay events published by the merged DLL since the previous snapshot. */
  evt?: unknown;
}

export interface WorldPosition {
  x: number;
  y: number;
  z: number;
  heading: number;
}

/** Reads the 4 doubles at the old shared-memory world-placement zone. */
export function parseWorldPosition(data: Buffer): WorldPosition | null {
  if (data.length < 2232) return null;
  const x = data.readDoubleLE(2200);
  const y = data.readDoubleLE(2208);
  const z = data.readDoubleLE(2216);
  const heading = data.readDoubleLE(2224);
  if (![x, y, z, heading].every((value) => Number.isFinite(value))) return null;
  return { x, y, z, heading };
}

function n(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function b(value: unknown): boolean {
  return Boolean(value);
}

function s(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function gameplayNumber(raw: string | undefined): number {
  if (!raw) return 0;
  const token = raw.trim().split(' ')[0] ?? '';
  const parsed = Number(token);
  return Number.isFinite(parsed) ? parsed : 0;
}

function gameplayString(raw: string | undefined): string {
  return raw ?? '';
}

/**
 * Normalises the `evt` array published by the merged DLL into the same shape
 * the dump parser produces. Attribute values arrive as plain strings (no
 * "(type=N)" suffix), so gameplayNumber()/gameplayString() work unchanged.
 */
function jsonGameplayEvents(raw: unknown): DumpGameplay[] {
  if (!Array.isArray(raw)) return [];
  const events: DumpGameplay[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as JsonObject;
    const id = s(record.id);
    if (!id) continue;
    const attrs: Record<string, string> = {};
    const rawAttrs = record.attrs;
    if (rawAttrs && typeof rawAttrs === 'object') {
      for (const [key, value] of Object.entries(rawAttrs as JsonObject)) {
        attrs[key] = typeof value === 'string' ? value : String(value);
      }
    }
    events.push({ id, at: '', attrs });
  }
  return events;
}

function applyGameplay(events: GameEvents, gameplay: DumpGameplay[], coachActive: boolean): void {
  for (const event of gameplay) {
    switch (event.id) {
      case 'player.fined': {
        events.special.fined = true;
        const amount = Math.abs(gameplayNumber(event.attrs['fine.amount']));
        const offence = gameplayString(event.attrs['fine.offence']);
        events.fine.amount += amount;
        events.fine.count += 1;
        if (offence) events.fine.offence = offence;
        const slot = events.fine.offences[offence] ?? { amount: 0, count: 0 };
        slot.amount += amount;
        slot.count += 1;
        events.fine.offences[offence] = slot;
        break;
      }
      case 'player.tollgate.paid':
        events.special.tollgate = true;
        events.toll.amount += Math.abs(gameplayNumber(event.attrs['pay.amount']));
        events.toll.count += 1;
        break;
      case 'player.use.ferry':
        events.special.ferry = true;
        events.ferry = {
          source: gameplayString(event.attrs['source.name']),
          target: gameplayString(event.attrs['target.name']),
          pay: Math.abs(gameplayNumber(event.attrs['pay.amount'])),
        };
        break;
      case 'player.use.train':
        events.special.train = true;
        events.train = {
          source: gameplayString(event.attrs['source.name']),
          target: gameplayString(event.attrs['target.name']),
          pay: Math.abs(gameplayNumber(event.attrs['pay.amount'])),
        };
        break;
      case 'job.delivered':
        if (!coachActive) {
          events.special.jobDelivered = true;
          events.delivery = {
            revenue: gameplayNumber(event.attrs.revenue),
            distanceKm: gameplayNumber(event.attrs['distance.km']),
            cargoDamage: gameplayNumber(event.attrs['cargo.damage']),
            xp: gameplayNumber(event.attrs['earned.xp']),
          };
        }
        break;
      case 'job.cancelled':
        if (!coachActive) {
          events.special.jobCancelled = true;
          events.cancelled = { penalty: Math.abs(gameplayNumber(event.attrs['cancel.penalty'])) };
        }
        break;
      default:
        break;
    }
  }
}

function coachFrom(
  raw: NewTelemetryRaw,
  dumpBus: CoachState | null,
  gameplay: DumpGameplay[],
): CoachState {
  const cfg = raw.cfg ?? {};
  const tel = raw.tel ?? {};
  const cfgJob = cfg.job ?? {};
  const bus = cfg.bus ?? {};
  const coach = emptyCoach();
  coach.available = true;
  coach.updatedAt = Date.now();

  if (dumpBus) {
    Object.assign(coach, dumpBus);
  } else if (cfgJob.busJob) {
    const source = bus.sourceStop ?? cfg.source ?? {};
    const destination = bus.destinationStop ?? cfg.destination ?? {};
    const sourceName = s(source.city || source.company);
    const destinationName = s(destination.city || destination.company);
    // After a coach job is cancelled the plugin still reports busJob=true
    // with empty stops (the empty bus_job config clears the names but not the
    // bus flag). Without real stop names there is no job to show.
    if (sourceName || destinationName) {
      coach.active = true;
      coach.stagesCount = 1;
      coach.stageIndex = 0;
      coach.stages = [{
        source: { id: s(source.id), name: sourceName, type: 'city' },
        destination: { id: s(destination.id), name: destinationName, type: 'city' },
        departurePlanned: 0,
        departureActual: 0,
        arrivalPlanned: 0,
        entering: 0,
        leaving: 0,
      }];
      coach.market = s(cfgJob.market);
      coach.income = n(cfg.income);
      coach.plannedDistanceKm = n(cfg.planned_distance?.km);
    }
  }

  coach.satisfaction = n(tel.busSat ?? bus.satisfaction);
  if (coach.active && coach.stages.length) {
    coach.stagesCount = coach.stagesCount || coach.stages.length;
    coach.stageIndex = Math.max(0, Math.min(coach.stagesCount - 1, coach.stageIndex));
  }

  for (const event of gameplay) {
    if (event.id === 'bus_job.delivered') coach.end = 'delivered';
    if (event.id === 'bus_job.cancelled') {
      coach.end = 'cancelled';
      coach.endPenalty = Math.abs(gameplayNumber(event.attrs['cancel.penalty']));
    }
  }
  return coach;
}

/**
 * Maps the JSON published by scs_direct_telemetry.dll to the internal shape.
 * Position still comes from the old shared memory because the new plugin does
 * not publish truck.world.placement.
 */
export function parseJsonTelemetry(
  raw: NewTelemetryRaw,
  position: WorldPosition | null,
  dump: { available?: boolean; bus: CoachState | null; gameplay: DumpGameplay[] },
): Ets2Telemetry {
  const cfg = raw.cfg ?? {};
  const tel = raw.tel ?? {};
  const srv = raw.srv ?? {};
  const cfgTruck = cfg.truck ?? {};
  const cfgJob = cfg.job ?? {};
  const source = cfg.source ?? {};
  const destination = cfg.destination ?? {};
  const cargo = cfg.cargo ?? {};
  // Gameplay events come from the dump ledger whenever it is available: the
  // DLL publishes `evt` as a "since the last snapshot" delta and clears it on
  // the next frame, so a 200 ms poll misses almost every event. The dump is
  // append-only, and DumpReader only advances its cursor on read, so it is the
  // complete record. `evt` is kept as the fallback for machines without a
  // writable dump (e.g. the legacy DLL hard-wired to D:\html\Overlay).
  const gameplay = dump.available === false
    ? (Array.isArray(raw.evt) ? jsonGameplayEvents(raw.evt) : [])
    : dump.gameplay;
  const coach = coachFrom(raw, dump.bus, gameplay);
  const busActive = coach.active;

  const speedMs = n(tel.speedMs);
  const fuelCapacityL = n(tel.fuelCap);
  const fuelL = n(tel.fuel);
  const adblueCapacity = n(tel.adblueCap);
  const adblue = n(tel.adblue);
  const navDistanceM = n(tel.navDist);
  const wear = {
    engine: n(tel.wEngine),
    transmission: n(tel.wTrans),
    cabin: n(tel.wCabin),
    chassis: n(tel.wChassis),
    wheels: n(tel.wWheels),
  };
  // 车损只看车身四项；轮胎磨损单独保留，别把轮胎高龄当成整车撞坏
  const damageMax = Math.max(wear.engine, wear.transmission, wear.cabin, wear.chassis);
  const licensePlate = s(((cfg.license ?? {}) as JsonObject).plate);

  const events = emptyEvents();
  applyGameplay(events, gameplay, busActive);
  const jobActive = !b(cfgJob.busJob) &&
    Boolean(s(destination.city)) &&
    (b(cfg.hasJob) || b(cfgJob.cargoLoaded) || n(cfg.planned_distance?.km) > 0);
  events.special.onJob = jobActive;

  const worldRaw = (tel.world ?? {}) as JsonObject;
  const worldFromJson = b(worldRaw.valid);
  const world = worldFromJson
    ? {
        x: n(worldRaw.x),
        y: n(worldRaw.y),
        z: n(worldRaw.z),
        // SCS publishes heading as a 0..1 turn; internals use radians.
        heading: n(worldRaw.heading) * Math.PI * 2,
      }
    : position ?? { x: 0, y: 0, z: 0, heading: 0 };

  const truck: TruckState = {
    brand: s(cfgTruck.brand),
    truckName: s(cfgTruck.name),
    truckId: s(cfgTruck.id),
    speedMs,
    speedKmh: speedMs * 3.6,
    rpm: n(tel.rpm),
    gear: n(tel.gear),
    displayedGear: n(tel.displayedGear),
    fuelL,
    fuelCapacityL,
    fuelRatio: fuelCapacityL > 0.01 ? Math.max(0, Math.min(1, fuelL / fuelCapacityL)) : null,
    fuelRangeKm: n(tel.fuelRange),
    adblueRatio: adblueCapacity > 0.01 ? Math.max(0, Math.min(1, adblue / adblueCapacity)) : null,
    damageMax,
    wear,
    licensePlate,
    odometerKm: n(tel.odometer),
    navDistanceM,
    navTimeS: n(tel.navTime),
    speedLimitKmh: n(tel.speedLimitMs) * 3.6,
    parkingBrake: b(tel.parkBrake),
    engineOn: b(tel.engine),
    electric: b(tel.electric),
    warnings: {
      airPressure: b(tel.airWarn),
      airPressureEmergency: false,
      fuel: b(tel.fuelWarn),
      adblue: false,
      oilPressure: b(tel.oilWarn),
      waterTemperature: b(tel.waterWarn),
      battery: b(tel.batteryWarn),
    },
    world,
    accelMag: 0,
  };

  const job: JobState = busActive ? emptyJob() : {
    active: jobActive,
    cargoLoaded: b(cfgJob.cargoLoaded),
    cargo: s(cargo.name),
    cargoMassKg: n(cargo.mass),
    cargoDamage: n(tel.jobDmg) || n(tel.cargoDmg),
    sourceCity: s(source.city),
    sourceCityId: s(source.cityId || source.id),
    sourceCompany: s(source.company),
    sourceCompanyId: s(source.companyId),
    destinationCity: s(destination.city),
    destinationCityId: s(destination.cityId || destination.id),
    destinationCompany: s(destination.company),
    destinationCompanyId: s(destination.companyId),
    plannedDistanceKm: n(cfg.planned_distance?.km),
    income: n(cfg.income),
    remainingDistanceKm: Math.max(0, navDistanceM) / 1000,
  };

  const gameId = s(srv.game) === 'ats' || s(cfg.game) === 'ats' ? 2 : 1;
  const t: Ets2Telemetry = {
    mappingOpen: true,
    connected: b(srv.connected),
    sdkActive: b(srv.connected),
    paused: b(srv.paused) || b(tel.paused),
    dllVersion: 0,
    game: gameId,
    gameVersion: '',
    telemetryVersion: '',
    gameTimeMin: n(tel.gameTime),
    nextRestStopMin: Math.max(0, n(tel.restStop)),
    localScale: n(tel.scale) > 0 ? n(tel.scale) : 1,
    truck,
    job,
    coach,
    events,
    rawOk: true,
    errors: [],
    readAt: Date.now(),
    meta: {
      brand: truck.brand,
      brandId: s(cfgTruck.brandId),
      truckName: truck.truckName,
      truckId: truck.truckId,
      scale: n(tel.scale),
      source: 'json',
      positionAvailable: worldFromJson || position !== null,
    },
  };
  return t;
}

/** Reads Local\FooZzeeSCSTelemetry (27-byte header + JSON, seqlock). */
export class JsonTelemetryMemory {
  private kernel32: ReturnType<typeof koffi.load> | null = null;
  private openFileMappingW:
    | ((access: number, inherit: number, name: string) => bigint | null)
    | null = null;
  private mapViewOfFile:
    | ((handle: bigint, access: number, hi: number, lo: number, size: number) => bigint | null)
    | null = null;
  private unmapViewOfFile: ((ptr: bigint) => number) | null = null;
  private closeHandle: ((handle: bigint) => number) | null = null;
  private handle: bigint | null = null;
  private view: bigint | null = null;
  name: string | null = null;
  lastError: string | null = null;

  constructor(private readonly names = ['Local\\FooZzeeSCSTelemetry', 'FooZzeeSCSTelemetry']) {}

  private init(): void {
    if (this.kernel32) return;
    this.kernel32 = koffi.load('kernel32.dll');
    const k = this.kernel32;
    this.openFileMappingW = k.func(
      'void *OpenFileMappingW(uint32_t access, int inherit, const char16_t *name)',
    );
    this.mapViewOfFile = k.func(
      'void *MapViewOfFile(void *handle, uint32_t access, uint32_t hi, uint32_t lo, size_t size)',
    );
    this.unmapViewOfFile = k.func('int UnmapViewOfFile(void *ptr)');
    this.closeHandle = k.func('int CloseHandle(void *handle)');
  }

  get open(): boolean {
    return this.view !== null;
  }

  connect(): boolean {
    if (this.open) return true;
    try {
      this.init();
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      return false;
    }
    for (const name of this.names) {
      const handle = this.openFileMappingW?.(FILE_MAP_READ, 0, name);
      if (!handle) continue;
      const view = this.mapViewOfFile?.(handle, FILE_MAP_READ, 0, 0, 65536);
      if (!view) {
        this.closeHandle?.(handle);
        continue;
      }
      this.handle = handle;
      this.view = view;
      this.name = name;
      this.lastError = null;
      return true;
    }
    this.lastError = 'FooZzeeSCSTelemetry shared memory not found';
    return false;
  }

  read(): string | null {
    if (!this.view) return null;
    try {
      const bytes = koffi.decode(this.view, koffi.array('uint8_t', 65536)) as Uint8Array;
      const buffer = Buffer.from(bytes);
      const magic = buffer.readUInt32LE(0);
      if (magic !== 0x53435331) return null;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const seq1 = buffer.readUInt32LE(8);
        if (seq1 % 2 !== 0) continue;
        const length = buffer.readUInt32LE(23);
        if (length === 0 || length > 65000 || 27 + length > buffer.length) return null;
        const payload = buffer.subarray(27, 27 + length).toString('utf8');
        const seq2 = buffer.readUInt32LE(8);
        if (seq1 === seq2) return payload;
      }
      return null;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.close();
      return null;
    }
  }

  close(): void {
    if (this.view && this.unmapViewOfFile) this.unmapViewOfFile(this.view);
    if (this.handle && this.closeHandle) this.closeHandle(this.handle);
    this.view = null;
    this.handle = null;
    this.name = null;
  }
}
