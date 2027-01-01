// Reusable frame-budget, vsync-pacing, and DOM/portal census helpers for browser perf tests.

export const FRAME_BUDGET_120FPS_MS = 1000 / 120;
export const FRAME_BUDGET_60FPS_MS = 1000 / 60;

export interface DistributionStats {
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
}

export interface FrameBudgetSummary {
  readonly hostVsyncMs: number;
  readonly sampleCount: number;
  readonly workMs: DistributionStats;
  readonly rafDeltaMs: DistributionStats;
  readonly droppedFrames: number;
}

export function percentile(values: ReadonlyArray<number>, ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[index] ?? 0;
}

const summarize = (values: ReadonlyArray<number>): DistributionStats => ({
  p50: percentile(values, 0.5),
  p95: percentile(values, 0.95),
  max: values.length === 0 ? 0 : Math.max(...values),
});

const nextFrame = (): Promise<number> =>
  new Promise((resolve) => {
    window.requestAnimationFrame((timestamp) => resolve(timestamp));
  });

export async function measureHostVsyncMs(sampleFrames = 12): Promise<number> {
  await nextFrame();
  let previous = await nextFrame();
  const deltas: Array<number> = [];
  for (let index = 0; index < sampleFrames; index += 1) {
    const current = await nextFrame();
    const delta = current - previous;
    if (delta > 0 && delta < 250) {
      deltas.push(delta);
    }
    previous = current;
  }
  const median = percentile(deltas, 0.5);
  return median > 0 ? median : FRAME_BUDGET_60FPS_MS;
}

export async function measureFrameWorkBudget(options: {
  readonly frames: number;
  readonly step: (frameIndex: number) => void;
  readonly hostVsyncMs?: number;
}): Promise<FrameBudgetSummary> {
  const hostVsyncMs = options.hostVsyncMs ?? (await measureHostVsyncMs());
  const workSamples: Array<number> = [];
  const rafDeltas: Array<number> = [];

  // Two warm-up frames let initial layout and JIT settle before sampling.
  await nextFrame();
  let previousTimestamp = await nextFrame();

  for (let frameIndex = 0; frameIndex < options.frames; frameIndex += 1) {
    const frameTimestamp = await nextFrame();
    rafDeltas.push(frameTimestamp - previousTimestamp);
    previousTimestamp = frameTimestamp;

    const workStart = performance.now();
    options.step(frameIndex);
    workSamples.push(performance.now() - workStart);
  }

  const dropThresholdMs = Math.max(hostVsyncMs * 1.75, FRAME_BUDGET_60FPS_MS * 1.75);
  const droppedFrames = rafDeltas.filter((delta) => delta > dropThresholdMs).length;

  return {
    hostVsyncMs,
    sampleCount: options.frames,
    workMs: summarize(workSamples),
    rafDeltaMs: summarize(rafDeltas),
    droppedFrames,
  };
}

export function countTooltipPortals(root: Document = document): number {
  return root.querySelectorAll('[data-slot="tooltip-popup"], [role="tooltip"]').length;
}

export function countDomNodes(container: Element): number {
  return container.querySelectorAll("*").length;
}
