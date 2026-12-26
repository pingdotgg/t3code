import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { normalizeTerminalOutput, terminalOutputPlainText } from "@t3tools/shared/terminalOutput";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";

import { makeDynamicToolItem, makeTurnItem } from "../../testkit/PersistenceFixtures.ts";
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

  it("keeps command output concealed or shown across the cut as it was before it", () => {
    const shown = (output: string) => {
      const item = makeTurnItem(
        ThreadId.make("thread"),
        TurnItemId.make("item"),
        DateTime.makeUnsafe(0),
        { type: "command_execution", input: "run", output },
      );
      const capped = capToolItemForStorage(item);
      expect(capToolItemForStorage(capped)).toBe(capped);
      const stored = capped.type === "command_execution" ? (capped.output ?? "") : "";
      return terminalOutputPlainText(normalizeTerminalOutput(stored).text);
    };
    // The cut ends inside SECRET and drops the escape that reveals the rest.
    const revealed = shown(
      `${"a".repeat(65_496)}\u001b[8mSECRET\u001b[28m${"y".repeat(70_000)}PASS`,
    );
    expect(revealed).toMatch(/characters removed\]\ny+PASS$/u);
    expect(revealed).not.toContain("SECRET");
    // The cut drops the escape that conceals SECRET.
    const concealed = shown(
      `${"a".repeat(70_000)}\u001b[8m${"x".repeat(70_000)}SECRET\u001b[28mOK`,
    );
    expect(concealed).toMatch(/ OK$/u);
    expect(concealed).not.toContain("SECRET");
    // The kept end starts inside the escape that conceals SECRET.
    const split = shown(`${"a".repeat(70_000)}\u001b[8m${"x".repeat(65_489)}SECRET\u001b[28mOK`);
    expect(split).toMatch(/characters removed\]\n +OK$/u);
  });

  it("keeps a long thread read parseable, because its row shows that thread's title", () => {
    const text = JSON.stringify({
      thread: { threadId: "thread:read", title: "Read" },
      items: ["x".repeat(120_000)],
    });
    const item = tool({}, [{ type: "text", text }]);
    expect(capToolItemForStorage(item)).toBe(item);
    expect(
      compactDynamicToolOutput([{ type: "text", text }], "t3_thread_read")?.thread?.title,
    ).toBe("Read");
  });

  it("leaves an MCP app's call whole, because its frame receives it", () => {
    const item = tool({ html: "x".repeat(200_000) }, { t3McpApp: {}, result: "x".repeat(200_000) });
    expect(capToolItemForStorage(item)).toBe(item);
  });
});
