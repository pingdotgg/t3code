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
  SUBAGENT_V2_NESTED_APPROVAL_PROMPT,
} from "../shared.ts";
import { NESTED_SUBAGENT_APPROVAL_PENDING_SHELL_KEY } from "./input.ts";

export function assertSubagentV2NestedApprovalOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertUserMessagesInclude(projection, [SUBAGENT_V2_NESTED_APPROVAL_PROMPT]);

  assert.lengthOf(projection.subagents, 1);
  const child = projection.subagents[0]!;
  assert.equal(child.origin, "provider_native");
  assert.equal(child.status, "completed");
  assert.equal(child.result, "Written.");
  const childProjection = result.projections.get(child.childThreadId!);
  assert.isDefined(childProjection);
  assert.lengthOf(childProjection.subagents, 1);
  const grandchild = childProjection.subagents[0]!;
  assert.equal(grandchild.status, "completed");
  assert.equal(grandchild.result, "Written.");
  const grandchildProjection = result.projections.get(grandchild.childThreadId!);
  assert.isDefined(grandchildProjection);
  assert.equal(grandchildProjection.thread.lineage.parentThreadId, childProjection.thread.id);
  assert.equal(grandchildProjection.thread.lineage.rootThreadId, projection.thread.id);

  assertChildApprovalShowsOnParent({
    result,
    projection,
    subagent: child,
    descendants: [childProjection, grandchildProjection],
    prompt: "nested-approval.txt",
    pendingShellKey: NESTED_SUBAGENT_APPROVAL_PENDING_SHELL_KEY,
  });
  assert.equal(projection.runtimeRequests[0]?.decision, "accept");

  const command = grandchildProjection.turnItems.find((item) => item.type === "command_execution");
  assert.equal(command?.status, "completed");
  assertAssistantTextIncludes(grandchildProjection, "Written.");
}
