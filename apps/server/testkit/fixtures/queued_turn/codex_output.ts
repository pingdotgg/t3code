import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertMultiTurnOutput } from "../multi_turn/codex_output.ts";
import { assertUserMessageInputIntents, projectionFor } from "../shared.ts";

export function assertQueuedTurnOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertMultiTurnOutput(result, transcript);

  const projection = projectionFor(result, transcript.scenario);
  assertUserMessageInputIntents(projection, ["turn_start", "queued_turn"]);
  const run2Events = result.domainEvents
    .filter((event) => event.type === "run.created" || event.type === "run.updated")
    .filter((event) => event.runId === projection.runs[1]?.id);
  assert.equal(run2Events[0]?.type, "run.created");
  assert.equal(run2Events[0]?.payload.status, "queued");
  assert.isTrue(run2Events.some((event) => event.payload.status === "running"));
}
