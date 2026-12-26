import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { createMemoizedSectionThreadSorters, partitionThreadList } from "./threadList.ts";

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

  it("memoizes inbox and standard active sorts across unrelated working/settled updates and invalidates on inboxReturnAt changes", () => {
    const sorters = createMemoizedSectionThreadSorters<EnvironmentThreadShell>();
    const activeA = {
      ...shell("active-a", null),
      activeOrderKey: "a0001",
      updatedAt: "2026-04-10T01:00:00.000Z",
    };
    const activeB = {
      ...shell("active-b", null),
      activeOrderKey: "a0002",
      updatedAt: "2026-04-10T02:00:00.000Z",
    };
    const working = {
      ...shell("working-1", null),
      status: "running",
      updatedAt: "2026-04-10T03:00:00.000Z",
    } as EnvironmentThreadShell;
    const isWorking = (t: EnvironmentThreadShell) => t.id === working.id;

    const firstReturnAt = () => undefined;
    const firstInbox = partitionThreadList({
      threads: [activeA, activeB, working],
      now: "2026-04-10T12:00:00.000Z",
      workingShelfEnabled: true,
      inboxReturnAt: firstReturnAt,
      sortSections: sorters,
      isWorking,
    });
    const secondInbox = partitionThreadList({
      threads: [activeA, activeB, { ...working, updatedAt: "2026-04-10T04:00:00.000Z" }],
      now: "2026-04-10T12:00:00.000Z",
      workingShelfEnabled: true,
      inboxReturnAt: firstReturnAt,
      sortSections: sorters,
      isWorking,
    });
    expect(secondInbox.activeThreads).toBe(firstInbox.activeThreads);

    // Changing inboxReturnAt recomputes the inbox sort order.
    const boostedInbox = partitionThreadList({
      threads: [activeA, activeB, working],
      now: "2026-04-10T12:00:00.000Z",
      workingShelfEnabled: true,
      inboxReturnAt: (thread) =>
        thread.id === activeB.id ? Date.parse("2026-04-11T00:00:00.000Z") : undefined,
      sortSections: sorters,
      isWorking,
    });
    expect(boostedInbox.activeThreads).not.toBe(firstInbox.activeThreads);
    expect(boostedInbox.activeThreads[0]?.id).toBe(activeB.id);

    // Standard mode also reuses active sort when an unrelated settled thread updates.
    const settled = {
      ...shell("settled-1", null),
      settledOverride: "settled",
      settledAt: "2026-04-10T01:00:00.000Z",
    } as EnvironmentThreadShell;
    const firstStd = partitionThreadList({
      threads: [activeA, activeB, settled],
      now: "2026-04-10T12:00:00.000Z",
      workingShelfEnabled: false,
      sortSections: sorters,
    });
    const secondStd = partitionThreadList({
      threads: [activeA, activeB, { ...settled, updatedAt: "2026-04-10T05:00:00.000Z" }],
      now: "2026-04-10T12:00:00.000Z",
      workingShelfEnabled: false,
      sortSections: sorters,
    });
    expect(secondStd.activeThreads).toBe(firstStd.activeThreads);
  });
});
