import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertSemanticProjectionIntegrity, projectionFor } from "../shared.ts";
import { claudeCompactRuns } from "../claude_compact_after_peer_turn/output.ts";

export function assertClaudeCompactBetweenTurnsOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assert.deepEqual(
    claudeCompactRuns(projection).map(({ fromUser, status, compactions }) => ({
      fromUser,
      status,
      compactions,
    })),
    [
      { fromUser: true, status: "completed", compactions: [] },
      { fromUser: false, status: "completed", compactions: [[27445, 1192]] },
    ],
  );
}
