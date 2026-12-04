/** Turns consecutive telemetry snapshots into discrete, factual ETS2 events. */
import type { Ets2Telemetry, GameEvents, JobState, SpecialEvents } from './telemetry.ts';

export type GameEventKind =
  | 'job_started'
  | 'job_delivered'
  | 'job_cancelled'
  | 'speeding'
  | 'low_fuel'
  | 'accident'
  | 'cargo_damage'
  | 'fine'
  | 'tollgate'
  | 'ferry'
  | 'train'
  | 'refuel';

export interface GameEvent {
  kind: GameEventKind;
  text: string;
  priority: number;
}

export interface EventConfig {
  eventsEnabled: boolean;
  speedingToleranceKmh: number;
  speedingCooldownS: number;
  lowFuelThreshold: number;
  accidentDamageDelta: number;
  cityArrivalDistanceM: number;
}

/** 货损单次跳变超过这个比例才单独播报（0.02 = 2%）。 */
const CARGO_DAMAGE_DELTA = 0.02;

/** 遥测读不到油量比例时的低油兜底：剩余油量低于该升数提醒一次。 */
const LOW_FUEL_LITRES = 50;

type WearKey = 'engine' | 'transmission' | 'cabin' | 'chassis';

const WEAR_KEYS: WearKey[] = ['engine', 'transmission', 'cabin', 'chassis'];

const WEAR_CN: Record<WearKey, string> = {
  engine: '发动机',
  transmission: '变速箱',
  cabin: '驾驶室',
  chassis: '底盘',
};

const OFFENCE_CN: Record<string, string> = {
  crash: '碰撞',
  speeding: '超速',
  speeding_camera: '超速摄像头',
  red_light: '闯红灯',
  redlight: '闯红灯',
  red_signal: '闯红灯',
  wrong_way: '逆行',
  no_lights: '没开灯',
  illegal_overtake: '违规超车',
  fatigue: '疲劳驾驶',
  avoid_sleeping: '疲劳驾驶',
  avoid_weighing: '逃避称重',
  illegal_trailer: '违规挂车',
  avoid_inspection: '逃避检查',
  illegal_border_crossing: '非法越境',
  hard_shoulder_violation: '占用应急车道',
  damaged_vehicle_usage: '带病行驶',
  generic: '违规',
};

function offenceCn(raw: string): string {
  const key = raw.toLowerCase().replace(/[ -]/g, '_');
  return OFFENCE_CN[key] ?? (raw || '违规');
}

/** 「碰撞」或「碰撞 ×2、疲劳驾驶 ×1」 */
function offenceSummary(fine: GameEvents['fine']): string {
  const entries = Object.entries(fine.offences ?? {});
  if (!entries.length) return offenceCn(fine.offence);
  if (entries.length === 1) return offenceCn(entries[0][0]);
  return entries
    .sort((a, b) => b[1].count - a[1].count)
    .map(([name, info]) => `${offenceCn(name)} ×${info.count}`)
    .join('、');
}

function jobKey(job: JobState): string {
  return `${job.sourceCity}|${job.destinationCity}|${job.cargo}|${job.income}`;
}

function jobCore(job: JobState): string {
  return `${job.sourceCity}|${job.destinationCity}|${job.cargo}`;
}

export class EventEngine {
  private prev: Ets2Telemetry | null = null;
  private currentJob: JobState | null = null;
  private lastFire = new Map<string, number>();
  private lastFine = 0;
  private lastToll = 0;
  private lowFuelLatched = false;
  private speedingLatched = false;
  private started = false;
  private lastDamage = 0;
  private lastCargoDamage = 0;
  private lastWear: Record<WearKey, number> = { engine: 0, transmission: 0, cabin: 0, chassis: 0 };
  private lastTruckKey = '';
  private lastOdometer = 0;
  private suppressRefuelOnce = false;

  constructor(
    private readonly config: EventConfig,
    private readonly game: 'ets2' | 'ats' = 'ets2',
  ) {}

  private money(value: number): string {
    const symbol = this.game === 'ats' ? '$' : '€';
    return `${symbol}${Math.round(value).toLocaleString('en-US')}`;
  }

  private truckKey(t: Ets2Telemetry): string {
    // truck.id 只是车型（vehicle.scania.s_2016），同型号换车时不会变；
    // 车牌是每台车唯一的，用它兜住「同型号换车」。
    return `${t.truck.brand}|${t.truck.truckName}|${t.truck.truckId}|${t.truck.licensePlate}`.trim();
  }

