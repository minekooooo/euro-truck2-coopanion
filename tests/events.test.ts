import { describe, expect, it } from 'vitest';
import { EventEngine } from '../src/events.ts';
import { cloneTelemetry, makeTelemetry } from './fake-telemetry.ts';

const config = {
  eventsEnabled: true,
  speedingToleranceKmh: 5,
  speedingCooldownS: 25,
  lowFuelThreshold: 0.15,
  accidentDamageDelta: 0.002,
  cityArrivalDistanceM: 1200,
};

describe('ETS2 event engine', () => {
  it('uses the game currency for money', () => {
    const ets2 = new EventEngine(config) as unknown as { money(value: number): string };
    const ats = new EventEngine(config, 'ats') as unknown as { money(value: number): string };
    expect(ets2.money(1234)).toBe('€1,234');
    expect(ats.money(1234)).toBe('$1,234');
  });

  it('sums bundled fines into one line with the count and the reasons', () => {
    const engine = new EventEngine(config);
    const t = makeTelemetry();
    engine.update(t);

    const next = makeTelemetry();
    next.events.special.fined = true;
    next.events.fine = {
      amount: 1200,
      offence: 'crash',
      count: 3,
      offences: { crash: { amount: 800, count: 2 }, avoid_sleeping: { amount: 400, count: 1 } },
    };

    const events = engine.update(next);
    const fine = events.find((event) => event.kind === 'fine');
    expect(fine?.text).toBe('ETS2 罚款：€1,200（3 笔），原因：碰撞 ×2、疲劳驾驶 ×1。');
  });

  it('sums bundled tolls into one line with the count', () => {
    const engine = new EventEngine(config);
    const t = makeTelemetry();
    engine.update(t);

    const next = makeTelemetry();
    next.events.special.tollgate = true;
    next.events.toll = { amount: 62, count: 2 };

    const events = engine.update(next);
    const toll = events.find((event) => event.kind === 'tollgate');
    expect(toll?.text).toBe('ETS2 收费站：€62（2 笔）。');
  });

  it('reports two tolls that arrive on back-to-back ticks', () => {
    // 边沿检测在「上一拍也是收费」时会漏掉第二笔，这里锁住 count 触发。
    const engine = new EventEngine(config);
    engine.update(makeTelemetry());

    const first = makeTelemetry();
    first.events.special.tollgate = true;
    first.events.toll = { amount: 31, count: 1 };
    expect(engine.update(first).filter((e) => e.kind === 'tollgate')).toHaveLength(1);

    const second = makeTelemetry();
    second.events.special.tollgate = true;
    second.events.toll = { amount: 31, count: 1 };
    const events = engine.update(second);
    expect(events.filter((e) => e.kind === 'tollgate')).toHaveLength(1);
    expect(events.find((e) => e.kind === 'tollgate')?.text).toBe('ETS2 收费站：€31。');
  });

  it('reports job delivery from the event channel', () => {
    const engine = new EventEngine(config);
    engine.update(makeTelemetry());

    const next = makeTelemetry();
    next.events.special.jobDelivered = true;
    next.events.delivery = { revenue: 70684, distanceKm: 900, cargoDamage: 0.01, xp: 150 };

    const events = engine.update(next);
    expect(events.some((e) => e.kind === 'job_delivered')).toBe(true);
  });

  it('reports low fuel at the single lowFuelThreshold', () => {
    const engine = new EventEngine(config);
    engine.update(makeTelemetry());

    const low = makeTelemetry();
    low.truck.fuelRatio = 0.14;
    low.truck.fuelL = 140;
    low.truck.fuelRangeKm = 280;

    const events = engine.update(low);
    const fuel = events.find((event) => event.kind === 'low_fuel');
    expect(fuel?.text).toBe('ETS2 低油：剩余 140 升（14%），续航约 280 公里。');
  });

  it('stays quiet above the low fuel threshold', () => {
    const engine = new EventEngine(config);
    engine.update(makeTelemetry());

    const ok = makeTelemetry();
    ok.truck.fuelRatio = 0.2;
    ok.truck.fuelL = 200;

    expect(engine.update(ok).some((event) => event.kind === 'low_fuel')).toBe(false);
  });

  it('falls back to litres when the fuel ratio is unavailable', () => {
    const engine = new EventEngine(config);
    engine.update(makeTelemetry());

    const low = makeTelemetry();
    low.truck.fuelRatio = null;
    low.truck.fuelL = 40;
    low.truck.fuelRangeKm = 90;

    const events = engine.update(low);
    const fuel = events.find((event) => event.kind === 'low_fuel');
    expect(fuel?.text).toBe('ETS2 低油：剩余 40 升，续航约 90 公里。');
  });

  it('does not use the litre fallback above 50 l', () => {
    const engine = new EventEngine(config);
    engine.update(makeTelemetry());

    const ok = makeTelemetry();
    ok.truck.fuelRatio = null;
    ok.truck.fuelL = 60;

    expect(engine.update(ok).some((event) => event.kind === 'low_fuel')).toBe(false);
  });

  it('reports speeding once and then waits for the cooldown', () => {
    const engine = new EventEngine(config);
    const t = makeTelemetry();
    engine.update(t);
    const events = engine.update(t);
    expect(events.map((e) => e.kind)).toContain('speeding');
    expect(engine.update(t)).toHaveLength(0);
  });

  it('reports a damage jump as an accident', () => {
    const engine = new EventEngine(config);
    const t = makeTelemetry();
    engine.update(t);
    const damaged = cloneTelemetry(t);
    damaged.truck.damageMax = 0.05;
    const events = engine.update(damaged);
    expect(events.map((e) => e.kind)).toContain('accident');
  });

  it('reports low fuel', () => {
    const engine = new EventEngine(config);
    const t = makeTelemetry();
    t.truck.warnings.fuel = false;
    engine.update(t);
    const low = cloneTelemetry(t);
    low.truck.fuelL = 50;
    low.truck.fuelRatio = 0.0625;
    low.truck.fuelRangeKm = 80;
    const events = engine.update(low);
    expect(events.map((e) => e.kind)).toContain('low_fuel');
  });

  it('does not treat a truck-switch fuel jump as refuelling', () => {
    const engine = new EventEngine(config);
    const t = makeTelemetry();
    t.truck.brand = 'Scania';
    t.truck.truckId = 'old_truck';
    engine.update(t);
    const switched = cloneTelemetry(t);
    switched.truck.brand = 'Volvo';
    switched.truck.truckId = 'new_truck';
    switched.events.special.refuel = true;
    switched.events.refuel.amount = 80;
    expect(engine.update(switched).map((e) => e.kind)).not.toContain('refuel');
  });

  it('ignores zero-litre refuel pulses', () => {
    const engine = new EventEngine(config);
    const t = makeTelemetry();
    engine.update(t);
    const zero = cloneTelemetry(t);
    zero.events.special.refuel = true;
    zero.events.refuel.amount = 0;
    expect(engine.update(zero).map((e) => e.kind)).not.toContain('refuel');
  });

  it('still reports a real refuel on the same truck', () => {
    const engine = new EventEngine(config);
    const t = makeTelemetry();
    engine.update(t);
    const refuel = cloneTelemetry(t);
    refuel.events.special.refuel = true;
    refuel.events.refuel.amount = 45;
    expect(engine.update(refuel).map((e) => e.kind)).toContain('refuel');
  });

  it('labels a charge on an electric truck instead of a refuel', () => {
    const engine = new EventEngine(config);
    const t = makeTelemetry();
    t.truck.electric = true;
    engine.update(t);
    const charging = cloneTelemetry(t);
    charging.events.special.refuel = true;
    charging.events.refuel.amount = 42;
    const event = engine.update(charging).find((item) => item.kind === 'refuel');
    expect(event?.text).toContain('充电');
    expect(event?.text).not.toContain('加油');
  });

  it('says refuel for a diesel truck', () => {
    const engine = new EventEngine(config);
    const t = makeTelemetry();
    t.truck.electric = false;
    engine.update(t);
    const refuel = cloneTelemetry(t);
    refuel.events.special.refuel = true;
    refuel.events.refuel.amount = 42;
    const event = engine.update(refuel).find((item) => item.kind === 'refuel');
    expect(event?.text).toContain('加油');
  });

  it('ignores a sub-litre pulse that would round to 0 litres', () => {
    const engine = new EventEngine(config);
    const t = makeTelemetry();
    engine.update(t);
    const tiny = cloneTelemetry(t);
    tiny.events.special.refuel = true;
    tiny.events.refuel.amount = 0.4;
    expect(engine.update(tiny).map((e) => e.kind)).not.toContain('refuel');
  });
});
