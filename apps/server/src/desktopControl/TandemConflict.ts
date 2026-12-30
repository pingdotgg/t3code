import type { TandemBubble } from "@t3tools/contracts/tandemSession";
import * as Effect from "effect/Effect";

import type * as DecisionEngine from "../bots/DecisionEngine.ts";

/** TruSphere logs and rate-limits Tandem's own questions under this. */
const DECISION_LABEL = "tandem";

/**
 * TruSphere's decision engine says whether new words conflict with a bubble. No conflict makes a
 * steer an addition; with no answer the orchestrator's own choice stands.
 */
export const judge = Effect.fn("TandemConflict.judge")(function* (
  engine: DecisionEngine.DecisionEngine["Service"],
  bubble: TandemBubble,
  newWords: string,
) {
  const conflict = yield* engine
    .decide({
      label: DECISION_LABEL,
      state: { goal: bubble.goal, findings: bubble.findings, newWords },
      questions: [
        {
          key: "conflict",
          type: "choice",
          prompt:
            "An assistant is working on `goal`. The person now says `newWords`. Does it have to stop what it is doing?",
          choices: {
            conflict: "The new words contradict the goal, so work on it as it stands is wrong.",
            addition: "The new words add to or narrow the goal, so the work so far still counts.",
          },
        },
      ],
    })
    .pipe(
      Effect.map(({ answers, requestMs }) => ({ answer: answers["conflict"], requestMs })),
      Effect.catch((error) =>
        Effect.logInfo("tandem.conflict", { code: error.code }).pipe(Effect.as(undefined)),
      ),
    );
  if (conflict === undefined) return undefined;
  const choice = conflict.answer?.type === "choice" ? conflict.answer.choice : undefined;
  yield* Effect.logInfo("tandem.conflict", {
    bubbleId: bubble.id,
    choice,
    requestMs: conflict.requestMs,
  });
  return choice;
});
