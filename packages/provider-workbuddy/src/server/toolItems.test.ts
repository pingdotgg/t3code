import { ProviderThreadId, ProviderTurnId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "@effect/vitest";

import {
  extractWorkBuddyToolResultText,
  workBuddyToolProjectionKind,
  workBuddyToolTitle,
  workBuddyToolTurnItem,
} from "./toolItems.ts";

const timestamp = DateTime.makeUnsafe("2026-11-26T00:00:00.000Z");

describe("WorkBuddy tool items", () => {
  it("classifies builtin, search, edit, and MCP tools", () => {
    expect(workBuddyToolProjectionKind("Bash")).toBe("command_execution");
    expect(workBuddyToolProjectionKind("execute_command")).toBe("command_execution");
    expect(workBuddyToolProjectionKind("Edit")).toBe("file_change");
    expect(workBuddyToolProjectionKind("write_to_file")).toBe("file_change");
    expect(workBuddyToolProjectionKind("Grep")).toBe("file_search");
    expect(workBuddyToolProjectionKind("WebFetch")).toBe("web_search");
    expect(workBuddyToolProjectionKind("mcp__github__get_me")).toBe("dynamic_tool");
  });

  it("extracts result text and projects tool turn items", () => {
    expect(extractWorkBuddyToolResultText("plain output")).toBe("plain output");
    expect(
      extractWorkBuddyToolResultText([
        { type: "text", text: "line 1" },
        { type: "text", text: "line 2" },
      ]),
    ).toBe("line 1\nline 2");

    expect(workBuddyToolTitle("Bash", { description: "Run tests", command: "vp test" })).toEqual({
      title: "Run tests",
    });

    const commandItem = workBuddyToolTurnItem(
      {
        id: TurnItemId.make("item-1"),
        threadId: ThreadId.make("thread-1"),
        runId: RunId.make("run-1"),
        nodeId: null,
        providerThreadId: ProviderThreadId.make("pt-1"),
        providerTurnId: ProviderTurnId.make("turn-1"),
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: timestamp,
        completedAt: timestamp,
        updatedAt: timestamp,
      },
      {
        name: "Bash",
        input: { command: "git status" },
        output: "clean",
        exitCode: 0,
      },
    );
    expect(commandItem.type).toBe("command_execution");
    if (commandItem.type === "command_execution") {
      expect(commandItem.input).toBe("git status");
      expect(commandItem.output).toBe("clean");
      expect(commandItem.exitCode).toBe(0);
    }

    const mcpItem = workBuddyToolTurnItem(
      {
        id: TurnItemId.make("item-2"),
        threadId: ThreadId.make("thread-1"),
        runId: RunId.make("run-1"),
        nodeId: null,
        providerThreadId: ProviderThreadId.make("pt-1"),
        providerTurnId: ProviderTurnId.make("turn-1"),
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: null,
        startedAt: timestamp,
        completedAt: timestamp,
        updatedAt: timestamp,
      },
      {
        name: "mcp__github__get_me",
        input: {},
        output: "LauDongwei",
      },
    );
    expect(mcpItem.type).toBe("dynamic_tool");
  });
});
