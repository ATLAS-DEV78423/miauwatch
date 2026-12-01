// React Native's Easing functions. On the TV every animation runs natively: timing() samples the
// easing at 60 fps and sends the samples, as React Native's native driver does.

export type EasingFunction = (t: number) => number;

// A CSS cubic-bezier(x1, y1, x2, y2), solved for x with Newton's method and bisection.
function bezier(x1: number, y1: number, x2: number, y2: number): EasingFunction {
  const a = (p1: number, p2: number) => 1 - 3 * p2 + 3 * p1;
  const b = (p1: number, p2: number) => 3 * p2 - 6 * p1;
  const c = (p1: number) => 3 * p1;
  const at = (t: number, p1: number, p2: number) => ((a(p1, p2) * t + b(p1, p2)) * t + c(p1)) * t;
  const slope = (t: number, p1: number, p2: number) =>
    3 * a(p1, p2) * t * t + 2 * b(p1, p2) * t + c(p1);
  const solve = (x: number) => {
    let t = x;
    for (let i = 0; i < 8; i++) {
      const error = at(t, x1, x2) - x;
      if (Math.abs(error) < 1e-6) return t;
      const d = slope(t, x1, x2);
      if (Math.abs(d) < 1e-6) break;
      t -= error / d;
    }
    let low = 0;
    let high = 1;
    t = x;
    for (let i = 0; i < 30 && high - low > 1e-6; i++) {
      if (at(t, x1, x2) < x) low = t;
      else high = t;
      t = (low + high) / 2;
    }
    return t;
  };
  return t => (t <= 0 ? 0 : t >= 1 ? 1 : at(solve(t), y1, y2));
}

export const Easing = {
  linear: (t: number) => t,
  ease: bezier(0.42, 0, 1, 1),
  quad: (t: number) => t * t,
  cubic: (t: number) => t * t * t,
  poly:
    (n: number): EasingFunction =>
    t =>
      Math.pow(t, n),
  sin: (t: number) => 1 - Math.cos((t * Math.PI) / 2),
  circle: (t: number) => 1 - Math.sqrt(1 - t * t),
  exp: (t: number) => Math.pow(2, 10 * (t - 1)),
  back:
    (s = 1.70158): EasingFunction =>
    t =>
      t * t * ((s + 1) * t - s),
  bezier,
  in: (easing: EasingFunction): EasingFunction => easing,
  out:
    (easing: EasingFunction): EasingFunction =>
    t =>
      1 - easing(1 - t),
  inOut:
    (easing: EasingFunction): EasingFunction =>
    t =>
      t < 0.5 ? easing(t * 2) / 2 : 1 - easing((1 - t) * 2) / 2,
};

const FRAME_MS = 1000 / 60;

/** The easing's progress every 1/60 s from 0 to `duration`, both ends included. */
export function sampleFrames(easing: EasingFunction, duration: number): number[] {
  const count = Math.max(2, Math.ceil(duration / FRAME_MS) + 1);
  const frames: number[] = [];
  for (let i = 0; i < count; i++) {
    frames.push(Math.round(easing(Math.min(1, (i * FRAME_MS) / duration)) * 10000) / 10000);
  }
  return frames;
}
