import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { partitionThreadList } from "./threadList.ts";

function shell(id: string, snoozedUntil: string | null): EnvironmentThreadShell {
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    snoozedUntil,
  };
  return thread as EnvironmentThreadShell;
}

describe("partitionThreadList", () => {
  it("orders snoozed threads by wake time, missing or invalid wakes first, ties in input order", () => {
    const partition = partitionThreadList({
      threads: [
        shell("late", "2026-04-12T09:00:00.000Z"),
        shell("tie-a", "2026-04-11T09:00:00.000Z"),
        shell("invalid", "not a date"),
        shell("early", "2026-04-10T13:00:00.000Z"),
        shell("tie-b", "2026-04-11T09:00:00.000Z"),
        shell("missing", null),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "invalid",
      "missing",
      "early",
      "tie-a",
      "tie-b",
      "late",
    ]);
  });

  it("keeps a moved thread's copy out of Active while its destination is unreachable", () => {
    // The destination lists nothing here, so the continuation's settle and archive are unknown.
    const copy: EnvironmentThreadShell = {
      ...shell("thread-left-behind", null),
      settledOverride: null,
      handoff: {
        state: "departed",
        handoffId: "handoff-1",
        environmentId: EnvironmentId.make("env-unreachable"),
        label: "There",
        threadId: ThreadId.make("thread-continues"),
      },
    };
    const partition = partitionThreadList({
      threads: [copy, shell("thread-here", null)],
      now: "2026-04-10T12:00:00.000Z",
    });

    expect(partition.activeThreads.map((thread) => thread.id)).toEqual(["thread-here"]);
    expect(partition.settledThreads).toEqual([copy]);

    const unsettled = { ...copy, settledOverride: "active" as const };
    const pinned = { ...copy, pinnedAt: "2026-04-10T11:00:00.000Z" };
    const kept = partitionThreadList({
      threads: [unsettled, { ...pinned, id: ThreadId.make("thread-pinned") }],
      now: "2026-04-10T12:00:00.000Z",
    });
    expect(kept.activeThreads).toEqual([unsettled]);
    expect(kept.pinnedThreads.map((thread) => thread.id)).toEqual(["thread-pinned"]);
    expect(kept.settledThreads).toEqual([]);
  });
});
