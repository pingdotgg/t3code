import { assert } from "@effect/vitest";
import type {
  OrchestrationV2ThreadProjection,
  ProviderReplayTranscript,
} from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertRuntimeRequestCounts,
  assertSemanticProjectionIntegrity,
  assertTurnItemTypes,
  assertUserMessageInputIntents,
  assertUserMessagesInclude,
  assertVisibleTurnItemsMirrorLocalTurnItems,
  MESSAGE_STEERING_INITIAL_PROMPT,
  MESSAGE_STEERING_STEER_PROMPT,
  projectionFor,
} from "../shared.ts";

type Attempt = OrchestrationV2ThreadProjection["attempts"][number];
type ProviderTurn = OrchestrationV2ThreadProjection["providerTurns"][number];

function assertSteeredRun(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
  expected: {
    readonly attempts: ReadonlyArray<readonly [Attempt["reason"], Attempt["status"]]>;
    readonly providerTurns: ReadonlyArray<ProviderTurn["status"]>;
  },
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assertTurnItemTypes(projection, ["user_message", "assistant_message"]);
  assertRuntimeRequestCounts(projection, { total: 0 });
  assertUserMessagesInclude(projection, [
    MESSAGE_STEERING_INITIAL_PROMPT,
    MESSAGE_STEERING_STEER_PROMPT,
  ]);
  assertUserMessageInputIntents(projection, ["turn_start", "steer"]);
  assertAssistantTextIncludes(projection, "steering fixture observed");

  assert.deepEqual(
    projection.attempts.map((attempt) => [attempt.reason, attempt.status] as const),
    expected.attempts,
  );
  assert.deepEqual(
    projection.providerTurns.map((turn) => turn.status),
    expected.providerTurns,
  );
  assert.equal(projection.runs[0]?.activeAttemptId, projection.attempts.at(-1)?.id);
  assert.equal(projection.runs[0]?.rootNodeId, projection.attempts.at(-1)?.rootNodeId);
  assert.isFalse(
    projection.turnItems.some(
      (item) => item.type === "run_interrupt_request" || item.type === "run_interrupt_result",
    ),
    "steer supersede must not project run_interrupt_* items (those are hard Stop only)",
  );
}

/** The provider takes the steer into its running turn. */
export function assertNativeSteerOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertSteeredRun(result, transcript, {
    attempts: [["initial", "completed"]],
    providerTurns: ["completed"],
  });
}

/** The provider cannot steer a running turn, so the steer supersedes it with a new attempt. */
export function assertRestartSteerOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const { attempts } = projectionFor(result, transcript.scenario);
  assert.equal(attempts[0]?.supersededModelSelection?.instanceId, attempts[0]?.providerInstanceId);
  assertSteeredRun(result, transcript, {
    attempts: [
      ["initial", "superseded"],
      ["steering_restart", "completed"],
    ],
    providerTurns: ["interrupted", "completed"],
  });
}
