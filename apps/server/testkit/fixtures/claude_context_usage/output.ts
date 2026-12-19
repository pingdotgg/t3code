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
    "**Context** · Claude Sonnet 4.6 · 29.8K of 200K used (14.9%) · auto-compacts at 167K",
  );
  assert.include(
    replies[0],
    [
      "```stacked-bar",
      "System prompt: 7366",
      "System tools (+21.6K on demand): 19055",
      "MCP tools (+1.31K on demand): 579",
      "MCP server instructions: 538",
      "Skills: 2220",
      "Messages: 8",
      "Free space: 137234 [empty]",
      "Autocompact buffer: 33000 [reserved]",
      "```",
    ].join("\n"),
  );
  assert.include(
    replies[0],
    "<summary>MCP tools · 8 · 1.89K</summary>\n\n<details>\n<summary>claude_ai_Claude_Docs · 8 · 1.89K</summary>",
  );
  assert.notInclude(replies[0], "## Context Usage");
}
