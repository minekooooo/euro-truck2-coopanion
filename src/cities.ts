/**
 * City geofences learned from the job source/destination names and the truck's
 * world position. There is no "current city" field in the SCS telemetry, so a
 * small local database of city centres is the reliable way to announce entering
 * one.
 */
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { geoToGame } from './coords.ts';
import type { Ets2Telemetry } from './telemetry.ts';

export type CitySource = 'auto' | 'manual' | 'map';

export interface CityPoint {
  id: string;
  name: string;
  token?: string;
  country?: string;
  x: number;
  z: number;
  radiusM: number;
  widthM?: number;
  heightM?: number;
  source: CitySource;
  createdAt: number;
}

export interface CityConfig {
  cityRadiusM: number;
}

interface CityFilePoint {
  id?: string;
  name?: string;
  token?: string;
  country?: string;
  x?: number;
  z?: number;
  radius_m?: number;
  width_m?: number;
  height_m?: number;
  source?: string;
  created_at?: number;
}

function clampRadius(value: unknown, fallback: number): number {
  const n = Number(value);
  return Math.max(200, Math.min(5000, Number.isFinite(n) ? Math.round(n) : fallback));
}

function distance(x1: number, z1: number, x2: number, z2: number): number {
  return Math.hypot(x1 - x2, z1 - z2);
}

function cleanName(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, 80) : '';
}

function pointInRing(point: [number, number], ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const a = ring[i]!;
    const b = ring[j]!;
    if (!a || !b) continue;
    const intersects = ((a[1]! > point[1]) !== (b[1]! > point[1])) &&
      point[0] < ((b[0]! - a[0]!) * (point[1] - a[1]!)) / ((b[1]! - a[1]!) || Number.EPSILON) + a[0]!;
    if (intersects) inside = !inside;
  }
  return inside;
}

export class CityBook {
  private points: CityPoint[] = [];
  private readonly boundaries = new Map<string, number[][][][]>();
  private boundariesMtime = 0;
  private boundariesCheckedAt = 0;
  private currentId: string | null = null;
  private initialized = false;

  constructor(
    private readonly userPath: string,
    private readonly config: CityConfig,
    private readonly packagedPath = fileURLToPath(new URL('../assets/cities.json', import.meta.url)),
    private readonly game: 'ets2' | 'ats' = 'ets2',
    private readonly boundariesPath?: string,
    private readonly packagedBoundariesPath?: string,
  ) {
    this.loadBuiltin();
    this.loadUser();
    this.loadBoundaries();
  }

  get count(): number {
    return this.points.length;
  }

  get current(): CityPoint | null {
    return this.points.find((p) => p.id === this.currentId) ?? null;
  }

  list(): CityPoint[] {
    return this.points;
  }

  private loadBuiltin(): void {
    try {
      const path = this.packagedPath;
      if (!existsSync(path)) return;
      const raw = JSON.parse(readFileSync(path, 'utf8')) as { cities?: CityFilePoint[] };
      for (const item of raw.cities ?? []) this.add(item, 'map');
    } catch {
      // A missing packaged city DB just leaves the user/manual book.
    }
  }

