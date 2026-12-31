import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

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
  field,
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
  const command = projection.turnItems.find((item) => item.type === "command_execution");
  assert.isDefined(command);
  const tool = transcript.entries
    .flatMap<unknown>((entry) => {
      if (entry.type !== "emit_inbound") return [];
      const content = field(field(entry.frame, "message"), "content");
      return Array.isArray(content) ? content : [];
    })
    .find(
      (part) =>
        field(part, "type") === "tool_use" && field(part, "id") === command.nativeItemRef?.nativeId,
    );
  assert.isDefined(tool);
  const description = field(field(tool, "input"), "description");
  assert.equal(
    command.description,
    typeof description === "string" && description.trim() ? description : undefined,
  );
  assertUserMessagesInclude(projection, [TOOL_CALL_WRITE_PROMPT]);
  assertAssistantTextIncludes(projection, "codex app-server approval fixture");
  assertRuntimeRequestCounts(projection, { total: 0 });
  assert.equal(projection.turnItems.filter((item) => item.type === "approval_request").length, 0);
  assertReplayLabelPrefixCount(transcript, "permission.request:", 0);
  assertReplayLabelPrefixCount(transcript, "permission.response:", 0);
}
