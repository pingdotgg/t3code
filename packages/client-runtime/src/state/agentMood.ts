import type { EnvironmentId } from "@dume/contracts/baseSchemas";
import { isListedThreadLineage } from "@dume/contracts/orchestrationV2";

import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListRowStatusInput,
} from "./threadStatus.ts";

export type AgentMood = "needs-you" | "failed" | "working" | "done" | "ready" | "asleep";

export type AgentMoodThread = ThreadListRowStatusInput &
  Parameters<typeof effectiveSnoozed>[0] &
  Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "archivedAt" | "settledOverride" | "lineage"
  >;

export interface AgentMoodSummary {
  readonly mood: AgentMood;
  /** Threads behind the mood; 0 for ready, idle and disconnected. */
  readonly count: number;
  readonly asleepReason: "idle" | "usage-limit" | "disconnected" | null;
  /** Sorted keys of the threads that need the user, so a new one can be told from an old one. */
  readonly needsYouKeys: ReadonlyArray<string>;
}

/** How long after the last run the mascot stays awake. */
export const AGENT_REST_AFTER_MS = 30 * 60 * 1_000;

const NO_KEYS: ReadonlyArray<string> = [];

/** Sums up the listed threads of every connected machine: the most urgent state wins. */
export function summarizeAgentMood(input: {
  readonly threads: ReadonlyArray<AgentMoodThread>;
  readonly liveEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly now: string;
}): AgentMoodSummary {
  const summary = (
    mood: AgentMood,
    count = 0,
    asleepReason: AgentMoodSummary["asleepReason"] = null,
    needsYouKeys = NO_KEYS,
  ): AgentMoodSummary => ({ mood, count, asleepReason, needsYouKeys });

  if (input.liveEnvironmentIds.size === 0) return summary("asleep", 0, "disconnected");

  const needsYouKeys: string[] = [];
  let failed = 0;
  let working = 0;
  let done = 0;
  let limited = 0;
  let lastRunAtMs = Number.NEGATIVE_INFINITY;
  for (const thread of input.threads) {
    if (
      !input.liveEnvironmentIds.has(thread.environmentId) ||
      thread.archivedAt !== null ||
      thread.settledOverride === "settled" ||
      !isListedThreadLineage(thread.lineage) ||
      effectiveSnoozed(thread, { now: input.now })
    ) {
      continue;
    }
    // Not `updatedAt`, which a rename moves too.
    const run = thread.latestRun;
    for (const at of [run?.completedAt, run?.startedAt, run?.requestedAt]) {
      const atMs = Date.parse(at ?? "");
      if (atMs > lastRunAtMs) lastRunAtMs = atMs;
    }
    switch (resolveThreadListRowStatus(thread)) {
      case "approval":
      case "input":
      case "action":
        needsYouKeys.push(threadKey({ environmentId: thread.environmentId, threadId: thread.id }));
        break;
      case "failed":
        failed += 1;
        break;
      case "preparing":
      case "working":
      case "waiting":
        working += 1;
        break;
      case "limited":
        limited += 1;
        break;
      case "ready":
        if (hasUnseenCompletion(thread)) done += 1;
        break;
    }
  }

  if (needsYouKeys.length > 0) {
    return summary("needs-you", needsYouKeys.length, null, needsYouKeys.toSorted());
  }
  if (failed > 0) return summary("failed", failed);
  if (working > 0) return summary("working", working);
  if (done > 0) return summary("done", done);
  if (limited > 0) return summary("asleep", limited, "usage-limit");
  if (Date.parse(input.now) - lastRunAtMs < AGENT_REST_AFTER_MS) return summary("ready");
  return summary("asleep", 0, "idle");
}

export function sameAgentMood(a: AgentMoodSummary, b: AgentMoodSummary): boolean {
  return (
    a.mood === b.mood &&
    a.count === b.count &&
    a.asleepReason === b.asleepReason &&
    a.needsYouKeys.length === b.needsYouKeys.length &&
    a.needsYouKeys.every((key, index) => key === b.needsYouKeys[index])
  );
}
