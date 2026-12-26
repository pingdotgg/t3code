import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertTurnInterruptMidToolOutput } from "./shared_output.ts";

function frameType(frame: unknown): string | undefined {
  return typeof frame === "object" && frame !== null && "type" in frame
    ? (frame as { readonly type?: string }).type
    : undefined;
}

function assistantHasToolUse(frame: unknown): boolean {
  if (frameType(frame) !== "assistant") {
    return false;
  }
  const message = (frame as { readonly message?: unknown }).message;
  const content =
    typeof message === "object" && message !== null && "content" in message
      ? (message as { readonly content?: unknown }).content
      : undefined;
  return (
    Array.isArray(content) &&
    content.some(
      (part) =>
        typeof part === "object" &&
        part !== null &&
        "type" in part &&
        (part as { readonly type?: string }).type === "tool_use",
    )
  );
}

function assertClaudeInterruptAfterToolUse(transcript: ProviderReplayTranscript) {
  const toolUseIndex = transcript.entries.findIndex(
    (entry) => entry.type === "emit_inbound" && assistantHasToolUse(entry.frame),
  );
  const interruptIndex = transcript.entries.findIndex(
    (entry) => entry.type === "expect_outbound" && frameType(entry.frame) === "query.interrupt",
  );
  assert.isAtLeast(toolUseIndex, 0, "Claude interrupt fixture must record a started tool use");
  assert.isAbove(
    interruptIndex,
    toolUseIndex,
    "Claude interrupt must be issued after the replayed tool use starts",
  );
}

export function assertTurnInterruptMidToolClaudeOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assert.equal(transcript.provider, "claudeAgent");
  assertClaudeInterruptAfterToolUse(transcript);
  assertTurnInterruptMidToolOutput(result, transcript);
}
