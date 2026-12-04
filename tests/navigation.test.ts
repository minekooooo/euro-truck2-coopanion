import { describe, expect, it } from 'vitest';
import { RouteFollower } from '../src/navigationClient.ts';

describe('local route follower', () => {
  it('projects the truck onto the route and detects deviation', () => {
    const follower = new RouteFollower([
      { x: 0, z: 0 },
      { x: 1000, z: 0 },
      { x: 1000, z: 1000 },
    ]);
    const onRoute = follower.update(500, 10);
    expect(onRoute.offRoute).toBe(false);
    expect(onRoute.distanceToRouteM).toBeCloseTo(10, 0);
    expect(onRoute.remainingKm).toBeCloseTo(1.5, 1);

    const offRoute = follower.update(500, 500);
    expect(offRoute.offRoute).toBe(true);

    const atEnd = follower.update(1000, 1000);
    expect(atEnd.remainingKm).toBeCloseTo(0, 1);
  });

  it('projects arbitrary points onto a route', () => {
    const follower = new RouteFollower([
      { x: 0, z: 0 },
      { x: 1000, z: 0 },
      { x: 1000, z: 1000 },
    ]);
    const projection = follower.project({ x: 500, z: 120 });
    expect(projection.offsetM).toBeCloseTo(120, 0);
    expect(projection.alongKm).toBeCloseTo(0.5, 2);
  });

  it('detects a long synthetic ferry crossing', () => {
    const path = Array.from({ length: 13 }, (_, index) => ({ x: index * 1000, z: 0 }));
    const follower = new RouteFollower(path);
    const ferry = follower.ferrySegment();
    expect(ferry?.lengthKm).toBeCloseTo(12, 1);
  });
});
