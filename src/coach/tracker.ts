/** Turns CoachState transitions into discrete announcements. */
import type { Ets2Telemetry } from '../telemetry.ts';
import { coachRouteKey, type CoachStage, type CoachState } from './types.ts';

export type CoachEventKind =
  | 'coach_job_started'
  | 'coach_route_brief'
  | 'coach_stage_departed'
  | 'coach_stage_arrived'
  | 'coach_satisfaction_zero'
  | 'coach_job_finished'
  | 'coach_job_cancelled';

export interface CoachEvent {
  kind: CoachEventKind;
  text: string;
  priority: number;
}

export interface CoachAnnounceConfig {
  coachAnnounceEnabled: boolean;
  coachStageAnnounceEnabled: boolean;
  coachRouteBriefEnabled: boolean;
  coachSatisfactionAlertEnabled: boolean;
}

function hhmm(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '--:--';
  const total = Math.floor(minutes);
  return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function money(value: number): string {
  return `€${Math.round(value).toLocaleString('en-US')}`;
}

function routeNames(stages: CoachStage[]): string {
  if (!stages.length) return '?';
  const names = [stages[0]!.source.name || '?'];
  for (const stage of stages) names.push(stage.destination.name || '?');
  return names.join(' → ');
}

function marketLabel(market: string): string {
  switch (market) {
    case 'company_job':
      return '合同任务';
    case 'quick_job':
      return '快速任务';
    case 'tourist_job':
      return '观光任务';
    default:
      return market || '客运任务';
  }
}

export class CoachTracker {
  private key = '';
  private wasActive = false;
  private stageIndex = -1;
  private lastStagesCount = 0;
  /** Snapshot of the last active coach state; the config is already empty on
   *  the cancelled/delivered tick, so end announcements need this copy. */
  private lastCoach: CoachState | null = null;
  /** The cleared bus_job config and the cancelled/delivered gameplay event
   *  (which carries the penalty) are separate dump writes, so the event can
   *  arrive one or two polls later. While waiting we hold the announcement. */
  private endPendingSince = 0;
  private static readonly END_EVENT_WAIT_MS = 2500;

  constructor(private readonly endWaitMs: number = CoachTracker.END_EVENT_WAIT_MS) {}
  private readonly arrivalAnnounced = new Set<number>();
  private zeroAnnounced = false;
  private sawSatisfaction = false;

  update(t: Ets2Telemetry, cfg: CoachAnnounceConfig, stageRemainingKm?: number | null): CoachEvent[] {
    const coach = t.coach;
    const out: CoachEvent[] = [];
    if (!cfg.coachAnnounceEnabled) return out;

    if (!coach.available) {
      this.reset();
      return out;
    }

    if (!coach.active) {
      if (this.wasActive) {
        if (!coach.end && this.endWaitMs > 0) {
          // Wait briefly for the cancelled/delivered gameplay event so the
          // cancellation penalty is not lost to a split dump read. If no
          // event shows up, fall through and infer from the last position.
          if (!this.endPendingSince) {
            this.endPendingSince = Date.now();
            return out;
          }
          if (Date.now() - this.endPendingSince < this.endWaitMs) return out;
        }
        const endedCoach = this.lastCoach ?? coach;
        const cancelled = coach.end === 'cancelled';
        // The cleared config reports stageIndex/stagesCount as 0, so decide
        // finished vs cancelled from the last known stage position.
        const ended = !cancelled && (
          coach.end === 'delivered' ||
          (this.lastStagesCount > 0 && this.stageIndex >= this.lastStagesCount - 1)
        );
        if (cfg.coachStageAnnounceEnabled) {
          if (ended) {
            out.push(this.finishedEvent(endedCoach));
          } else {
            const penalty = coach.endPenalty > 0 ? `，违约金 ${money(coach.endPenalty)}` : '';
            out.push({ kind: 'coach_job_cancelled', text: `${this.short(t)} 客运任务取消${penalty}。`, priority: 60 });
          }
        }
      }
      this.reset();
      return out;
    }

    const key = coachRouteKey(coach);
    if (!this.wasActive || key !== this.key) {
      this.key = key;
      this.stageIndex = coach.stageIndex;
      this.arrivalAnnounced.clear();
      this.zeroAnnounced = false;
      this.sawSatisfaction = false;
      this.endPendingSince = 0;
      if (cfg.coachStageAnnounceEnabled) out.push(this.startedEvent(coach));
      if (cfg.coachRouteBriefEnabled) out.push(this.briefEvent(coach));
    }

    const index = Math.max(0, Math.min(coach.stagesCount - 1, coach.stageIndex));
    if (this.stageIndex >= 0 && index !== this.stageIndex) {
      if (cfg.coachStageAnnounceEnabled) {
        if (!this.arrivalAnnounced.has(this.stageIndex)) {
          out.push(this.arrivedEvent(coach, this.stageIndex));
        }
        out.push(this.departedEvent(coach, index));
      }
      this.stageIndex = index;
    }

    const stage = coach.stages[index];
    const remainingKm = stageRemainingKm ?? (t.truck.navDistanceM > 0 ? t.truck.navDistanceM / 1000 : null);
    if (
      cfg.coachStageAnnounceEnabled &&
      stage &&
      remainingKm != null &&
      remainingKm <= 1 &&
      !this.arrivalAnnounced.has(index)
    ) {
      this.arrivalAnnounced.add(index);
      out.push(this.arrivedEvent(coach, index));
    }

    if (coach.satisfaction > 0.0001) this.sawSatisfaction = true;
    if (
      cfg.coachSatisfactionAlertEnabled &&
      this.sawSatisfaction &&
      !this.zeroAnnounced &&
      coach.satisfaction <= 0.0001
    ) {
      this.zeroAnnounced = true;
      out.push({
        kind: 'coach_satisfaction_zero',
        text: `${this.short(t)} 客运：乘客满意度降到 0%。`,
        priority: 65,
      });
    }

    this.wasActive = true;
    this.lastStagesCount = coach.stagesCount;
    this.lastCoach = {
      ...coach,
      stages: coach.stages.map((item) => ({
        ...item,
        source: { ...item.source },
        destination: { ...item.destination },
      })),
    };
    return out;
  }

  private reset(): void {
    this.key = '';
    this.wasActive = false;
    this.stageIndex = -1;
    this.lastStagesCount = 0;
    this.lastCoach = null;
    this.endPendingSince = 0;
    this.arrivalAnnounced.clear();
    this.zeroAnnounced = false;
    this.sawSatisfaction = false;
  }

  private short(t: Ets2Telemetry): string {
    return t.game === 2 ? 'ATS' : 'ETS2';
  }

  private startedEvent(coach: CoachState): CoachEvent {
    const first = coach.stages[0];
    const last = coach.stages[coach.stages.length - 1];
    return {
      kind: 'coach_job_started',
      priority: 55,
      text: `${this.gameLabel(coach)} ${marketLabel(coach.market)}接单：${first?.source.name || '?'} → ${last?.destination.name || '?'}，共 ${coach.stagesCount} 段，${Math.round(coach.plannedDistanceKm)} 公里，${money(coach.income)}，首班 ${hhmm(first?.departurePlanned ?? 0)} 发车。`,
    };
  }

  private briefEvent(coach: CoachState): CoachEvent {
    return {
      kind: 'coach_route_brief',
      priority: 40,
      text: `${this.gameLabel(coach)} 客运线路：${routeNames(coach.stages)}。`,
    };
  }

  private departedEvent(coach: CoachState, index: number): CoachEvent {
    const stage = coach.stages[index];
    if (!stage) return { kind: 'coach_stage_departed', text: '', priority: 50 };
    return {
      kind: 'coach_stage_departed',
      priority: 50,
      text: `${this.gameLabel(coach)} 第 ${index + 1}/${coach.stagesCount} 段发车：${stage.source.name || '?'} → ${stage.destination.name || '?'}，计划 ${hhmm(stage.departurePlanned)}，上车 ${stage.entering} 人、下车 ${stage.leaving} 人，预计 ${hhmm(stage.arrivalPlanned)} 到达。`,
    };
  }

  private arrivedEvent(coach: CoachState, index: number): CoachEvent {
    const stage = coach.stages[index];
    if (!stage) return { kind: 'coach_stage_arrived', text: '', priority: 60 };
    return {
      kind: 'coach_stage_arrived',
      priority: 60,
      text: `${this.gameLabel(coach)} 到达第 ${index + 1} 站 ${stage.destination.name || '?'}，计划 ${hhmm(stage.arrivalPlanned)}，下车 ${stage.leaving} 人。`,
    };
  }

  private finishedEvent(coach: CoachState): CoachEvent {
    const last = coach.stages[coach.stages.length - 1];
    return {
      kind: 'coach_job_finished',
      priority: 72,
      text: `${this.gameLabel(coach)} 客运任务结束：${last?.destination.name || '?'}，${coach.stagesCount} 段，计划 ${Math.round(coach.plannedDistanceKm)} 公里，收入 ${money(coach.income)}，满意度 ${Math.round(coach.satisfaction * 100)}%。`,
    };
  }

  private gameLabel(_coach: CoachState): string {
    return 'ETS2';
  }
}
