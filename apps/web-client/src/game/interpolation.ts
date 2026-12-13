export interface InterpolatedStep {
  x: number;
  y: number;
  arrived: boolean;
}

export function stepInterpolatedPosition(
  currentX: number,
  currentY: number,
  targetX: number,
  targetY: number,
  deltaMs: number,
): InterpolatedStep {
  const dx = targetX - currentX;
  const dy = targetY - currentY;
  const dist = Math.hypot(dx, dy);
  if (dist <= 0.05) {
    return { x: targetX, y: targetY, arrived: true };
  }
  const dt = Math.max(0, Math.min(deltaMs, 100)) / 1000;
  const alpha = Math.min(1, 1 - Math.exp(-14 * dt));
  const nextX = currentX + dx * alpha;
  const nextY = currentY + dy * alpha;
  if (Math.hypot(targetX - nextX, targetY - nextY) <= 0.05) {
    return { x: targetX, y: targetY, arrived: true };
  }
  return { x: nextX, y: nextY, arrived: false };
}
