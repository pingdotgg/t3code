import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { MESSAGE_STEERING_INITIAL_PROMPT, MESSAGE_STEERING_STEER_PROMPT } from "../shared.ts";
import { assertNativeSteerOutput } from "./shared_output.ts";

function frameField(frame: unknown, key: string): unknown {
  return typeof frame === "object" && frame !== null ? Reflect.get(frame, key) : undefined;
}

/** Pi queues prompt streamingBehavior "steer" into the running turn without interruption or a second turn. */
export function assertPiMessageSteeringOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const outbound = transcript.entries.flatMap((entry) =>
    entry.type === "expect_outbound" ? [entry.frame] : [],
  );
  const prompts = outbound.filter((frame) => frameField(frame, "type") === "prompt");
  assert.deepEqual(
    prompts.map((frame) => [frameField(frame, "message"), frameField(frame, "streamingBehavior")]),
    [
      [MESSAGE_STEERING_INITIAL_PROMPT, "steer"],
      [MESSAGE_STEERING_STEER_PROMPT, "steer"],
    ],
  );
  assert.isFalse(
    outbound.some((frame) => frameField(frame, "type") === "abort"),
    "steering must not abort the running Pi turn",
  );

  assertNativeSteerOutput(result, transcript);
}
