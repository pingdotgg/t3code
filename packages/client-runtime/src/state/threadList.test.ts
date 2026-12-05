import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { partitionThreadList, type PartitionableThread } from "./threadList.ts";

function makeThread(id: string, createdAt: string, latestUserMessageAt: string) {
  return {
    activeOrderKey: null,
    archivedAt: null,
    createdAt,
    environmentId: EnvironmentId.make("env"),
    handoff: null,
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    id: ThreadId.make(id),
    interactionMode: "default",
    latestRun: null,
    latestUserAuthoredMessageAt: latestUserMessageAt,
    latestUserMessageAt,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    pendingGuestMessageCount: 0,
    pendingSubagentRequest: null,
    pendingUserInputAt: null,
    pinOrderKey: null,
    pinnedAt: null,
    projectId: ProjectId.make("project"),
    remoteWorking: false,
    runtime: null,
    settledAt: null,
    settledOverride: null,
    snoozedAt: null,
    snoozedUntil: null,
    unsettledAt: null,
    updatedAt: latestUserMessageAt,
  } satisfies PartitionableThread;
}

describe("partitionThreadList grouped (boring) mode", () => {
  const older = makeThread("older", "2026-03-09T10:00:00.000Z", "2026-03-09T12:00:00.000Z");
  const newer = makeThread("newer", "2026-03-09T11:00:00.000Z", "2026-03-09T11:00:00.000Z");
  const partition = (activeThreadSortOrder?: "created_at" | "updated_at") =>
    partitionThreadList({
      threads: [older, newer],
      now: "2026-03-09T13:00:00.000Z",
      sortActiveBySend: true,
      activeThreadSortOrder,
    }).activeThreads.map((thread) => thread.id);

  it("keeps creation order when sorting by Created, even after the older thread gets a message", () => {
    expect(partition("created_at")).toEqual(["newer", "older"]);
  });

  it("still lifts the latest message by default", () => {
    expect(partition()).toEqual(["older", "newer"]);
  });
});
