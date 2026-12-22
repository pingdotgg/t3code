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
  it("keeps a snoozed group at its earliest wake while restoring manual member order", () => {
    const group = { id: "g", name: "Group" };
    const early = "2026-04-10T13:00:00.000Z";
    const partition = partitionThreadList({
      threads: [
        { ...shell("early", early), group, activeOrderKey: "z" },
        { ...shell("other", "2026-04-11T13:00:00.000Z"), group: { id: "other", name: "Other" } },
        { ...shell("late", "2026-04-12T13:00:00.000Z"), group, activeOrderKey: "b" },
      ],
      now: "2026-04-10T12:00:00.000Z",
    });
    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual(["late", "early", "other"]);
    expect(partition.nextSnoozeWakeAt).toBe(early);
  });

  it.each([
    { workingShelfEnabled: true, sortActiveBySend: false },
    { workingShelfEnabled: false, sortActiveBySend: false },
    { workingShelfEnabled: false, sortActiveBySend: true },
  ])(
    "keeps Active member order across snooze with Working=$workingShelfEnabled and folders=$sortActiveBySend",
    ({ workingShelfEnabled, sortActiveBySend }) => {
      const group = { id: "g", name: "Group" };
      const threads = ["second", "first", "third"].map((id, index) => ({
        ...shell(id, "2026-04-11T13:00:00.000Z"),
        group,
        createdAt: ["2026-04-02", "2026-04-01", "2026-04-03"][index]!,
        ...(id === "third"
          ? { activeOrderKey: "z", activeOrderAt: "2026-04-05T00:00:00.000Z" }
          : {}),
      }));
      const input = {
        threads,
        workingShelfEnabled,
        sortActiveBySend,
        now: "2026-04-10T12:00:00.000Z",
      };
      const awake = partitionThreadList({
        ...input,
        threads: threads.map((thread) => ({ ...thread, snoozedUntil: null })),
      });
      expect(partitionThreadList(input).snoozedThreads.map((thread) => thread.id)).toEqual(
        awake.activeThreads.map((thread) => thread.id),
      );
    },
  );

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
});
