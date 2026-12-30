import { ThreadId, TurnItemId } from "@dume/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@dume/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { compactDynamicToolOutput } from "@dume/shared/toolOutput";

import { makeDynamicToolItem } from "../../testkit/PersistenceFixtures.ts";
import { capToolItemForStorage } from "./toolItemStorage.ts";

const tool = (input: unknown, output: unknown): OrchestrationV2TurnItem =>
  makeDynamicToolItem(ThreadId.make("thread"), TurnItemId.make("item"), DateTime.makeUnsafe(0), {
    input,
    output,
  });

describe("capToolItemForStorage", () => {
  it("cuts long text from the middle and keeps the value's shape and images", () => {
    const image = { type: "image", mimeType: "image/png", data: "A".repeat(200_000) };
    const text = `start ${"x".repeat(200_000)} end`;
    const capped = capToolItemForStorage(
      tool({ content: text, path: "a.ts" }, { content: [{ type: "text", text }, image] }),
    );
    expect(capped).toMatchObject({
      input: { content: expect.stringMatching(/^start x[^]*x end$/), path: "a.ts" },
      output: { content: [{ type: "text", text: expect.stringContaining("removed") }, image] },
    });
    // Every later update of the item passes through here again.
    expect(capToolItemForStorage(capped)).toBe(capped);
    expect(JSON.stringify({ ...capped, output: null }).length).toBeLessThan(140_000);
  });

  it("keeps a long thread read parseable, because its row shows that thread's title", () => {
    const text = JSON.stringify({
      thread: { threadId: "thread:read", title: "Read" },
      items: ["x".repeat(120_000)],
    });
    const item = tool({}, [{ type: "text", text }]);
    expect(capToolItemForStorage(item)).toBe(item);
    expect(
      compactDynamicToolOutput([{ type: "text", text }], "dume_thread_read")?.thread?.title,
    ).toBe("Read");
  });

  it("leaves an MCP app's call whole, because its frame receives it", () => {
    const item = tool(
      { html: "x".repeat(200_000) },
      { dumeMcpApp: {}, result: "x".repeat(200_000) },
    );
    expect(capToolItemForStorage(item)).toBe(item);
  });
});
