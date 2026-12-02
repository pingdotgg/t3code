import { describe, expect, it } from "@effect/vitest";

import { codexReplayRecordingOutputRecords } from "./codexReplayRecordingRecords.ts";

const machine = { home: "/home/scout", checkout: "/home/scout/t3code", hostname: "scout" };

describe("codexReplayRecordingOutputRecords", () => {
  it("keeps ordinary JSON keys that share names with Object.prototype members", () => {
    const structuredContent: unknown = JSON.parse(
      '{"constructor":"oak","toString":"elm","__proto__":"ash"}',
    );
    const mcpToolCallCompleted = (installationId: string, planType: string) => ({
      type: "emit_inbound",
      label: "item/completed",
      frame: {
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "mcpToolCall",
            id: "call-1",
            server: "trees",
            tool: "lookup",
            status: "completed",
            arguments: {},
            result: { content: [], structuredContent },
          },
          installationId,
          planType,
        },
      },
    });

    const records = codexReplayRecordingOutputRecords([mcpToolCallCompleted("real-id", "pro")], {
      workspace: "/tmp/project",
      machine,
    });

    expect(records.map((record) => JSON.stringify(record))).toEqual([
      JSON.stringify(mcpToolCallCompleted("00000000-0000-4000-8000-000000000000", "unknown")),
    ]);
  });
});
