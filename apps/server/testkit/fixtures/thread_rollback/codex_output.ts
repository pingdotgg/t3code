import { assert } from "@effect/vitest";
import type {
  OrchestrationV2TurnItem,
  ProviderReplayTranscript,
} from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertRunOrdinals,
  assertSemanticProjectionIntegrity,
  assertTurnItemTypeSequence,
  assertVisibleTurnItemTypeSequence,
  assertVisibleUserMessagesExclude,
  assertVisibleUserMessagesInclude,
  assertUserMessagesInclude,
  projectionFor,
  THREAD_ROLLBACK_AFTER_PROMPT,
  THREAD_ROLLBACK_FIRST_PROMPT,
  THREAD_ROLLBACK_SECOND_PROMPT,
} from "../shared.ts";

type TurnItemTypes = ReadonlyArray<OrchestrationV2TurnItem["type"]>;

export const ROLLBACK_TURN: TurnItemTypes = ["user_message", "assistant_message", "checkpoint"];
export const ROLLBACK_REASONING_TURN: TurnItemTypes = [
  "user_message",
  "reasoning",
  "assistant_message",
  "checkpoint",
];

/** Three turns, of which the second is rolled back. Each entry lists the items of one turn. */
export function assertThreadRollbackOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
  [first, rolledBack, last]: readonly [TurnItemTypes, TurnItemTypes, TurnItemTypes] = [
    ROLLBACK_TURN,
    ROLLBACK_TURN,
    ROLLBACK_TURN,
  ],
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 3,
    runStatuses: ["completed", "rolled_back", "completed"],
  });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertRunOrdinals(projection, [1, 2, 3]);
  assertTurnItemTypeSequence(projection, [...first, ...rolledBack, ...last]);
  assertVisibleTurnItemTypeSequence(projection, [...first, ...last]);
  assertUserMessagesInclude(projection, [
    THREAD_ROLLBACK_FIRST_PROMPT,
    THREAD_ROLLBACK_SECOND_PROMPT,
    THREAD_ROLLBACK_AFTER_PROMPT,
  ]);
  assertVisibleUserMessagesInclude(projection, [
    THREAD_ROLLBACK_FIRST_PROMPT,
    THREAD_ROLLBACK_AFTER_PROMPT,
  ]);
  assertVisibleUserMessagesExclude(projection, [THREAD_ROLLBACK_SECOND_PROMPT]);
  const recall = projection.turnItems.findLast((item) => item.type === "assistant_message");
  assert.include(recall?.text, "rollback fixture first turn complete");
  assert.notInclude(recall?.text, "second turn");
  assert.isAtLeast(projection.checkpoints.length, 2);
  assert.isTrue(
    projection.runs.some((run) => run.status === "rolled_back"),
    "rollback must be visible in run state",
  );
}
