import type {
  EnvironmentId,
  OrchestrationV2Run,
  OrchestrationV2RunStatus,
  RunId,
} from "@t3tools/contracts";

import { announcedRun } from "./threadActivityAnnouncement.ts";

/**
 * The suggestion while the run that produced it is the thread's latest completed run. A message
 * promoted to Steer leaves its queued run cancelled before it started, still the latest run, so
 * the comparison skips to the last run that ran. Detail can lag the shell, so it skips only once
 * the runs include that cancelled run.
 */
export function offeredPromptSuggestion<Suggestion extends { readonly runId: RunId }>(
  suggestion: Suggestion | null | undefined,
  latestRun:
    | {
        readonly runId: RunId;
        readonly status: OrchestrationV2RunStatus;
        readonly startedAt: string | null;
      }
    | null
    | undefined,
  runs: ReadonlyArray<OrchestrationV2Run>,
): Suggestion | null {
  const run = announcedRun(latestRun ?? null, runs);
  const skippedUnseenRun =
    latestRun != null &&
    run?.runId !== latestRun.runId &&
    !runs.some(
      (candidate) =>
        candidate.id === latestRun.runId &&
        candidate.status === "cancelled" &&
        candidate.startedAt === null,
    );
  return suggestion &&
    !skippedUnseenRun &&
    run?.runId === suggestion.runId &&
    run.status === "completed"
    ? suggestion
    : null;
}

/**
 * The suggestion to insert when the user accepts it. The hint unmounts a render after typing
 * starts, so a late accept must not prepend the suggestion to a draft that has text.
 */
export function promptSuggestionToAccept(suggestion: string | null, draft: string): string | null {
  return draft.length === 0 ? suggestion : null;
}

/** Dismissal key per environment and run; run ids derive from thread ids, which can repeat across environments. */
const dismissKey = (environmentId: EnvironmentId, runId: RunId) => `${environmentId}\u0000${runId}`;

/**
 * The predicted prompt first, then the quick prompt; each until the user dismisses it for that run.
 * A working chat gets only the quick prompt: a prediction answers a finished turn.
 */
export function promptSuggestionToShow(input: {
  readonly environmentId: EnvironmentId;
  readonly predicted: { readonly runId: RunId; readonly text: string } | null;
  readonly running: boolean;
  readonly latestRunId: RunId | undefined;
  readonly quickPrompt: string;
  readonly dismissed: ReadonlySet<string>;
}): { readonly text: string; readonly key: string } | null {
  if (input.predicted !== null && !input.running) {
    const key = dismissKey(input.environmentId, input.predicted.runId);
    if (!input.dismissed.has(key)) return { text: input.predicted.text, key };
  }
  if (input.latestRunId === undefined || input.quickPrompt.trim().length === 0) return null;
  const key = `${dismissKey(input.environmentId, input.latestRunId)}\u0000quick`;
  return input.dismissed.has(key) ? null : { text: input.quickPrompt, key };
}
