import type { OrchestrationV2Run, RunId } from "@t3tools/contracts";

import type { EnvironmentThreadShell } from "./shell.ts";
import { announcedRun } from "./threadActivityAnnouncement.ts";

/**
 * The suggestion while the run that produced it is the thread's latest completed run. A message
 * promoted to Steer leaves its queued run cancelled before it started, still the latest run, so
 * the comparison skips to the last run that ran. Detail can lag the shell, so it skips only once
 * the runs include that cancelled run.
 */
export function offeredPromptSuggestion<Suggestion extends { readonly runId: RunId }>(
  suggestion: Suggestion | null | undefined,
  latestRun: EnvironmentThreadShell["latestRun"] | undefined,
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
 * Whether a native composer may show the suggestion in place of its placeholder. A client names
 * every state here, so none of them can show a follow-up over a draft, a request or running work.
 */
export function composerOffersPromptSuggestion(composer: {
  /** No text (whitespace counts as text: it hides the placeholder), attachment or review comment. */
  readonly empty: boolean;
  /** A run is active or queued, Stop or Resume shows, or a send is in flight. */
  readonly working: boolean;
  /** An approval or question owns the composer. */
  readonly requestOpen: boolean;
  readonly editingQueuedMessage: boolean;
  readonly dictating: boolean;
  /** After `/clear` the next session cannot see what the suggestion refers to. */
  readonly freshSessionArmed: boolean;
}): boolean {
  return (
    composer.empty &&
    !composer.working &&
    !composer.requestOpen &&
    !composer.editingQueuedMessage &&
    !composer.dictating &&
    !composer.freshSessionArmed
  );
}
