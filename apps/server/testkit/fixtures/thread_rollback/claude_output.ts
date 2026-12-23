import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { projectionFor } from "../shared.ts";
import {
  assertThreadRollbackOutput,
  ROLLBACK_REASONING_TURN,
  ROLLBACK_TURN,
} from "./codex_output.ts";

export function assertClaudeThreadRollbackOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertThreadRollbackOutput(result, transcript, [
    ROLLBACK_TURN,
    ROLLBACK_TURN,
    ROLLBACK_REASONING_TURN,
  ]);
  const projection = projectionFor(result, transcript.scenario);
  assert.equal(projection.providerThreads[0]?.nativeConversationHeadRef, null);
}
