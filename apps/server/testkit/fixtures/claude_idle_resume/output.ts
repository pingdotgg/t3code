import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  assistantTexts,
  projectionFor,
} from "../shared.ts";
import { CLAUDE_IDLE_RESUME_PROMPT_1, CLAUDE_IDLE_RESUME_PROMPT_2 } from "./input.ts";

export function assertClaudeIdleResumeOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["completed", "completed"],
  });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertUserMessagesInclude(projection, [CLAUDE_IDLE_RESUME_PROMPT_1, CLAUDE_IDLE_RESUME_PROMPT_2]);

  assert.deepEqual(assistantTexts(projection.turnItems), [
    "idle resume first turn complete",
    "idle resume second turn complete",
  ]);
  // This recording's Claude Code restarts a resumed process's ledger at zero; nothing is counted twice.
  assert.deepEqual(
    projection.providerTurns.map((turn) => [
      turn.turnTokenUsage?.outputTokens,
      turn.turnTokenUsage?.otherUsage,
    ]),
    [
      [7, { inputTokens: 0, outputTokens: 0 }],
      [7, { inputTokens: 0, outputTokens: 0 }],
    ],
  );
}
