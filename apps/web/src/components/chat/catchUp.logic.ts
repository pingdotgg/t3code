export const TURN_CHECK_MESSAGE_ID_PREFIX = "turn-check:";
const TOP_PATHS = 3;

export interface CatchUpSummary {
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly topPaths: ReadonlyArray<string>;
  readonly checkFailures: number;
  readonly pending: boolean;
}

/** What changed in a thread after `sinceMs`, or null when there is nothing to catch up on. */
export function summarizeCatchUp(input: {
  readonly sinceMs: number;
  readonly checkpoints: ReadonlyArray<{
    readonly completedAtMs: number;
    readonly files: ReadonlyArray<{
      readonly path: string;
      readonly additions: number;
      readonly deletions: number;
    }>;
  }>;
  readonly messages: ReadonlyArray<{ readonly id: string; readonly createdAtMs: number }>;
  readonly pending: boolean;
}): CatchUpSummary | null {
  const byPath = new Map<string, { additions: number; deletions: number }>();
  for (const checkpoint of input.checkpoints) {
    if (checkpoint.completedAtMs <= input.sinceMs) continue;
    for (const file of checkpoint.files) {
      const total = byPath.get(file.path) ?? { additions: 0, deletions: 0 };
      total.additions += file.additions;
      total.deletions += file.deletions;
      byPath.set(file.path, total);
    }
  }
  const checkFailures = input.messages.filter(
    (message) =>
      message.id.startsWith(TURN_CHECK_MESSAGE_ID_PREFIX) && message.createdAtMs > input.sinceMs,
  ).length;
  if (byPath.size === 0 && checkFailures === 0 && !input.pending) return null;
  let additions = 0;
  let deletions = 0;
  for (const total of byPath.values()) {
    additions += total.additions;
    deletions += total.deletions;
  }
  const topPaths = [...byPath.entries()]
    .toSorted(([, a], [, b]) => b.additions + b.deletions - (a.additions + a.deletions))
    .slice(0, TOP_PATHS)
    .map(([path]) => path);
  return {
    fileCount: byPath.size,
    additions,
    deletions,
    topPaths,
    checkFailures,
    pending: input.pending,
  };
}
