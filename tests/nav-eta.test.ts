import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ETS2_DEFAULTS } from '../src/config.ts';
import { Ets2World } from '../src/world.ts';

function makeWorld(): Ets2World {
  return new Ets2World({
    cfg: { ...ETS2_DEFAULTS },
    dataDir: mkdtempSync(join(tmpdir(), 'ets2-eta-')),
    timezone: 'Asia/Hong_Kong',
  });
}

describe('navigation ETA sanity check', () => {
  const eta = (world: Ets2World, seconds: number, km: number): number =>
    (world as unknown as { navEtaSeconds(s: number, d: number): number }).navEtaSeconds(seconds, km);

  it('discards the stale ETA from the previous job', () => {
    // 1409 km 配 60 秒 = 84,540 km/h，明显是上一单残留，按 80 km/h 重算
    const world = makeWorld();
    expect(eta(world, 60, 1409)).toBeCloseTo((1409 / 80) * 3600, 0);
  });

  it('keeps a believable ETA', () => {
    const world = makeWorld();
    // 1409 km / 20 小时 = 70 km/h
    expect(eta(world, 20 * 3600, 1409)).toBe(20 * 3600);
  });

  it('falls back when the game reports no time at all', () => {
    const world = makeWorld();
    expect(eta(world, 0, 100)).toBeCloseTo((100 / 80) * 3600, 0);
  });

  it('trusts the game on short final approaches', () => {
    const world = makeWorld();
    // 5 km / 5 分钟 = 60 km/h，但距离短，不做反推
    expect(eta(world, 300, 5)).toBe(300);
  });

  it('formats the corrected ETA as hours', () => {
    const world = makeWorld();
    const seconds = eta(world, 60, 1409);
    const text = (world as unknown as { formatDuration(s: number): string }).formatDuration(seconds);
    expect(text).toBe('17 小时 37 分');
  });
});
