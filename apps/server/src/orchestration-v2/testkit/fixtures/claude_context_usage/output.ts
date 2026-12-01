import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  projectionFor,
} from "../shared.ts";

export function assertClaudeContextUsageOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  const replies = projection.turnItems.flatMap((item) =>
    item.type === "assistant_message" ? [item.text] : [],
  );
  // The twin replaces the CLI's Markdown tables, which no longer reach the thread.
  assert.lengthOf(replies, 1);
  assert.include(
    replies[0],
    "**Context** · Claude Haiku 5.5 · 32K of 200K used (16%) · auto-compacts at 167K",
  );
  assert.include(
    replies[0],
    [
      "```stacked-bar",
      "System prompt: 6000",
      "MCP tools (+4K on demand): 2000",
      "Messages: 24000",
      "Free space: 135000 [empty]",
      "Autocompact buffer: 33000 [reserved]",
      "```",
    ].join("\n"),
  );
  assert.include(replies[0], "<summary>MCP tools · 2 · 6K</summary>");
  assert.notInclude(replies[0], "## Context Usage");
}
