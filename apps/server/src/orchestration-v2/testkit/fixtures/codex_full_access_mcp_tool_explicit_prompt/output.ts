import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAllRuntimeRequestsResolved,
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertRuntimeRequestCounts,
  assertRuntimeRequestKinds,
  assertSemanticProjectionIntegrity,
  projectionFor,
} from "../shared.ts";

export function assertCodexFullAccessMcpToolExplicitPromptOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  // The user set this tool to approval_mode "prompt", so Full access leaves the ask to them, and
  // their Cancel reaches Codex: the replay only continues once the adapter sends that answer.
  assertRuntimeRequestCounts(projection, { total: 1, resolved: 1 });
  assertRuntimeRequestKinds(projection, ["user_input"]);
  assertAllRuntimeRequestsResolved(projection);
  assert.deepEqual(
    projection.runtimeRequests.map((request) => request.answers),
    [{ "mcp_tool_call_approval_exec-c7a1c0d3-3b5a-4d52-85cb-2ea00dee01d6": "Cancel" }],
  );
  assertAssistantTextIncludes(projection, "user cancelled MCP tool call");
}
