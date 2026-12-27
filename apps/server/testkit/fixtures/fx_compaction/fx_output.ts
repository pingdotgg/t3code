import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  field,
  projectionFor,
} from "../shared.ts";
import { FX_COMPACTION_MARKER } from "./input.ts";

function promptText(frame: unknown): string {
  const prompt = field(field(frame, "params"), "prompt");
  return Array.isArray(prompt) ? prompt.map((block) => String(field(block, "text"))).join("") : "";
}

export function assertFxCompactionOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const outbound = transcript.entries.flatMap((entry) =>
    entry.type === "expect_outbound" ? [entry.frame] : [],
  );
  const prompts = outbound.filter((frame) => field(frame, "method") === "session/prompt");
  assert.lengthOf(prompts, 6);
  assert.equal(promptText(prompts[4]!), "/compact");

  assertBaseProjection({
    result,
    transcript,
    runCount: 6,
    runStatuses: ["completed", "completed", "completed", "completed", "completed", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assert.deepEqual(
    projection.turnItems
      .filter((item) => item.type === "compaction")
      .map((item) => [item.runId, item.status, item.title]),
    [[projection.runs[4]?.id ?? null, "completed", "Context compacted"]],
  );
  const recall = projection.turnItems
    .filter((item) => item.type === "assistant_message" && item.runId === projection.runs[5]?.id)
    .map((item) => (item.type === "assistant_message" ? item.text : ""))
    .join("");
  assert.include(recall, FX_COMPACTION_MARKER);
}
