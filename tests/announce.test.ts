import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ETS2_DEFAULTS } from '../src/config.ts';
import { Ets2World } from '../src/world.ts';

type Internals = {
  host: unknown;
  setConnected(connected: boolean): void;
  pushEvent(type: string, text: string, trigger: string, meta: Record<string, unknown>): void;
};

function makeWorld(dataDir: string): { world: Internals; pushed: string[] } {
  const pushed: string[] = [];
  const world = new Ets2World({
    cfg: { ...ETS2_DEFAULTS, navServiceEnabled: false },
    dataDir,
    timezone: 'Asia/Hong_Kong',
  }) as unknown as Internals;
  world.host = {
    pushEvent: async (event: { text: string }) => {
      pushed.push(event.text);
      return event;
    },
    log: { info() {}, warn() {}, error() {} },
  };
  return { world, pushed };
}

describe('announcement dedupe across world restarts', () => {
  it('announces connected only on an edge, not on every world restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ets2-conn-'));
    const first = makeWorld(dir);
    first.world.setConnected(true);
    expect(first.pushed).toHaveLength(1);

    const restarted = makeWorld(dir);
    restarted.world.setConnected(true);
    expect(restarted.pushed).toHaveLength(0);

    restarted.world.setConnected(false);
    expect(restarted.pushed.some((text) => text.includes('遥测断开'))).toBe(true);

    const reconnected = makeWorld(dir);
    reconnected.world.setConnected(true);
    expect(reconnected.pushed.some((text) => text.includes('遥测已连接'))).toBe(true);
  });

  it('suppresses the same high-level announcement from a second instance', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ets2-dedupe-'));
    const first = makeWorld(dir);
    first.world.pushEvent('ets2.coach-started', '客运接单：A → B', 'debounce', {});
    first.world.pushEvent('ets2.coach-started', '客运接单：A → C', 'debounce', {});

    const restarted = makeWorld(dir);
    restarted.world.pushEvent('ets2.coach-started', '客运接单：A → B', 'debounce', {});
    expect(restarted.pushed).toHaveLength(0);
  });
});
