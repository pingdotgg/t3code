import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { projectionFor } from "../shared.ts";

export function assertClaudeMissingConversationOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const projection = projectionFor(result, transcript.scenario);
  // A refusal buffered as an idle wake would add a third, continuation run.
  assert.deepEqual(
    projection.runs.map((run) => run.status),
    ["completed", "failed"],
  );
  assert.deepEqual(
    projection.turnItems.flatMap((item) => (item.type === "error" ? [item.failure.message] : [])),
    [
      "Claude Code could not find this conversation to resume. Send the message again to continue in a new Claude session with this thread's history.",
    ],
  );
}
