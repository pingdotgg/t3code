import { EnvironmentId, RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { botAgentGroup, botThreadAgent, parseBotTodoGroups, parseBotTodoRuns } from "./botWork.ts";
import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const todo = (id: string, status: string, parentId: string | null = null) => ({
  id,
  parentId,
  text: `text of ${id}`,
  status,
  dueAt: null,
});

describe("parseBotTodoGroups", () => {
  it("groups to-dos by their own status and keeps a child under a parent of the same group", () => {
    const groups = parseBotTodoGroups(
      JSON.stringify([
        todo("todo-a", "doing"),
        todo("todo-b", "waiting"),
        todo("todo-c", "done"),
        todo("todo-a-child", "open", "todo-a"),
        todo("todo-a-blocked", "waiting", "todo-a"),
        todo("todo-d", "cancelled"),
      ]),
    );
    expect(groups?.active.map((item) => [item.id, item.depth])).toEqual([
      ["todo-a", 0],
      ["todo-a-child", 1],
    ]);
    expect(groups?.waiting.map((item) => [item.id, item.depth])).toEqual([
      ["todo-a-blocked", 0],
      ["todo-b", 0],
    ]);
    expect(groups?.closed.map((item) => item.id)).toEqual(["todo-d", "todo-c"]);
  });

  it("reports contents it does not know as unreadable, never as an empty list", () => {
    expect(parseBotTodoGroups("")).toBeNull();
    expect(parseBotTodoGroups('{"items":[]}')).toBeNull();
    expect(parseBotTodoGroups(JSON.stringify([todo("todo-a", "blocked")]))).toBeNull();
    expect(parseBotTodoGroups("[]")).toEqual({ waiting: [], active: [], closed: [] });
  });
});

describe("parseBotTodoRuns", () => {
  it("reads a launched thread and a delegated task, and skips entries it cannot read", () => {
    expect(
      parseBotTodoRuns(
        JSON.stringify({
          key: "todo-a",
          runs: [
            { request: "todo-a", kind: "thread", id: "thread-1", child: "thread-1" },
            { request: "todo-a--2", kind: "task", id: "task-2", child: "thread-2" },
            { request: "todo-a--3", kind: "task", id: "task-3" },
            { request: "todo-a--4", kind: "task" },
            null,
          ],
        }),
      ),
    ).toEqual([
      { id: "thread-1", threadId: "thread-1" },
      { id: "task-2", threadId: "thread-2" },
      { id: "task-3", threadId: null },
    ]);
  });

  it("gives no runs for a missing or changed file", () => {
    expect(parseBotTodoRuns("")).toEqual([]);
    expect(parseBotTodoRuns("[]")).toEqual([]);
    expect(parseBotTodoRuns('{"runs":"none"}')).toEqual([]);
  });
});

describe("botAgentGroup", () => {
  it("puts a request or a failure before work, and an idle thread by its pull request", () => {
    const group = (
      status: Parameters<typeof botAgentGroup>[0]["status"],
      openPullRequest = false,
    ) => botAgentGroup({ status, openPullRequest });
    expect(group("approval", true)).toBe("needsYou");
    expect(group("failed")).toBe("needsYou");
    expect(group("working", true)).toBe("running");
    expect(group("ready", true)).toBe("mergeWaiting");
    expect(group("ready")).toBe("finished");
  });
});

describe("botThreadAgent", () => {
  const rateLimited =
    "API Error: Request rejected (429) · This request would exceed the rate limit.";
  // A launched thread whose first run failed and that the bot resumed with a message. The main
  // pane behind the bot pane records a visit as soon as the resumed run ends.
  const resumedThread = (status: "failed" | "completed", lastError: string | null) => {
    const endedAt = DateTime.makeUnsafe("2026-12-19T09:48:24.658Z");
    return presentThreadShell(EnvironmentId.make("environment-bot"), {
      ...v2ThreadShell,
      createdBy: "agent",
      creationSource: "mcp",
      latestRunId: RunId.make("run:thread:launched:ordinal:2"),
      status,
      latestRunRequestedAt: DateTime.makeUnsafe("2026-12-19T09:48:11.518Z"),
      latestRunStartedAt: DateTime.makeUnsafe("2026-12-19T09:48:11.678Z"),
      latestRunCompletedAt: endedAt,
      lastError,
      lastErrorClass: lastError === null ? null : "provider_error",
      updatedAt: DateTime.add(endedAt, { milliseconds: 11 }),
      lastVisitedAt: DateTime.add(endedAt, { milliseconds: 11 }),
    });
  };

  it("keeps a resumed run that failed again failed, even once the thread was shown", () => {
    expect(botThreadAgent(resumedThread("failed", rateLimited))).toEqual({
      status: "failed",
      group: "needsYou",
      failure: rateLimited,
    });
  });

  it("finishes a resumed run that succeeded, without the earlier failure's reason", () => {
    expect(botThreadAgent(resumedThread("completed", rateLimited))).toEqual({
      status: "ready",
      group: "finished",
      failure: null,
    });
  });
});
