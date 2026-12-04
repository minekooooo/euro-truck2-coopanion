import { geoToGame, type GamePoint } from './coords.ts';

export interface RouteReply {
  distanceKm: number;
  path: GamePoint[];
}

interface RawRouteReply {
  ok?: boolean;
  distanceKm?: number;
  path?: Array<[number, number]>;
  error?: string;
}

export async function requestRoute(
  baseUrl: string,
  game: 'ets2' | 'ats',
  start: GamePoint,
  dest: GamePoint,
  timeoutMs = 30_000,
): Promise<RouteReply> {
  const url = `${baseUrl.replace(/\/+$/, '')}/route`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        game,
        start: { x: start.x, y: start.z },
        dest: { x: dest.x, y: dest.z },
      }),
      signal: controller.signal,
    });
    const raw = (await response.json()) as RawRouteReply;
    if (!response.ok || !raw.ok || !Array.isArray(raw.path)) {
      throw new Error(raw.error || `route service HTTP ${response.status}`);
    }
    const path = raw.path
      .filter((p): p is [number, number] => Array.isArray(p) && p.length >= 2)
      .map(([lng, lat]) => geoToGame(game, Number(lng), Number(lat)))
      .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.z));
    if (path.length < 2) throw new Error('route service returned an empty path');
    return { distanceKm: Number(raw.distanceKm) || 0, path };
  } finally {
    clearTimeout(timer);
  }
}

export interface RouteProgress {
  offRoute: boolean;
  distanceToRouteM: number;
  remainingKm: number;
  progressKm: number;
}

/** Follows a coarse graph path by projecting the truck onto its segments. */
export class RouteFollower {
  readonly path: GamePoint[];
  private readonly cumulative: number[] = [0];
  private index = 0;
  private currentAlong = 0;

  constructor(path: GamePoint[]) {
    this.path = path;
    let total = 0;
    for (let i = 1; i < path.length; i += 1) {
      total += distance(path[i - 1]!, path[i]!);
      this.cumulative.push(total);
    }
  }

  get lengthKm(): number {
    return (this.cumulative[this.cumulative.length - 1] ?? 0) / 1000;
  }

  /** Distance already travelled along the route in game-map kilometres. */
  get progressKm(): number {
    return this.currentAlong / 1000;
  }

  update(x: number, z: number, thresholdM = 250): RouteProgress {
    const p = { x, z };
    let bestDistance = Infinity;
    let bestIndex = this.index;
    const start = Math.max(0, this.index - 20);
    const end = Math.min(this.path.length - 2, this.index + 40);

    for (let i = start; i <= end; i += 1) {
      const projected = projectToSegment(p, this.path[i]!, this.path[i + 1]!);
      const d = distance(p, projected.point);
      if (d < bestDistance) {
        bestDistance = d;
        bestIndex = i;
      }
    }
    this.index = bestIndex;
    const along = this.cumulative[bestIndex]! + distance(this.path[bestIndex]!, projectToSegment(p, this.path[bestIndex]!, this.path[bestIndex + 1]!).point);
    this.currentAlong = along;
    const total = this.cumulative[this.cumulative.length - 1] ?? 0;
    return {
      offRoute: bestDistance > thresholdM,
      distanceToRouteM: bestDistance,
      remainingKm: Math.max(0, total - along) / 1000,
      progressKm: along / 1000,
    };
  }

  /** Project an arbitrary world point onto the route. */
  project(point: GamePoint): { alongKm: number; offsetM: number; side: number } {
    let bestOffset = Infinity;
    let bestAlong = 0;
    let bestSide = 0;
    for (let i = 0; i < this.path.length - 1; i += 1) {
      const a = this.path[i]!;
      const b = this.path[i + 1]!;
      const projected = projectToSegment(point, a, b);
      const offset = distance(point, projected.point);
      if (offset < bestOffset) {
        bestOffset = offset;
        bestAlong = this.cumulative[i]! + distance(a, projected.point);
        bestSide = Math.sign((b.x - a.x) * (point.z - a.z) - (b.z - a.z) * (point.x - a.x));
      }
    }
    return { alongKm: bestAlong / 1000, offsetM: bestOffset, side: bestSide };
  }

  /**
   * Finds a run of unusually long, straight route segments. SCS ferry edges
   * are represented as a synthetic sea crossing in the TruckNav graph.
   */
  ferrySegment(
    minSegmentM = 500,
    minRun = 3,
    minTotalM = 10_000,
  ): { startKm: number; endKm: number; lengthKm: number } | null {
    let best: { startKm: number; endKm: number; lengthKm: number } | null = null;
    for (let i = 0; i < this.path.length - 1;) {
      const segmentM = distance(this.path[i]!, this.path[i + 1]!);
      if (segmentM <= minSegmentM) {
        i += 1;
        continue;
      }
      const start = i;
      let total = 0;
      let count = 0;
      while (i < this.path.length - 1) {
        const length = distance(this.path[i]!, this.path[i + 1]!);
        if (length <= minSegmentM) break;
        total += length;
        count += 1;
        i += 1;
      }
      if (count >= minRun && total >= minTotalM) {
        const candidate = {
          startKm: this.cumulative[start]! / 1000,
          endKm: this.cumulative[i]! / 1000,
          lengthKm: total / 1000,
        };
        if (!best || candidate.lengthKm > best.lengthKm) best = candidate;
      }
    }
    return best;
  }

  /**
   * Finds the first target ahead on the current route, within maxOffsetM of
   * the road. Used for fuel and parking/rest lookups.
   */
  nearestAhead(
    targets: GamePoint[],
    maxOffsetM = 300,
  ): { target: GamePoint; distanceM: number; offsetM: number } | null {
    let best: { target: GamePoint; distanceM: number; offsetM: number } | null = null;
    for (const target of targets) {
      const p = { x: target.x, z: target.z };
      for (let i = 0; i < this.path.length - 1; i += 1) {
        const projection = projectToSegment(p, this.path[i]!, this.path[i + 1]!);
        const offsetM = distance(p, projection.point);
        if (offsetM > maxOffsetM) continue;
        const along = this.cumulative[i]! + distance(this.path[i]!, projection.point);
        if (along < this.currentAlong + 5) continue;
        const distanceM = along - this.currentAlong;
        if (!best || distanceM < best.distanceM) {
          best = { target, distanceM, offsetM };
        }
      }
    }
    return best;
  }
}

function distance(a: GamePoint, b: GamePoint): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function projectToSegment(p: GamePoint, a: GamePoint, b: GamePoint): { point: GamePoint } {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len2 = dx * dx + dz * dz;
  if (len2 === 0) return { point: a };
  let t = ((p.x - a.x) * dx + (p.z - a.z) * dz) / len2;
  t = Math.max(0, Math.min(1, t));
  return { point: { x: a.x + dx * t, z: a.z + dz * t } };
}
