import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { groupCaptainThreads, selectCaptainConversation } from "./captain.ts";
import type { ThreadSubagentOverviewRow } from "./threadSubagents.ts";

const environmentId = EnvironmentId.make("here");
const row = (
  id: string,
  depth: number,
  status: ThreadSubagentOverviewRow["status"],
): ThreadSubagentOverviewRow => {
  const active = status === "running" || status === "pending" || status === "waiting";
  return {
    key: id,
    depth,
    parentThreadId: ThreadId.make("parent"),
    childThreadId: ThreadId.make(id),
    subagent: null,
    rawSubagent: null,
    childShell: null,
    workflowGroup: null,
    stopTarget: null,
    status,
    active,
    subtreeActive: active,
    childCount: 0,
    startedAt: null,
    completedAt: null,
    updatedAt: null,
    sortTimeMs: 0,
  };
};

describe("a captain's threads by group", () => {
  it("leaves out what its threads' subagents finished, and keeps those at work, failed or asking", () => {
    const groups = groupCaptainThreads(
      [
        row("own-done", 0, "completed"),
        row("old-done", 1, "completed"),
        row("old-idle", 1, "idle"),
        row("own-idle", 0, "idle"),
        row("nested-running", 1, "running"),
        row("nested-failed", 1, "failed"),
        row("nested-asking", 2, "idle"),
      ],
      [{ environmentId, id: ThreadId.make("nested-asking") }],
      environmentId,
    );
    expect(
      Object.fromEntries([...groups].map(([group, rows]) => [group, rows.map(({ key }) => key)])),
    ).toEqual({
      needsYou: ["nested-asking"],
      working: ["nested-running"],
      waiting: [],
      failed: ["nested-failed"],
      done: ["own-done"],
      stopped: ["own-idle"],
    });
  });
});

it("shows a captain's rendered pages and messages, and hides its other tool calls", () => {
  const threadId = ThreadId.make("captain");
  const at = DateTime.makeUnsafe("2027-01-02T12:00:00Z");
  const tool = (
    toolName: string,
    output: unknown,
    status: OrchestrationV2TurnItem["status"] = "completed",
  ): OrchestrationV2ProjectedTurnItem => {
    const id = TurnItemId.make(`${toolName}:${status}`);
    return {
      position: 0,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: id,
      item: {
        id,
        type: "dynamic_tool",
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status,
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        toolName: `mcp__t3-code__${toolName}`,
        input: {},
        output,
      },
    };
  };
  const page = { htmlRender: { attachmentId: "page", title: "Revenue", height: 240 } };
  const shown = selectCaptainConversation(
    [
      tool("t3_thread_list", { threads: [] }),
      tool("html_render", undefined, "failed"),
      tool("html_render", page),
      tool("message_user", { sentMessage: "Revenue is up." }),
    ],
    { promotedAt: "2027-01-02T11:00:00.000Z" },
  );
  expect(shown.map(({ sourceItemId }) => sourceItemId)).toEqual([
    "html_render:completed",
    "message_user:completed",
  ]);
});
