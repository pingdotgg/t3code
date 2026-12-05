export const PULL_THRESHOLD = 72;

// Android finger travel in dp that iOS rubber-banding turns into its 72 pt of bounce.
export const STRETCH_PULL_TRAVEL = 140;

// A flick crosses the threshold and lifts within ~70ms while still moving; a deliberate pull
// holds there first and slows down to let go. Speeds are in pt or dp per ms.
export const PULL_HOLD_MS = 150;
export const PULL_RELEASE_MAX_SPEED = 1;
export const PULL_SPEED_WINDOW_MS = 50;

export type PullSamples = ReadonlyArray<{ readonly at: number; readonly y: number }>;

export function trackPull(
  crossedAt: number | null,
  distance: number,
  threshold: number,
  now: number,
) {
  "worklet";
  return distance < threshold ? null : (crossedAt ?? now);
}

export function samplePull(samples: PullSamples, at: number, y: number): PullSamples {
  "worklet";
  return [...samples.filter((sample) => at - sample.at < PULL_SPEED_WINDOW_MS), { at, y }];
}

export function pullSpeed(samples: PullSamples, now: number) {
  "worklet";
  const recent = samples.filter((sample) => now - sample.at < PULL_SPEED_WINDOW_MS);
  const first = recent[0];
  const last = recent[recent.length - 1];
  if (!first || !last || last.at === first.at) return 0;
  return (last.y - first.y) / (last.at - first.at);
}

export function isPullReady(crossedAt: number | null, samples: PullSamples, now: number) {
  "worklet";
  return (
    crossedAt !== null &&
    now - crossedAt >= PULL_HOLD_MS &&
    Math.abs(pullSpeed(samples, now)) <= PULL_RELEASE_MAX_SPEED
  );
}

// The default action's cone is centred on straight up, and the other actions share the rest of
// the fan equally; past the fan's edges the outer action holds.
export const PULL_FAN_DEGREES = 135;
export const PULL_DEFAULT_CONE_DEGREES = 24;
// A finger resting on the line between two cones would flip the selection back and forth.
export const PULL_AIM_HYSTERESIS_DEGREES = 4;
// Closer to where the pull started than this, the finger's direction is noise.
export const PULL_AIM_MIN_TRAVEL = 16;

/** Degrees from straight up, positive to the right, of `dx` sideways and `dy` upward travel. */
export function pullFingerAngle(dx: number, dy: number) {
  "worklet";
  return (Math.atan2(dx, dy) * 180) / Math.PI;
}

export function pullSlotAngle(index: number, count: number) {
  "worklet";
  return -PULL_FAN_DEGREES / 2 + (PULL_FAN_DEGREES / count) * (index + 0.5);
}

function pullConeWidth(index: number, count: number, defaultIndex: number) {
  "worklet";
  return index === defaultIndex
    ? PULL_DEFAULT_CONE_DEGREES
    : (PULL_FAN_DEGREES - PULL_DEFAULT_CONE_DEGREES) / Math.max(count - 1, 1);
}

function pullConeStart(index: number, count: number, defaultIndex: number) {
  "worklet";
  let start = -PULL_FAN_DEGREES / 2;
  for (let before = 0; before < index; before++) {
    start += pullConeWidth(before, count, defaultIndex);
  }
  return start;
}

export function pullNeedleAngle(dx: number, dy: number, count: number, defaultIndex: number) {
  "worklet";
  if (Math.hypot(dx, dy) < PULL_AIM_MIN_TRAVEL) return pullSlotAngle(defaultIndex, count);
  const half = PULL_FAN_DEGREES / 2;
  return Math.min(Math.max(pullFingerAngle(dx, dy), -half), half);
}

export function isPullActionEnabled(enabledMask: number, index: number) {
  "worklet";
  return (enabledMask & (1 << index)) !== 0;
}

/** The action whose cone the finger is in; the default until the pull crosses the threshold. */
export function pointPullAction(
  dx: number,
  dy: number,
  crossed: boolean,
  previous: number,
  count: number,
  defaultIndex: number,
) {
  "worklet";
  if (!crossed || Math.hypot(dx, dy) < PULL_AIM_MIN_TRAVEL) return defaultIndex;
  const angle = pullNeedleAngle(dx, dy, count, defaultIndex);
  if (previous >= 0 && previous < count) {
    const start = pullConeStart(previous, count, defaultIndex);
    const end = start + pullConeWidth(previous, count, defaultIndex);
    if (
      angle >= start - PULL_AIM_HYSTERESIS_DEGREES &&
      angle <= end + PULL_AIM_HYSTERESIS_DEGREES
    ) {
      return previous;
    }
  }
  let pointed = 0;
  for (let index = 1; index < count; index++) {
    if (angle >= pullConeStart(index, count, defaultIndex)) pointed = index;
  }
  return pointed;
}

export function selectedPullAction(pointed: number, enabledMask: number) {
  "worklet";
  return pointed >= 0 && isPullActionEnabled(enabledMask, pointed) ? pointed : -1;
}
