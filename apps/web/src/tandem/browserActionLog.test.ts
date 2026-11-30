import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import { describe, expect, it } from "vite-plus/test";

import { browserActionDetail, browserActionErrorText, browserActions } from "./browserActionLog";

const row = (item: Record<string, unknown>) =>
  ({
    item: { id: String(item.toolName), status: "completed", ...item },
  }) as unknown as ThreadStructureVisibleTurnItem;

describe("browserActions", () => {
  it("keeps preview tool calls from every provider's naming and drops the rest", () => {
    const actions = browserActions([
      row({
        type: "dynamic_tool",
        toolName: "mcp__t3-code__preview_navigate",
        input: { url: "http://localhost:5173" },
      }),
      row({
        type: "dynamic_tool",
        toolName: "t3-code.preview_act",
        input: { action: "click", locator: "role=button[name=Save]" },
      }),
      row({ type: "dynamic_tool", toolName: "mcp__t3-code__board_list", input: {} }),
      row({ type: "dynamic_tool", toolName: "mcp__other__preview_navigate", input: {} }),
      row({ type: "command_execution", toolName: "preview_navigate" }),
    ]);
    expect(actions.map((action) => action.detail)).toEqual([
      "http://localhost:5173",
      "role=button[name=Save]",
    ]);
  });

  it("marks a call failed when its status or its output says so", () => {
    const [byStatus, byOutput, running] = browserActions([
      row({ type: "dynamic_tool", toolName: "mcp__t3-code__preview_open", status: "failed" }),
      row({
        type: "dynamic_tool",
        toolName: "mcp__t3-code__preview_open",
        output: { isError: true },
      }),
      row({ type: "dynamic_tool", toolName: "mcp__t3-code__preview_open", status: "running" }),
    ]);
    expect([byStatus!.status, byOutput!.status, running!.status]).toEqual([
      "failed",
      "failed",
      "inProgress",
    ]);
  });
});

describe("browserActionDetail", () => {
  it("names what each action targeted", () => {
    expect(browserActionDetail({ target: { kind: "environment-port", port: 3000 } })).toBe(
      "localhost:3000",
    );
    expect(browserActionDetail({ action: "type", text: "hello", locator: "#q" })).toBe(
      '"hello" → #q',
    );
    expect(browserActionDetail({ action: "press", key: "Enter" })).toBe("Enter");
    expect(browserActionDetail({ action: "click", x: 10.4, y: 20.6 })).toBe("(10, 21)");
    expect(browserActionDetail({ action: "scroll", deltaY: 400 })).toBe("Δ 0, 400");
    expect(browserActionDetail({ width: 390, height: 844 })).toBe("390×844");
    expect(browserActionDetail(null)).toBeNull();
  });

  it("clips long values to one line", () => {
    const detail = browserActionDetail({ expression: `a\n${"x".repeat(400)}` })!;
    expect(detail.length).toBe(140);
    expect(detail).not.toContain("\n");
  });
});

describe("browserActionErrorText", () => {
  it("unwraps the message from an MCP result and passes plain text through", () => {
    expect(browserActionErrorText(JSON.stringify({ content: "Error: timed out", _meta: {} }))).toBe(
      "Error: timed out",
    );
    expect(
      browserActionErrorText(
        JSON.stringify({ content: [{ type: "text", text: "Error: no tab" }] }),
      ),
    ).toBe("Error: no tab");
    expect(browserActionErrorText("plain failure")).toBe("plain failure");
  });
});
