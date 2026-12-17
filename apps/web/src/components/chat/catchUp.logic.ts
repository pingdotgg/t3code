const TURN_CHECK_MESSAGE_ID_PREFIX = "turn-check:";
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

/** The phone push for a catch-up: plain text, since ntfy shows no markup. */
export function catchUpText(summary: CatchUpSummary, threadTitle: string): string {
  if (summary.pending) return `${threadTitle} needs you`;
  const parts = [`Biscuit: ${threadTitle} finished`];
  if (summary.fileCount > 0) {
    const noun = summary.fileCount === 1 ? "file" : "files";
    parts.push(`${summary.fileCount} ${noun} (+${summary.additions} −${summary.deletions})`);
    if (summary.topPaths.length > 0) parts.push(summary.topPaths.join(", "));
  }
  return parts.join(" · ");
}
