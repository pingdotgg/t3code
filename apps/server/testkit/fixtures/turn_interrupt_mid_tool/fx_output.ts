import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertTurnInterruptMidToolOutput } from "./shared_output.ts";

function acpFrame(entry: ProviderReplayTranscript["entries"][number]) {
  return entry.type === "runtime_exit"
    ? undefined
    : (entry.frame as {
        readonly method?: string;
        readonly params?: { readonly update?: { sessionUpdate?: string; status?: string } };
      });
}

/** fx 0.0.15 answers Stop by failing the running command itself; T3 still shows it interrupted. */
export function assertTurnInterruptMidToolFxOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const cancelIndex = transcript.entries.findIndex(
    (entry) => entry.type === "expect_outbound" && acpFrame(entry)?.method === "session/cancel",
  );
  const failedAfterCancel = transcript.entries.findIndex(
    (entry, index) =>
      index > cancelIndex &&
      entry.type === "emit_inbound" &&
      acpFrame(entry)?.params?.update?.sessionUpdate === "tool_call_update" &&
      acpFrame(entry)?.params?.update?.status === "failed",
  );
  assert.isAtLeast(cancelIndex, 0);
  assert.isAbove(failedAfterCancel, cancelIndex, "fx fails the cut-off command after Stop");
  assertTurnInterruptMidToolOutput(result, transcript);
}
