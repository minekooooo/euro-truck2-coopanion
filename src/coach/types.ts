/** Coach (bus_job) telemetry model. Kept separate from the truck JobState. */

export type CoachMarket = 'company_job' | 'quick_job' | 'tourist_job' | string;

export interface CoachStop {
  /** City / landmark token, e.g. "zaragoza". */
  id: string;
  /** Localized display name from destination_stop.name. */
  name: string;
  /** "city" | "landmark" | "viewpoint" | ... */
  type: string;
}

export interface CoachStage {
  source: CoachStop;
  destination: CoachStop;
  /** Absolute in-game minutes. */
  departurePlanned: number;
  departureActual: number;
  arrivalPlanned: number;
  /** Planned passengers boarding at the source stop. */
  entering: number;
  /** Planned passengers leaving at the destination stop. */
  leaving: number;
}

export interface CoachState {
  /** The new telemetry source is readable (even when no bus job is active). */
  available: boolean;
  active: boolean;
  market: CoachMarket;
  stages: CoachStage[];
  /** 0-based index of the current stage. */
  stageIndex: number;
  stagesCount: number;
  /** 0..1 passenger satisfaction. */
  satisfaction: number;
  income: number;
  plannedDistanceKm: number;
  /** Gameplay event seen for this job, if any. */
  end: 'delivered' | 'cancelled' | null;
  /** cancel.penalty from the bus_job.cancelled gameplay event. */
  endPenalty: number;
  updatedAt: number;
}

export function emptyCoach(): CoachState {
  return {
    available: false,
    active: false,
    market: '',
    stages: [],
    stageIndex: 0,
    stagesCount: 0,
    satisfaction: 0,
    income: 0,
    plannedDistanceKm: 0,
    end: null,
    endPenalty: 0,
    updatedAt: 0,
  };
}

export function coachRouteKey(coach: CoachState): string {
  if (!coach.stages.length) return '';
  const first = coach.stages[0]!;
  const last = coach.stages[coach.stages.length - 1]!;
  return `${first.source.id}|${last.destination.id}|${coach.stages.length}`;
}
