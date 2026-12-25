import { reviewTurnDiffText } from "@t3tools/client-runtime/state/thread-repositories";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationGetTurnDiffResult } from "@t3tools/contracts/checkpointDiff";
import * as Effect from "effect/Effect";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { createReviewAnswers } from "./reviewAnswers";

const EMPTY_TURN_DIFFS = Object.freeze<Readonly<Record<number, string>>>({});

// The last answered diff of each single turn, keyed by its turn count, so review keeps showing
// turns it already loaded while the environment is disconnected and no turn query is mounted.
const lastTurnDiffs = createReviewAnswers({
  label: "mobile:review:turn-diffs",
  empty: EMPTY_TURN_DIFFS,
  chars: (diffs) => Object.values(diffs).reduce((total, diff) => total + diff.length, 0),
});

const threadKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
  JSON.stringify([environmentId, threadId]);

export function lastReviewTurnDiffsAtom(environmentId: EnvironmentId, threadId: ThreadId) {
  return lastTurnDiffs.answerAtom(threadKey(environmentId, threadId));
}

export const recordReviewTurnDiffAnswer = (
  target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly ignoreWhitespace?: boolean };
  },
  value: OrchestrationGetTurnDiffResult,
  registry: AtomRegistry.AtomRegistry,
) =>
  Effect.sync(() => {
    // Review shows one turn with whitespace changes; other ranges and whitespace-ignoring
    // reads are not what a review section displays.
    if (target.input.ignoreWhitespace === true || value.fromTurnCount !== value.toTurnCount - 1) {
      return;
    }
    const current = registry.get(lastReviewTurnDiffsAtom(target.environmentId, value.threadId));
    const diff = reviewTurnDiffText(value);
    lastTurnDiffs.record(
      registry,
      threadKey(target.environmentId, value.threadId),
      current[value.toTurnCount] === diff ? current : { ...current, [value.toTurnCount]: diff },
    );
  });
