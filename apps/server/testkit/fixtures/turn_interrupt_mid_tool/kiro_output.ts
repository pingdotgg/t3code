import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { projectionFor } from "../shared.ts";
import { kiroFailedAfterCancel } from "../kiro_subagent_interrupt/output.ts";
import { assertTurnInterruptMidToolOutput } from "./shared_output.ts";

/** Tool call ids Kiro reported `in_progress` before T3's `session/cancel`. */
function kiroRunningBeforeCancel(transcript: ProviderReplayTranscript): Set<string> {
  const cancelIndex = transcript.entries.findIndex(
    (entry) => entry.type === "expect_outbound" && entry.label === "notification:session/cancel",
  );
  return new Set(
    transcript.entries.slice(0, Math.max(cancelIndex, 0)).flatMap((entry) => {
      if (entry.type !== "emit_inbound") return [];
      const update = Reflect.get(Object(Reflect.get(Object(entry.frame), "params")), "update");
      return Reflect.get(Object(update), "status") === "in_progress"
        ? [String(Reflect.get(Object(update), "toolCallId"))]
        : [];
    }),
  );
}

/** Stop reaches Kiro while its command runs; Kiro fails it and T3 shows it interrupted. */
export function assertTurnInterruptMidToolKiroOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const running = kiroRunningBeforeCancel(transcript);
  assert.isTrue(
    kiroFailedAfterCancel(transcript).some((id) => running.has(id)),
    "Kiro must fail, after the cancel, a command that was already running",
  );
  assertTurnInterruptMidToolOutput(result, transcript);
  const projection = projectionFor(result, transcript.scenario);
  assert.isFalse(projection.turnItems.some((item) => item.status === "failed"));
}
