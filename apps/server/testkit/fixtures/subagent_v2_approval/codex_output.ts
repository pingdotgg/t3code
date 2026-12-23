import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertChildApprovalShowsOnParent,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  projectionFor,
  SUBAGENT_V2_APPROVAL_PROMPT,
} from "../shared.ts";
import { SUBAGENT_APPROVAL_PENDING_SHELL_KEY } from "./input.ts";

/** Codex v2 children inherit approvals and request on their own native turns; surface requests under
 * the subagent on the parent because native child threads are hidden. */
export function assertSubagentV2ApprovalOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertUserMessagesInclude(projection, [SUBAGENT_V2_APPROVAL_PROMPT]);

  assert.lengthOf(projection.subagents, 1);
  const subagent = projection.subagents[0]!;
  assert.equal(subagent.origin, "provider_native");
  assert.equal(subagent.status, "completed");
  assert.equal(subagent.result, "Written.");
  assert.isNotNull(subagent.childThreadId);

  const child = result.projections.get(subagent.childThreadId!);
  assert.isDefined(child);
  assertChildApprovalShowsOnParent({
    result,
    projection,
    subagent,
    descendants: [child],
    prompt: "subagent-approval.txt",
    pendingShellKey: SUBAGENT_APPROVAL_PENDING_SHELL_KEY,
  });
  assert.equal(projection.runtimeRequests[0]?.decision, "accept");

  const command = child.turnItems.find((item) => item.type === "command_execution");
  assert.equal(command?.status, "completed");
  assertAssistantTextIncludes(child, "Written.");
}
