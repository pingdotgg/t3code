import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  OPENCODE_SUBAGENT_PROMPT,
  projectionFor,
} from "../shared.ts";

export function assertOpenCodeChildApprovalOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertUserMessagesInclude(projection, [OPENCODE_SUBAGENT_PROMPT]);
  assertAssistantTextIncludes(projection, "PARENT_OK");

  const approvalItems = projection.turnItems.filter((item) => item.type === "approval_request");
  assert.lengthOf(approvalItems, 1);
  const approval = approvalItems[0];
  assert.isDefined(approval);
  assert.equal(approval.status, "completed");
  assert.equal(approval.runId, projection.runs[0]?.id ?? null);

  const requests = projection.runtimeRequests;
  assert.lengthOf(requests, 1);
  assert.equal(requests[0]?.kind, "command");
  assert.equal(requests[0]?.status, "resolved");
  assert.equal(requests[0]?.decision, "accept");
  assert.equal(projection.nodes.find((node) => node.id === approval.nodeId)?.status, "completed");

  assert.lengthOf(projection.subagents, 1);
  assert.equal(projection.subagents[0]?.status, "completed");
  assert.include(projection.subagents[0]?.result ?? "", "CHILD_OK");
}
