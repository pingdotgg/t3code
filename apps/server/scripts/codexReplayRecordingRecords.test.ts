import { describe, expect, it } from "@effect/vitest";

import { codexReplayRecordingOutputRecords } from "./codexReplayRecordingRecords.ts";

const machine = { home: "/home/scout", checkout: "/home/scout/t3code", hostname: "scout" };

describe("codexReplayRecordingOutputRecords", () => {
  it("keeps ordinary JSON keys named like Object.prototype members", () => {
    const structuredContent: unknown = JSON.parse(
      '{"constructor":"oak","toString":"elm","__proto__":"ash"}',
    );
    const remoteControlStatus = (installationId: string) => ({
      type: "emit_inbound",
      frame: {
        method: "remoteControl/status/changed",
        params: { status: "disabled", serverName: "replay-host", installationId },
      },
    });
    const mcpToolCallCompleted = {
      type: "emit_inbound",
      frame: {
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          completedAtMs: 0,
          item: {
            type: "mcpToolCall",
            id: "call-1",
            server: "trees",
            tool: "lookup",
            status: "completed",
            arguments: {},
            result: { content: [], structuredContent },
          },
        },
      },
    };

    const records = codexReplayRecordingOutputRecords(
      [remoteControlStatus("real-installation-id"), mcpToolCallCompleted],
      { workspace: "/tmp/project", machine },
    );

    expect(records.map((record) => JSON.stringify(record))).toEqual([
      JSON.stringify(remoteControlStatus("00000000-0000-4000-8000-000000000000")),
      JSON.stringify(mcpToolCallCompleted),
    ]);
  });
});
