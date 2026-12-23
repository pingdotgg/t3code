import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertBaseProjection, projectionFor } from "../shared.ts";

export function assertCodexComputerUseOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assert.isEmpty(projection.runtimeRequests);
  assert.isFalse(projection.turnItems.some((item) => item.type === "approval_request"));
  const calls = projection.nodes.filter((node) => node.kind === "tool_call");
  assert.deepEqual(
    calls.map((node) => node.status),
    ["completed", "completed", "completed"],
  );
}
