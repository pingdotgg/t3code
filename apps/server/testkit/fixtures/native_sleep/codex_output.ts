import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";
import { deriveBlockedOnThreadWait } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertBaseProjection, projectionFor } from "../shared.ts";

export function assertNativeSleepOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  const sleeps = projection.turnItems.filter((item) => item.type === "dynamic_tool");
  assert.lengthOf(sleeps, 1);
  const sleep = sleeps[0]!;
  assert.equal(sleep.toolName, "clock.sleep");
  assert.deepEqual(sleep.input, { duration_ms: 1000 });
  assert.equal(sleep.status, "completed");

  const activeRun = { id: projection.runs[0]!.id, status: "running" } as const;
  const waiting = result.domainEvents.flatMap((event) =>
    event.type === "turn-item.updated" && event.payload.id === sleep.id
      ? [deriveBlockedOnThreadWait({ activeRun, turnItems: [event.payload] })]
      : [],
  );
  assert.deepEqual(waiting, [true, false]);
}