  private loadUser(): void {
    if (!existsSync(this.userPath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.userPath, 'utf8')) as { points?: CityFilePoint[] };
      for (const item of raw.points ?? []) this.add(item, item.source === 'manual' ? 'manual' : 'auto');
    } catch {
      // A corrupt optional file must not stop the World.
    }
  }

  private add(item: CityFilePoint, source: CitySource): void {
    const name = cleanName(item.name);
    const x = Number(item.x);
    const z = Number(item.z);
    if (!name || !Number.isFinite(x) || !Number.isFinite(z)) return;
    const point: CityPoint = {
      id: String(item.id || `city_${this.points.length + 1}`),
      name,
      token: item.token ? String(item.token) : undefined,
      country: item.country ? String(item.country) : undefined,
      x,
      z,
      radiusM: clampRadius(item.radius_m, this.config.cityRadiusM),
      widthM: Number.isFinite(Number(item.width_m)) ? Number(item.width_m) : undefined,
      heightM: Number.isFinite(Number(item.height_m)) ? Number(item.height_m) : undefined,
      source,
      createdAt: Number(item.created_at) || Date.now(),
    };
    // ATS has a few same-name cities in different states (for example
    // Portland, OR/ME in map mods). Prefer the map token when both sides have
    // one, so those cities stay distinct instead of overwriting each other.
    const token = item.token ? String(item.token).trim().toLowerCase() : '';
    const existing = this.points.findIndex((p) =>
      token && p.token ? p.token.toLowerCase() === token : p.name.toLowerCase() === name.toLowerCase(),
    );
    if (existing >= 0) {
      // User entries override packaged map entries; built-in entries never
      // overwrite an earlier user record.
      if (source !== 'map' || this.points[existing]!.source === 'map') {
        this.points[existing] = point;
      }
      return;
    }
    this.points.push(point);
  }

  private save(): void {
    try {
      const tmp = `${this.userPath}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify(
          {
            version: 1,
            points: this.points
              .filter((p) => p.source !== 'map')
              .map((p) => ({
                id: p.id,
                name: p.name,
                token: p.token,
                country: p.country,
                x: p.x,
                z: p.z,
                radius_m: p.radiusM,
                width_m: p.widthM,
                height_m: p.heightM,
                source: p.source,
                created_at: p.createdAt,
              })),
          },
          null,
          2,
        ),
      );
      renameSync(tmp, this.userPath);
    } catch {
      // The in-memory record is still usable in a read-only data directory.
    }
  }

  record(
    name: string,
    x: number,
    z: number,
    radiusM: number,
    source: CitySource,
  ): CityPoint {
    const clean = cleanName(name);
    if (!clean) throw new Error('城市名不能为空');
    if (!Number.isFinite(x) || !Number.isFinite(z)) throw new Error('没有可用的世界坐标');
    const radius = clampRadius(radiusM, this.config.cityRadiusM);
    const existing = this.points.find((p) => p.name.toLowerCase() === clean.toLowerCase());
    if (existing) {
      // A manual point is authoritative; auto-learning never overwrites it.
      if (source === 'manual' || existing.source === 'auto') {
        existing.name = clean;
        existing.x = x;
        existing.z = z;
        existing.radiusM = radius;
        existing.source = source;
      }
      this.save();
      return existing;
    }
    const point: CityPoint = {
      id: `city_${Date.now().toString(36)}_${this.points.length}`,
      name: clean,
      x,
      z,
      radiusM: radius,
      source,
      createdAt: Date.now(),
    };
    this.points.push(point);
    this.points = this.points.slice(-2000);
    this.save();
    return point;
  }

  recordAuto(name: string, x: number, z: number): CityPoint | null {
    const clean = cleanName(name);
    if (!clean || !Number.isFinite(x) || !Number.isFinite(z)) return null;
    const existing = this.points.find((p) => p.name.toLowerCase() === clean.toLowerCase());
    if (existing) return existing;
    return this.record(clean, x, z, this.config.cityRadiusM, 'auto');
  }

  remove(id: string): boolean {
    const target = this.points.find((p) => p.id === id);
    if (!target || target.source === 'map') return false;
    this.points = this.points.filter((p) => p.id !== id);
    if (this.currentId === id) this.currentId = null;
    this.save();
    return true;
  }

  clear(): void {
    // Packaged map cities stay; only the learned/manual overlay is cleared.
    this.points = this.points.filter((p) => p.source === 'map');
    this.currentId = null;
    this.save();
  }

  nearest(limit = 12): Array<CityPoint & { distanceM: number | null }> {
    const t = this.latestTelemetry;
    const x = t?.truck.world.x;
    const z = t?.truck.world.z;
    return [...this.points]
      .map((p) => ({
        ...p,
        distanceM:
          Number.isFinite(x) && Number.isFinite(z)
            ? Math.round(distance(x!, z!, p.x, p.z))
            : null,
      }))
      .sort((a, b) => (a.distanceM ?? Number.MAX_SAFE_INTEGER) - (b.distanceM ?? Number.MAX_SAFE_INTEGER))
      .slice(0, Math.max(1, Math.min(1000, limit)));
  }

  private loadBoundaries(): void {
    this.boundaries.clear();
    this.boundariesMtime = 0;
    this.loadBoundaryFile(this.packagedBoundariesPath, false);
    this.loadBoundaryFile(this.boundariesPath, true);
  }

  private loadBoundaryFile(path: string | undefined, userFile: boolean): void {
    if (!path || !existsSync(path)) return;
    try {
      if (userFile) this.boundariesMtime = statSync(path).mtimeMs;

      const raw = JSON.parse(readFileSync(path, 'utf8')) as {
        features?: Array<{
          properties?: { cityToken?: string; cityName?: string };
          geometry?: { type?: string; coordinates?: unknown };
        }>;
      };
      for (const feature of raw.features ?? []) {
        const token = String(feature.properties?.cityToken ?? '').trim().toLowerCase();
        const name = String(feature.properties?.cityName ?? '').trim().toLowerCase();
        if (!token && !name) continue;
        const geometry = feature.geometry;
        if (!geometry || (geometry.type !== 'Polygon' && geometry.type !== 'MultiPolygon')) continue;
        const polygons = geometry.type === 'Polygon'
          ? [geometry.coordinates]
          : geometry.coordinates;
        if (!Array.isArray(polygons)) continue;
        const converted: number[][][][] = [];
        for (const polygon of polygons) {
          if (!Array.isArray(polygon)) continue;
          const rings: number[][][] = [];
          for (const ring of polygon) {
            if (!Array.isArray(ring)) continue;
            const points: number[][] = [];
            for (const coordinate of ring) {
              if (!Array.isArray(coordinate) || coordinate.length < 2) continue;
              const point = geoToGame(this.game, Number(coordinate[0]), Number(coordinate[1]));
              if (Number.isFinite(point.x) && Number.isFinite(point.z)) points.push([point.x, point.z]);
            }
            if (points.length >= 3) rings.push(points);
          }
          if (rings.length) converted.push(rings);
        }
        if (!converted.length) continue;
        if (token) this.boundaries.set(token, converted);
        if (name) this.boundaries.set(name, converted);
      }
    } catch {
      // Invalid user boundaries fall back to packaged boundaries / city areas.
    }
  }

  private insideBoundary(city: CityPoint, x: number, z: number): boolean | null {
    const polygons = this.boundaries.get(city.token?.toLowerCase() ?? '')
      ?? this.boundaries.get(city.name.toLowerCase());
    if (!polygons) return null;
    return polygons.some((polygon) => {
      if (!polygon.length || !pointInRing([x, z], polygon[0]!)) return false;
      return !polygon.slice(1).some((hole) => pointInRing([x, z], hole));
    });
  }

  private insideCity(city: CityPoint, x: number, z: number, scale = 1): boolean {
    const boundary = this.insideBoundary(city, x, z);
    if (boundary !== null) return boundary;
    const width = city.widthM ?? 0;
    const height = city.heightM ?? 0;
    if (width >= 200 && height >= 200) {
      return Math.abs(x - city.x) <= (width / 2) * scale &&
        Math.abs(z - city.z) <= (height / 2) * scale;
    }
    return distance(x, z, city.x, city.z) <= city.radiusM * scale;
  }

  private refreshBoundariesIfChanged(): void {
    if (!this.boundariesPath) return;
    const now = Date.now();
    if (now - this.boundariesCheckedAt < 1000) return;
    this.boundariesCheckedAt = now;
    try {
      const mtime = existsSync(this.boundariesPath) ? statSync(this.boundariesPath).mtimeMs : 0;
      if (mtime !== this.boundariesMtime) this.loadBoundaries();
    } catch {
      // A transient stat failure keeps the previously loaded boundaries.
    }
  }

  /** Last telemetry passed to detect(), used for the panel's distance labels. */
  private latestTelemetry: Ets2Telemetry | null = null;

  /**
   * Returns the city entered on this tick, or null. The first tick that starts
   * inside a city silently adopts it, so loading a save in a city does not spam
   * an announcement.
   */
  detect(telemetry: Ets2Telemetry): CityPoint | null {
    this.latestTelemetry = telemetry;
    this.refreshBoundariesIfChanged();
    if (!telemetry.connected || telemetry.paused) return null;
    const x = telemetry.truck.world.x;
    const z = telemetry.truck.world.z;
    if (!Number.isFinite(x) || !Number.isFinite(z)) return null;

    // The first connected tick initializes the baseline even when the truck
    // starts outside every city. Only a first tick *inside* a city is silent;
    // otherwise the first entry after starting outside would be swallowed too.
    const firstTick = !this.initialized;
    this.initialized = true;

    let candidate: CityPoint | null = null;
    let candidateDistance = Infinity;
    for (const point of this.points) {
      const d = distance(x, z, point.x, point.z);
      if (this.insideCity(point, x, z) && d < candidateDistance) {
        candidate = point;
        candidateDistance = d;
      }
    }

    if (!candidate) {
      if (this.currentId) {
        const old = this.points.find((p) => p.id === this.currentId);
        // Leave a little more slowly than we enter, but still use the same
        // point-in-polygon/rectangle/circle definition.
        if (old && !this.insideCity(old, x, z, 1.15)) this.currentId = null;
      }
      return null;
    }
    if (this.currentId === candidate.id) return null;
    this.currentId = candidate.id;
    if (firstTick) return null;
    return candidate;
  }

  /** Called on telemetry after a job starts/ends; keeps the panel distances fresh. */
  remember(telemetry: Ets2Telemetry): void {
    this.latestTelemetry = telemetry;
  }
}
