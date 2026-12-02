import type { AnytaskSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isTaskUnread,
  markTasksSeen,
  reconcileSeenState,
  type TaskboardSeenState,
} from "./taskboardUnread";

function makeTask(
  id: string,
  updatedAt: string,
  state: AnytaskSummary["state"] = "todo",
): AnytaskSummary {
  return {
    id,
    title: id,
    overview: null,
    state,
    projects: [],
    threadKey: null,
    status: null,
    ask: null,
    createdAt: "2026-11-29T10:00:00.000000Z",
    updatedAt,
    hasBody: false,
  };
}

const FRESH: TaskboardSeenState = { initialized: false, seenUpdatedAt: {} };

describe("taskboardUnread", () => {
  it("baselines the first ready snapshot so nothing starts unread", () => {
    const tasks = [makeTask("t-1", "a"), makeTask("t-2", "b", "blocked")];
    expect(tasks.some((task) => isTaskUnread(FRESH, task))).toBe(false);
    const seen = reconcileSeenState(FRESH, tasks, null);
    expect(seen).toEqual({ initialized: true, seenUpdatedAt: { "t-1": "a", "t-2": "b" } });
    expect(tasks.some((task) => isTaskUnread(seen, task))).toBe(false);
  });

  it("flags changed and new active tasks, keeps done tasks quiet, and clears on mark", () => {
    const seen = reconcileSeenState(FRESH, [makeTask("t-1", "a"), makeTask("t-9", "z")], null);
    const changed = makeTask("t-1", "a2");
    const added = makeTask("t-2", "b", "in_progress");
    const finished = makeTask("t-9", "z2", "done");
    expect(isTaskUnread(seen, changed)).toBe(true);
    expect(isTaskUnread(seen, added)).toBe(true);
    expect(isTaskUnread(seen, finished)).toBe(false);

    const marked = markTasksSeen(seen, [changed]);
    expect(isTaskUnread(marked, changed)).toBe(false);
    expect(isTaskUnread(marked, added)).toBe(true);
    // Marking an already-seen version is a no-op that callers can skip writing.
    expect(markTasksSeen(marked, [changed])).toBe(marked);

    const allRead = markTasksSeen(marked, [changed, added, finished]);
    expect([changed, added, finished].some((task) => isTaskUnread(allRead, task))).toBe(false);
  });

  it("keeps the open task seen as it updates and preserves entries absent from an older snapshot", () => {
    const seen = reconcileSeenState(FRESH, [makeTask("t-1", "a"), makeTask("t-2", "b")], null);
    const tasks = [makeTask("t-1", "a2"), makeTask("t-3", "c")];
    const next = reconcileSeenState(seen, tasks, "t-1");
    expect(next.seenUpdatedAt).toEqual({ "t-1": "a2", "t-2": "b" });
    expect(isTaskUnread(next, tasks[0]!)).toBe(false);
    expect(isTaskUnread(next, tasks[1]!)).toBe(true);
    // An unchanged board returns the same state object, so nothing is rewritten.
    expect(reconcileSeenState(next, tasks, "t-1")).toBe(next);
    expect(reconcileSeenState(next, tasks, null)).toBe(next);
  });

  it("preserves microsecond precision and never regresses a newer seen timestamp", () => {
    const first = makeTask("t-1", "2026-11-29T12:00:00.123100Z");
    const sameMsLater = makeTask("t-1", "2026-11-29T12:00:00.123900Z");
    const seenFirst = reconcileSeenState(FRESH, [first], null);
    expect(isTaskUnread(seenFirst, sameMsLater)).toBe(true);

    const seenLater = markTasksSeen(seenFirst, [sameMsLater]);
    expect(isTaskUnread(seenLater, first)).toBe(false);
    expect(markTasksSeen(seenLater, [first])).toBe(seenLater);
    expect(reconcileSeenState(seenLater, [first], "t-1")).toBe(seenLater);
  });
});
