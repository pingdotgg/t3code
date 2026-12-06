import { describe, expect, it } from "@effect/vitest";
import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { workRowOutputText } from "./workRowOutput.ts";

function commandItem(output: string): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make("command"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-09-08T00:00:00.000Z"),
    type: "command_execution",
    input: "build",
    output,
  };
}

describe("workRowOutputText", () => {
  it("shows the screen a saved status redraw left, not its raw bytes", () => {
    expect(workRowOutputText(commandItem("build\tFAILED\r\u001b[9GOK\u001b[K"))).toBe("build   OK");
  });
});
