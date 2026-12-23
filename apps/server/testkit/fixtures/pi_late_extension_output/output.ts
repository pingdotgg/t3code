import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  projectionFor,
} from "../shared.ts";

export function assertPiLateExtensionOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["completed", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  const notices = projection.turnItems.flatMap((item) =>
    item.type === "system_notice" ? [[item.runId, item.message, item.level]] : [],
  );
  assert.deepEqual(notices, [
    [projection.runs[0]?.id, "Late notice", "warning"],
    [projection.runs[1]?.id, "Late summary", "info"],
  ]);
}