  private cooled(key: string, seconds: number, now: number): boolean {
    return now - (this.lastFire.get(key) ?? 0) >= seconds * 1000;
  }

  private mark(key: string, now: number): void {
    this.lastFire.set(key, now);
  }

  private pulse(prev: SpecialEvents | undefined, current: SpecialEvents, key: keyof SpecialEvents): boolean {
    return Boolean(current[key]) && !Boolean(prev?.[key]);
  }

  update(t: Ets2Telemetry): GameEvent[] {
    const now = Date.now();
    const out: GameEvent[] = [];
    if (!this.started) {
      this.started = true;
      this.prev = t;
      this.syncJob(t);
      this.lastFine = t.events.fine.amount;
      this.lastToll = t.events.toll.amount;
      this.lastDamage = t.truck.damageMax;
      this.lastCargoDamage = t.job.active ? t.job.cargoDamage : 0;
      this.lastWear = { engine: t.truck.wear.engine, transmission: t.truck.wear.transmission, cabin: t.truck.wear.cabin, chassis: t.truck.wear.chassis };
      this.lastTruckKey = this.truckKey(t);
      this.lastOdometer = t.truck.odometerKm;
      return out;
    }
    if (!this.config.eventsEnabled || !t.connected || t.paused) {
      this.prev = t;
      this.suppressRefuelOnce = true;
      return out;
    }
    const currentTruckKey = this.truckKey(t);
    // 里程倒退只可能是换了车（同型号、车牌也空的情况靠这条兜底）。
    const odometerWentBack = this.lastOdometer > 0 && t.truck.odometerKm + 1 < this.lastOdometer;
    const truckChanged =
      (Boolean(this.lastTruckKey) && currentTruckKey !== this.lastTruckKey) || odometerWentBack;
    if (truckChanged) {
      // 换车这一拍，油量、车损、里程都会整段跳变。只把它当作新基线，
      // 不播报「加油」也不播报「事故」——那只是另一台车的当前状态。
      this.suppressRefuelOnce = true;
      this.lastDamage = t.truck.damageMax;
      this.lastCargoDamage = t.job.active ? t.job.cargoDamage : 0;
      this.lastWear = { engine: t.truck.wear.engine, transmission: t.truck.wear.transmission, cabin: t.truck.wear.cabin, chassis: t.truck.wear.chassis };
    }
    this.lastTruckKey = currentTruckKey;
    this.lastOdometer = t.truck.odometerKm;
    const prev = this.prev!;
    const p = prev.events.special;
    const cur = t.events.special;

    // ---- job state -------------------------------------------------------
    if (t.job.destinationCity && (t.job.active || cur.onJob)) {
      if (!this.currentJob || jobKey(t.job) !== jobKey(this.currentJob)) {
        this.currentJob = { ...t.job };
      }
    }

    // ---- job started -----------------------------------------------------
    if (this.config.eventsEnabled) {
      const onJobPulse = this.pulse(p, cur, 'onJob');
      const coreChanged = jobCore(t.job) !== jobCore(prev.job);
      const becameActive = t.job.active && !prev.job.active;
      const destAppeared = Boolean(t.job.destinationCity) && !prev.job.destinationCity;
      if (
        t.job.destinationCity &&
        (onJobPulse || becameActive || destAppeared || coreChanged) &&
        this.cooled('job_started', 8, now)
      ) {
        this.mark('job_started', now);
        const km = Math.round(t.job.plannedDistanceKm);
        out.push({
          kind: 'job_started',
          priority: 55,
          text: `ETS2 接单：${t.job.cargo || '货物'}，${t.job.sourceCity || '?'} → ${t.job.destinationCity}，${km} 公里，${this.money(t.job.income)}。`,
        });
      }
    }

    // ---- delivery / cancellation ----------------------------------------
    const deliveredPulse = this.pulse(p, cur, 'jobDelivered');
    const finishedPulse = this.pulse(p, cur, 'jobFinished') && !deliveredPulse;
    const revenueIncreased =
      t.events.delivery.revenue > prev.events.delivery.revenue + 0.5 &&
      t.events.delivery.revenue > 0;
    if (deliveredPulse || finishedPulse || revenueIncreased) {
      const job = this.currentJob ?? t.job;
      const revenue = t.events.delivery.revenue || job.income;
      const distance = t.events.delivery.distanceKm || job.plannedDistanceKm;
      const damage = t.events.delivery.cargoDamage || job.cargoDamage;
      out.push({
        kind: 'job_delivered',
        priority: 72,
        text: `ETS2 送达：${job.destinationCity || '目的地'}，${Math.round(distance)} 公里，运费 ${this.money(revenue)}，货损 ${(damage * 100).toFixed(1)}%。`,
      });
      this.currentJob = null;
      this.lastDamage = t.truck.damageMax;
      this.lastCargoDamage = t.job.active ? t.job.cargoDamage : 0;
      this.lastWear = { engine: t.truck.wear.engine, transmission: t.truck.wear.transmission, cabin: t.truck.wear.cabin, chassis: t.truck.wear.chassis };
    }
    if (this.pulse(p, cur, 'jobCancelled')) {
      out.push({
        kind: 'job_cancelled',
        priority: 60,
        text: `ETS2 任务取消，违约金 ${this.money(t.events.cancelled.penalty)}。`,
      });
      this.currentJob = null;
    }

    // ---- fines / tolls / ferry / train / refuel --------------------------
    // count>0 就是「这一拍真有新事件」，比布尔边沿可靠：连续两拍都有收费时，
    // 上一拍 special 已经是 true，边沿检测会漏掉第二笔。旧通道（共享内存）不填
    // count，仍然回退到原来的边沿/累计值判断。
    const fine = t.events.fine.amount;
    const fineCount = t.events.fine.count;
    if ((fineCount > 0 || this.pulse(p, cur, 'fined') || fine > this.lastFine + 0.5) && fine >= 0) {
      this.lastFine = Math.max(this.lastFine, fine);
      const times = fineCount > 1 ? `（${fineCount} 笔）` : '';
      out.push({
        kind: 'fine',
        priority: 85,
        text: `ETS2 罚款：${this.money(fine)}${times}，原因：${offenceSummary(t.events.fine)}。`,
      });
    }
    const toll = t.events.toll.amount;
    const tollCount = t.events.toll.count;
    if ((tollCount > 0 || this.pulse(p, cur, 'tollgate') || toll > this.lastToll + 0.5) && toll >= 0) {
      this.lastToll = Math.max(this.lastToll, toll);
      const times = tollCount > 1 ? `（${tollCount} 笔）` : '';
      out.push({
        kind: 'tollgate',
        priority: 45,
        text: `ETS2 收费站：${this.money(toll)}${times}。`,
      });
    }
    if (this.pulse(p, cur, 'ferry')) {
      out.push({
        kind: 'ferry',
        priority: 45,
        text: `ETS2 渡轮：${t.events.ferry.source || '?'} → ${t.events.ferry.target || '?'}，${this.money(t.events.ferry.pay)}。`,
      });
    }
    if (this.pulse(p, cur, 'train')) {
      out.push({
        kind: 'train',
        priority: 45,
        text: `ETS2 火车：${t.events.train.source || '?'} → ${t.events.train.target || '?'}，${this.money(t.events.train.pay)}。`,
      });
    }
    const refuelAmount = Math.max(0, t.events.refuel.amount);
    const refuelLitres = Math.round(refuelAmount);
    if (
      !this.suppressRefuelOnce &&
      refuelLitres >= 1 &&
      this.pulse(p, cur, 'refuel')
    ) {
      out.push({
        kind: 'refuel',
        priority: 30,
        // Electric trucks charge instead of refuelling; avoids telling the
        // model the player just filled a tank that does not exist.
        text: t.truck.electric
          ? `ETS2 充电：${refuelLitres} 升。`
          : `ETS2 加油：${refuelLitres} 升。`,
      });
    }
    this.suppressRefuelOnce = false;

    // ---- speeding --------------------------------------------------------
    const limit = t.truck.speedLimitKmh;
    if (limit > 1 && t.truck.speedKmh >= 25) {
      const over = t.truck.speedKmh - limit;
      if (over > this.config.speedingToleranceKmh) {
        if (!this.speedingLatched && this.cooled('speeding', this.config.speedingCooldownS, now)) {
          this.speedingLatched = true;
          this.mark('speeding', now);
          out.push({
            kind: 'speeding',
            priority: 65,
            text: `ETS2 超速：限速 ${Math.round(limit)}，当前 ${Math.round(t.truck.speedKmh)}。`,
          });
        }
      } else if (over <= Math.max(0, this.config.speedingToleranceKmh - 3)) {
        this.speedingLatched = false;
      }
    } else {
      this.speedingLatched = false;
    }

    // ---- low fuel --------------------------------------------------------
    // 唯一的低油提醒：阈值 lowFuelThreshold；读不到油量比例（油箱容量为 0）时，
    // 退化成「剩余油量低于 50 升」。
    const fuel = t.truck.fuelRatio;
    const litres = t.truck.fuelL;
    const fuelLamp = Boolean(t.truck.warnings.fuel);
    const lowByRatio = fuel != null && fuel < this.config.lowFuelThreshold;
    const lowByLitres = fuel == null && litres > 0 && litres < LOW_FUEL_LITRES;
    if (fuel != null && fuel > 0.25 && !fuelLamp) {
      this.lowFuelLatched = false;
    } else if (fuel == null && litres >= LOW_FUEL_LITRES * 1.5) {
      this.lowFuelLatched = false;
    }
    if ((lowByRatio || lowByLitres || fuelLamp) && !this.lowFuelLatched && this.cooled('low_fuel', 180, now)) {
      this.lowFuelLatched = true;
      this.mark('low_fuel', now);
      const level = fuel == null ? '' : `（${Math.round(fuel * 100)}%）`;
      out.push({
        kind: 'low_fuel',
        priority: 75,
        text: `ETS2 低油：剩余 ${Math.round(litres)} 升${level}，续航约 ${Math.round(t.truck.fuelRangeKm)} 公里。`,
      });
    }

    // ---- accident / cargo damage -----------------------------------------
    // 车身和货损分开记基线：以前用 max(车损, 货损) 当「车损」，货损高的时候
    // 会把「货损 12%」说成「车损 12%」，还会把单纯颠坏货物报成事故。
    const body = t.truck.damageMax;
    const cargo = t.job.active ? t.job.cargoDamage : 0;
    const prevBody = this.lastDamage;
    const prevCargo = this.lastCargoDamage;
    const bodyJumped = body - prevBody > this.config.accidentDamageDelta;
    const cargoJumped = cargo - prevCargo > CARGO_DAMAGE_DELTA;
    let accidentReported = false;
    if (bodyJumped && this.cooled('accident', 45, now)) {
      accidentReported = true;
      this.mark('accident', now);
      // 哪一项跳得最多，就是这次伤到的地方
      const wear = t.truck.wear;
      let worst: WearKey = 'engine';
      let worstDelta = -Infinity;
      for (const key of WEAR_KEYS) {
        const delta = wear[key] - this.lastWear[key];
        if (delta > worstDelta) {
          worstDelta = delta;
          worst = key;
        }
      }
      const part = worstDelta > 0.0005
        ? `，主要是${WEAR_CN[worst]}（${(wear[worst] * 100).toFixed(1)}%）`
        : '';
      const cargoNote = cargo >= 0.001 ? `，货损 ${(cargo * 100).toFixed(1)}%` : '';
      out.push({
        kind: 'accident',
        priority: 100,
        text: `ETS2 事故：车损跳到 ${(body * 100).toFixed(1)}%（此前 ${(Math.max(0, prevBody) * 100).toFixed(1)}%）${part}${cargoNote}。`,
      });
    }
    if (cargoJumped && !accidentReported && this.cooled('cargo-damage', 45, now)) {
      this.mark('cargo-damage', now);
      out.push({
        kind: 'cargo_damage',
        priority: 90,
        text: `ETS2 货损：货物损坏升到 ${(cargo * 100).toFixed(1)}%（此前 ${(Math.max(0, prevCargo) * 100).toFixed(1)}%）。`,
      });
    }
    // 修复/换车/交接后数值会回落，基线始终跟着当前值走。
    this.lastDamage = body;
    this.lastCargoDamage = cargo;
    this.lastWear = {
      engine: t.truck.wear.engine,
      transmission: t.truck.wear.transmission,
      cabin: t.truck.wear.cabin,
      chassis: t.truck.wear.chassis,
    };

    // ---- arrival ---------------------------------------------------------
    // Arrival is emitted by World.maybeNavigation, which cross-checks the
    // destination coordinates. Do not add a second navDistanceM-only arrival
    // event here.

    this.prev = t;
    this.syncJob(t);
    return out;
  }

  private syncJob(t: Ets2Telemetry): void {
    if (t.job.destinationCity) {
      this.currentJob = { ...t.job };
    }
  }
}
