import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertRuntimeRequestCounts,
  assertSemanticProjectionIntegrity,
  projectionFor,
} from "../shared.ts";

/** The classifier blocks the write without asking T3: the run completes but needs the user. */
export function assertClaudeAutoModeDeniedOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertRuntimeRequestCounts(projection, { total: 0, resolved: 0 });
  assert.deepEqual(
    projection.turnItems.flatMap((item) => (item.type === "system_notice" ? [item.message] : [])),
    ["Claude Code blocked Write: Writes outside the task."],
  );
  assert.deepEqual(
    result.shellSnapshot.threads.map((thread) => thread.latestRunPermissionDenied),
    [true],
  );
}
