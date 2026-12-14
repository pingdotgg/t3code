import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  projectionFor,
} from "../shared.ts";
import { PI_OUTPUT_LIMIT_RECOVERED_TEXT } from "./input.ts";

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

export function assertPiOutputLimitOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const outbound = transcript.entries.flatMap((entry) =>
    entry.type === "expect_outbound" ? [entry.frame] : [],
  );
  assert.isFalse(
    outbound.some((frame) =>
      ["switch_session", "new_session"].includes(String(field(frame, "type"))),
    ),
    "both runs must stay in the same Pi session",
  );
  const lengthStops = transcript.entries.flatMap((entry) => {
    if (entry.type !== "emit_inbound" || field(entry.frame, "type") !== "message_end") return [];
    const message = field(entry.frame, "message");
    return field(message, "stopReason") === "length" ? [message] : [];
  });
  assert.lengthOf(lengthStops, 1);
  const content = field(lengthStops[0], "content");
  assert.isFalse(
    Array.isArray(content) &&
      content.some(
        (part) => field(part, "type") === "text" && String(field(part, "text")).trim().length > 0,
      ),
    "the length-stopped message must carry no text",
  );

  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["failed", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assert.lengthOf(projection.providerThreads, 1, "both runs must share one Pi session");

  const [failedRun, recoveredRun] = projection.runs;
  const errorItem = projection.turnItems.find(
    (item) => item.runId === failedRun?.id && item.type === "error",
  );
  if (errorItem?.type !== "error") throw new Error("expected error item");
  assert.include(errorItem.failure.message, "output token limit");

  const recoveredTexts = projection.turnItems.flatMap((item) =>
    item.runId === recoveredRun?.id && item.type === "assistant_message" ? [item.text] : [],
  );
  assert.include(recoveredTexts.join("\n"), PI_OUTPUT_LIMIT_RECOVERED_TEXT);
}
