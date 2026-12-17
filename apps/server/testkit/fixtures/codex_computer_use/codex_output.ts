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
  const approvals = projection.turnItems.filter((item) => item.type === "approval_request");
  assert.lengthOf(approvals, 1);
  assert.isTrue(approvals[0]?.options?.some((option) => option.decision === "acceptForSession"));
  assert.lengthOf(projection.runtimeRequests, 1);
  assert.deepInclude(projection.runtimeRequests[0], {
    kind: "mcp-elicitation",
    status: "resolved",
    decision: "acceptForSession",
  });
}
