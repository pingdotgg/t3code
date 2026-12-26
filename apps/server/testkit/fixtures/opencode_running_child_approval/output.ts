import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertChildApprovalShowsOnParent,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  OPENCODE_SUBAGENT_PROMPT,
  projectionFor,
} from "../shared.ts";
import { OPENCODE_RUNNING_CHILD_APPROVAL_PENDING_SHELL_KEY } from "./input.ts";

export function assertOpenCodeRunningChildApprovalOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertUserMessagesInclude(projection, [OPENCODE_SUBAGENT_PROMPT]);
  assertAssistantTextIncludes(projection, "PARENT_OK");

  assert.lengthOf(projection.subagents, 1);
  const subagent = projection.subagents[0]!;
  assert.equal(subagent.status, "completed");
  assert.include(subagent.result ?? "", "CHILD_OK");
  const child = result.projections.get(subagent.childThreadId!);
  assert.isDefined(child);

  assertChildApprovalShowsOnParent({
    result,
    projection,
    subagent,
    descendants: [child],
    prompt: "running-child.txt",
    pendingShellKey: OPENCODE_RUNNING_CHILD_APPROVAL_PENDING_SHELL_KEY,
  });

  const command = child.turnItems.find((item) => item.type === "command_execution");
  assert.equal(command?.status, "completed");
  assertAssistantTextIncludes(child, "CHILD_OK");
}
