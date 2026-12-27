import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { projectionFor } from "../shared.ts";
import { assertTurnInterruptMidToolOutput } from "./shared_output.ts";

function protocolMethod(frame: unknown): string | undefined {
  return typeof frame === "object" && frame !== null && "method" in frame
    ? (frame as { readonly method?: string }).method
    : undefined;
}

function isCommandExecutionStartedFrame(frame: unknown): boolean {
  if (protocolMethod(frame) !== "item/started") {
    return false;
  }
  const params =
    typeof frame === "object" && frame !== null && "params" in frame
      ? (frame as { readonly params?: unknown }).params
      : undefined;
  const item =
    typeof params === "object" && params !== null && "item" in params
      ? (params as { readonly item?: unknown }).item
      : undefined;
  return (
    typeof item === "object" &&
    item !== null &&
    "type" in item &&
    (item as { readonly type?: string }).type === "commandExecution"
  );
}

function frameParams(frame: unknown): Record<string, unknown> | undefined {
  if (typeof frame !== "object" || frame === null || !("params" in frame)) {
    return undefined;
  }
  const params = (frame as { readonly params?: unknown }).params;
  return typeof params === "object" && params !== null
    ? (params as Record<string, unknown>)
    : undefined;
}

function assertCodexInterruptAfterCommandExecution(transcript: ProviderReplayTranscript) {
  const commandIndex = transcript.entries.findIndex(
    (entry) => entry.type === "emit_inbound" && isCommandExecutionStartedFrame(entry.frame),
  );
  const interruptIndex = transcript.entries.findIndex(
    (entry) => entry.type === "expect_outbound" && protocolMethod(entry.frame) === "turn/interrupt",
  );
  const completedIndex = transcript.entries.findIndex(
    (entry) => entry.type === "emit_inbound" && protocolMethod(entry.frame) === "turn/completed",
  );
  const terminateIndex = transcript.entries.findIndex(
    (entry) =>
      entry.type === "expect_outbound" &&
      protocolMethod(entry.frame) === "thread/backgroundTerminals/terminate",
  );
  assert.isAtLeast(commandIndex, 0, "Codex interrupt fixture must record command execution start");
  assert.isAbove(
    interruptIndex,
    commandIndex,
    "Codex interrupt must be issued after command execution starts in replay",
  );
  assert.isAtLeast(
    completedIndex,
    0,
    "Codex interrupt fixture must record the interrupted turn completing",
  );
  assert.isAtLeast(
    terminateIndex,
    0,
    "Codex interrupt fixture must record background terminal terminate",
  );
  assert.isAbove(
    terminateIndex,
    interruptIndex,
    "The adapter stops the still-running command after it interrupts the turn",
  );
  const commandEntry = transcript.entries[commandIndex];
  const commandParams =
    commandEntry?.type === "emit_inbound" ? frameParams(commandEntry.frame) : undefined;
  const commandItem = commandParams?.item as Record<string, unknown> | undefined;
  const terminateEntry = transcript.entries[terminateIndex];
  const terminateParams =
    terminateEntry?.type === "expect_outbound" ? frameParams(terminateEntry.frame) : undefined;
  assert.equal(terminateParams?.threadId, commandParams?.threadId);
  assert.equal(terminateParams?.processId, commandItem?.processId);
}

export function assertTurnInterruptMidToolCodexOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assert.equal(transcript.provider, "codex");
  assertCodexInterruptAfterCommandExecution(transcript);
  assertTurnInterruptMidToolOutput(result, transcript);

  const projection = projectionFor(result, transcript.scenario);
  const commandItem = projection.turnItems.find((item) => item.type === "command_execution");
  assert.isNotNull(commandItem?.completedAt);
  const runningCommands = projection.turnItems.filter(
    (item) => item.type === "command_execution" && item.status === "running",
  );
  assert.lengthOf(runningCommands, 0, "interrupted turn must not leave running command items");

  const toolNodes = projection.nodes.filter((node) => node.kind === "tool_call");
  for (const node of toolNodes) {
    assert.notEqual(node.status, "running", "interrupted turn tool nodes must be terminal");
    assert.isNotNull(node.completedAt);
  }
}
