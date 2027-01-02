import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { deriveThreadListShelves, partitionThreadList } from "./threadList.ts";

function shell(
  id: string,
  snoozedUntil: string | null,
  snoozedAt: string | null = null,
): EnvironmentThreadShell {
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    snoozedUntil,
    snoozedAt,
  };
  return thread as EnvironmentThreadShell;
}

describe("partitionThreadList", () => {
  const now = "2026-04-10T12:00:00.000Z";
  const captain = (id: string) => ({ ...shell(id, null), captain: { promotedAt: now } });

  it("separates only active captains and keeps closed shelves searchable in display order", () => {
    const threads: EnvironmentThreadShell[] = [
      { ...captain("settled"), settledOverride: "settled", settledAt: now },
      { ...captain("snoozed"), snoozedUntil: "2026-04-12T00:00:00.000Z" },
      { ...captain("pinned"), pinnedAt: now },
      { ...captain("archived"), archivedAt: now },
      shell("idle", null),
      captain("captain"),
      shell("working", null),
    ];
    const input = {
      threads,
      now,
      workingShelfEnabled: true,
      isWorking: (thread: EnvironmentThreadShell) => thread.id !== "idle",
    };
    const partition = partitionThreadList({ ...input, captainsShelfEnabled: true });
    expect(partition.captainThreads.map((t) => t.id)).toEqual(["captain"]);
    expect(partition.activeThreads.map((t) => t.id)).toEqual(["idle"]);
    expect(partition.searchableThreads.map((t) => t.id)).toEqual([
      "pinned",
      "captain",
      "idle",
      "working",
      "snoozed",
      "settled",
    ]);
    const off = partitionThreadList(input);
    expect(off.captainThreads).toEqual([]);
    expect(off.activeThreads.map((t) => t.id)).toEqual(["captain", "idle"]);
    const folders = partitionThreadList({
      ...input,
      captainsShelfEnabled: true,
      sortActiveBySend: true,
    });
    expect(folders.captainThreads).toEqual([]);
    expect(folders.activeThreads).toEqual(off.activeThreads);
  });

  it("keeps mixed and pinned groups intact, and reveals the open captain when collapsed", () => {
    const mixed = { id: "mixed", name: "Mixed" };
    const pinned = { id: "pinned", name: "Pinned" };
    const team = { id: "team", name: "Team" };
    const partition = partitionThreadList({
      now,
      captainsShelfEnabled: true,
      threads: [
        { ...captain("mixed-captain"), group: mixed },
        { ...shell("member", null), group: mixed },
        { ...captain("follower"), group: pinned },
        { ...shell("pin", null), pinnedAt: now, group: pinned },
        { ...captain("a"), group: team },
        { ...captain("b"), group: team },
        captain("solo"),
      ],
    });
    expect(partition.captainThreads.map((t) => t.id)).toEqual(["a", "b", "solo"]);
    expect(partition.activeThreads.map((t) => t.id).sort()).toEqual(["member", "mixed-captain"]);
    expect(partition.pinnedThreads.map((t) => t.id).sort()).toEqual(["follower", "pin"]);
    const shelves = deriveThreadListShelves({
      ...partition,
      captainsShelfExpanded: false,
      workingShelfExpanded: false,
      snoozedShelfExpanded: false,
      settledShelfExpanded: false,
      workingRouteThreadKey: "env-a:b",
      parkedRouteThreadKey: null,
      settledLimit: 10,
    });
    expect(shelves.visibleCaptainThreads.map((t) => t.id)).toEqual(["b"]);
  });

  it("orders snoozed threads by wake time, missing or invalid wakes first, undated ties in input order", () => {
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

  it("orders equal wake times by most recently snoozed first", () => {
    const indefinitely = "9999-12-31T23:59:59.000Z";
    const partition = partitionThreadList({
      threads: [
        shell("forever-old", indefinitely, "2026-04-08T09:00:00.000Z"),
        shell("tie-old", "2026-04-11T09:00:00.000Z", "2026-04-09T09:00:00.000Z"),
        shell("forever-new", indefinitely, "2026-04-10T09:00:00.000Z"),
        shell("tie-unknown", "2026-04-11T09:00:00.000Z"),
        shell("tie-new", "2026-04-11T09:00:00.000Z", "2026-04-10T10:00:00.000Z"),
        shell("forever-mid", indefinitely, "2026-04-09T09:00:00.000Z"),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "tie-new",
      "tie-old",
      "tie-unknown",
      "forever-new",
      "forever-mid",
      "forever-old",
    ]);
  });
});
