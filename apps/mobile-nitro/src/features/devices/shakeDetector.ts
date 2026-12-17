export interface AccelerationSample {
  /** Acceleration per axis in g, gravity included. */
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly timestamp: number;
}

export function createShakeDetector({
  threshold = 1.8,
  releaseThreshold = 1.3,
  minInterval = 100,
  window = 600,
  cooldown = 1_000,
}: {
  threshold?: number;
  releaseThreshold?: number;
  minInterval?: number;
  window?: number;
  cooldown?: number;
} = {}) {
  let jolts: number[] = [];
  let lastShake = Number.NEGATIVE_INFINITY;
  let armed = true;
  return (sample: AccelerationSample) => {
    const magnitude = Math.hypot(sample.x, sample.y, sample.z);
    if (magnitude <= releaseThreshold) {
      armed = true;
      return false;
    }
    if (sample.timestamp - lastShake < cooldown) return false;
    if (!armed || magnitude < threshold) return false;
    armed = false;
    const previousJolt = jolts.at(-1);
    if (previousJolt !== undefined && sample.timestamp - previousJolt < minInterval) {
      return false;
    }
    jolts = [...jolts.filter((time) => sample.timestamp - time <= window), sample.timestamp];
    if (jolts.length < 2) return false;
    jolts = [];
    lastShake = sample.timestamp;
    return true;
  };
}
