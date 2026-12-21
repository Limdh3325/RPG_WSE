import { describe, it, expect } from 'vitest';
import { stepInterpolatedPosition } from '../interpolation.js';

describe('WorldGameScene entity position interpolation', () => {
  it('moves smoothly toward target and snaps cleanly on arrival', () => {
    let x = 32;
    let y = 32;
    const targetX = 42;
    const targetY = 32;

    // First frame (16ms): moves partway, does not teleport immediately
    const step1 = stepInterpolatedPosition(x, y, targetX, targetY, 16);
    expect(step1.x).toBeGreaterThan(32);
    expect(step1.x).toBeLessThan(42);
    expect(step1.y).toBe(32);
    expect(step1.arrived).toBe(false);

    // Advance enough frames to converge
    x = step1.x;
    y = step1.y;
    let arrived = false;
    for (let i = 0; i < 60; i++) {
      const next = stepInterpolatedPosition(x, y, targetX, targetY, 16);
      x = next.x;
      y = next.y;
      arrived = next.arrived;
      if (arrived) break;
    }

    expect(arrived).toBe(true);
    expect(x).toBe(42);
    expect(y).toBe(32);
  });
});
