import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TandemTask } from "@t3tools/contracts/desktopControl";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { tandemTaskMenu, tandemTaskMenuTarget, tandemTasksForThread } from "./tandemTasks.ts";

const pill = ThreadId.make("thread-pill");
const task = (id: string, status: TandemTask["status"], updatedAt: string): TandemTask => ({
  id,
  title: `Task ${id}`,
  status,
  revision: 1,
  threadIds: ["thread-worker"],
  prLinks: ["https://github.com/o/r/pull/7"],
  createdAt: updatedAt,
  updatedAt,
});

describe("tandemTasksForThread", () => {
  const snapshot = {
    tasks: [task("a", "open", "1"), task("b", "done", "2"), task("c", "waiting-on-user", "3")],
    total: 3,
    truncated: false,
    pillThreadId: pill,
  };

  it("lists open tasks, waiting ones first, on the pill's thread and nowhere else", () => {
    expect(tandemTasksForThread(snapshot, pill).map(({ id }) => id)).toEqual(["c", "a"]);
    expect(tandemTasksForThread(snapshot, ThreadId.make("other"))).toEqual([]);
    const { pillThreadId: _none, ...closed } = snapshot;
    expect(tandemTasksForThread(closed, pill)).toEqual([]);
  });

  it("gives phones each task's status, threads and pull requests to open", () => {
    const [entry] = tandemTaskMenu([snapshot.tasks[0]!], {
      m: mSource,
      threadTitle: () => "Fix the build",
    });
    expect(entry?.title).toBe("Open: Task a");
    expect(entry?.children.map(({ title }) => title)).toEqual([
      "Fix the build",
      "github.com/o/r/pull/7",
    ]);
    expect(entry?.children.map(({ id }) => tandemTaskMenuTarget(id))).toEqual([
      { type: "thread", value: "thread-worker" },
      { type: "pr", value: "https://github.com/o/r/pull/7" },
    ]);
  });
});
