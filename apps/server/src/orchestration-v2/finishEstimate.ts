import type { RecentRunTiming } from "./ProjectionStore.ts";

/** How many recently completed runs the estimate learns from. */
export const FINISH_ESTIMATE_HISTORY_LIMIT = 500;

// Below this many estimated runs a correction is noise, so the agent's own minutes stand.
const MIN_CALIBRATION_SAMPLES = 5;
const MAX_CALIBRATION_SAMPLES = 50;
const MIN_FACTOR = 0.5;
const MAX_FACTOR = 4;
// Quick answers are never estimated, so they would only drag the anchors down.
const MIN_ANCHOR_RUN_MS = 60_000;

export interface RunDurationAnchors {
  readonly runs: number;
  readonly medianMinutes: number;
  readonly p75Minutes: number;
  readonly p90Minutes: number;
}

export interface FinishEstimatePlan {
  /** The minutes shown to the user: the agent's own, corrected by `factor` once there is one. */
  readonly expectedMinutes: number;
  /** Median of actual over estimated time for this host's recent estimates; null while too few. */
  readonly factor: number | null;
  readonly anchors: RunDurationAnchors | null;
}

function quantile(sorted: ReadonlyArray<number>, q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
}

const roundMinutes = (ms: number) => Math.round((ms / 60_000) * 10) / 10;

export function planFinishEstimate(
  agentMinutes: number,
  timings: ReadonlyArray<RecentRunTiming>,
): FinishEstimatePlan {
  const ratios = timings
    .flatMap(({ estimate, completedAtMs }) =>
      estimate === null || estimate.agentMinutes <= 0
        ? []
        : [(completedAtMs - estimate.setAtMs) / (estimate.agentMinutes * 60_000)],
    )
    .filter((ratio) => Number.isFinite(ratio) && ratio > 0)
    .slice(0, MAX_CALIBRATION_SAMPLES)
    .toSorted((left, right) => left - right);
  const factor =
    ratios.length < MIN_CALIBRATION_SAMPLES
      ? null
      : Math.min(MAX_FACTOR, Math.max(MIN_FACTOR, quantile(ratios, 0.5)));
  const durations = timings
    .map(({ startedAtMs, completedAtMs }) => completedAtMs - startedAtMs)
    .filter((ms) => ms >= MIN_ANCHOR_RUN_MS)
    .toSorted((left, right) => left - right);
  return {
    expectedMinutes: agentMinutes * (factor ?? 1),
    factor: factor === null ? null : Math.round(factor * 100) / 100,
    anchors:
      durations.length === 0
        ? null
        : {
            runs: durations.length,
            medianMinutes: roundMinutes(quantile(durations, 0.5)),
            p75Minutes: roundMinutes(quantile(durations, 0.75)),
            p90Minutes: roundMinutes(quantile(durations, 0.9)),
          },
  };
}
