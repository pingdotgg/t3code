import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertReplayLabelPrefixCount,
  assertRuntimeRequestCounts,
  assertSemanticProjectionIntegrity,
  assertTurnItemTypes,
  assertUserMessagesInclude,
  assertVisibleTurnItemsMirrorLocalTurnItems,
  projectionFor,
  TOOL_CALL_WRITE_PROMPT,
} from "../shared.ts";

export function assertToolCallWorkspaceNeverClaudeOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assertTurnItemTypes(projection, ["user_message", "command_execution", "assistant_message"]);
  assert.equal(
    projection.turnItems.find((item) => item.type === "command_execution")?.description,
    "Write exact text to .codex-probe-write-action.txt",
  );
  assertUserMessagesInclude(projection, [TOOL_CALL_WRITE_PROMPT]);
  assertAssistantTextIncludes(projection, "codex app-server approval fixture");
  assertRuntimeRequestCounts(projection, { total: 0 });
  assert.equal(projection.turnItems.filter((item) => item.type === "approval_request").length, 0);
  assertReplayLabelPrefixCount(transcript, "permission.request:", 0);
  assertReplayLabelPrefixCount(transcript, "permission.response:", 0);
}
