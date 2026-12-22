const NORMAL_SETTLES = 2;
const RAMP_SETTLES = 3;
const HOLD_MS = 2_000;
const RECOVER_MS = 1_500;
const FULL_STREAK = NORMAL_SETTLES + RAMP_SETTLES;

let streak = 0;
let lastSettleAt = 0;

function streakAt(now: number) {
  const idle = now - lastSettleAt - HOLD_MS;
  return idle <= 0 ? streak : Math.max(0, streak - (FULL_STREAK * idle) / RECOVER_MS);
}

/** How long the next settle's animation should run, from 1 (normal) to 0 (instant) in a quick run. */
export function nextSettleMotionScale(now = performance.now()) {
  const next = Math.min(FULL_STREAK, streakAt(now) + 1);
  return 1 - Math.max(0, next - NORMAL_SETTLES) / RAMP_SETTLES;
}

/** Counts one settle and returns its scale. A bulk settle is not part of a run, so it never counts. */
export function recordSettleMotion(now = performance.now()) {
  const scale = nextSettleMotionScale(now);
  streak = Math.min(FULL_STREAK, streakAt(now) + 1);
  lastSettleAt = now;
  return scale;
}
