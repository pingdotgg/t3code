import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertTurnItemTypeSequence,
  assertUserMessagesInclude,
  assertVisibleTurnItemsMirrorLocalTurnItems,
  OPENCODE2_SIMPLE_PROMPT,
  projectionFor,
} from "../shared.ts";

export function assertOpenCode2SimpleOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assertTurnItemTypeSequence(projection, [
    "user_message",
    "reasoning",
    "assistant_message",
    "checkpoint",
  ]);
  assertUserMessagesInclude(projection, [OPENCODE2_SIMPLE_PROMPT]);
  assertAssistantTextIncludes(projection, "391 is not prime: it's the product 17 × 23.");

  const reasoning = projection.turnItems.find((item) => item.type === "reasoning");
  assert.include(reasoning?.type === "reasoning" ? reasoning.text : "", "17×23 = 391");

  const [providerTurn] = projection.providerTurns;
  assert.equal(providerTurn?.status, "completed");
  assert.equal(providerTurn?.model, "opencode/space-bunny-free");
  assert.deepInclude(providerTurn?.turnTokenUsage, {
    usageStatus: "complete",
    inputTokens: 8701 + 489,
    cachedInputTokens: 489,
    outputTokens: 113 + 147,
    reasoningTokens: 147,
    models: ["opencode/space-bunny-free"],
  });
  assert.deepInclude(providerTurn?.tokenUsage, {
    usedTokens: 8701 + 489 + 113,
    maxTokens: 524288,
  });
}
