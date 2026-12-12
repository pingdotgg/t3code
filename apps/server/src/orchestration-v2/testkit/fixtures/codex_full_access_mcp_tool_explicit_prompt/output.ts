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
  // The user set this tool to approval_mode "prompt", so Codex still asks under the server's
  // approve default, and their Cancel reaches Codex: the replay only continues on that answer.
  assertRuntimeRequestCounts(projection, { total: 1, resolved: 1 });
  assertRuntimeRequestKinds(projection, ["user_input"]);
  assertAllRuntimeRequestsResolved(projection);
  assert.deepEqual(
    projection.runtimeRequests.map((request) => request.answers),
    [{ "mcp_tool_call_approval_exec-0d48b589-6639-4c41-8bb3-4e93f737c9d0": "Cancel" }],
  );
  assertAssistantTextIncludes(projection, "user cancelled MCP tool call");
}
