import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertTurnInterruptMidToolOutput } from "./shared_output.ts";

function frameType(frame: unknown): string | undefined {
  return typeof frame === "object" && frame !== null
    ? (Reflect.get(frame, "type") as string | undefined)
    : undefined;
}

function cursorUpdateType(frame: unknown): string | undefined {
  if (frameType(frame) !== "interaction.update") {
    return undefined;
  }
  const update = Reflect.get(frame as object, "update");
  return typeof update === "object" && update !== null
    ? (Reflect.get(update, "type") as string | undefined)
    : undefined;
}

export function assertTurnInterruptMidToolCursorOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const toolStartedIndex = transcript.entries.findIndex(
    (entry) =>
      entry.type === "emit_inbound" && cursorUpdateType(entry.frame) === "tool-call-started",
  );
  const cancelIndex = transcript.entries.findIndex(
    (entry) => entry.type === "expect_outbound" && frameType(entry.frame) === "run.cancel",
  );
  assert.isAtLeast(toolStartedIndex, 0);
  assert.isAbove(cancelIndex, toolStartedIndex);
  assertTurnInterruptMidToolOutput(result, transcript);
}
