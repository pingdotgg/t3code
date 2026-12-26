import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { deriveCatchUpQueue, summarizeCatchUpCounts } from "./catchUpModel";

function makeThread(
  overrides: Omit<Partial<EnvironmentThreadShell>, "id"> & {
    readonly id: string;
    readonly title: string;
  },
): EnvironmentThreadShell {
  return {
    environmentId: EnvironmentId.make("env-1"),
    projectId: ProjectId.make("proj-1"),
    branch: "main",
    worktreePath: null,
    latestRun: {
      runId: "run-1" as never,
      status: "completed",
      requestedAt: "2026-12-03T01:00:00.000Z",
      startedAt: "2026-12-03T01:00:05.000Z",
      completedAt: "2026-12-03T01:02:00.000Z",
      assistantMessageId: null,
    },
    runtime: null,
    latestUserMessageAt: "2026-12-03T01:00:00.000Z",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    goal: null,
    itemCount: 4,
    visibleItemCount: 4,
    createdAt: "2026-12-03T01:00:00.000Z",
    updatedAt: "2026-12-03T01:02:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    pullRequests: [],
    lastVisitedAt: "2026-12-03T00:30:00.000Z",
    deletedAt: null,
    ...overrides,
    id: ThreadId.make(overrides.id),
  } as unknown as EnvironmentThreadShell;
}

describe("catchUpModel", () => {
  it("prioritizes approvals and questions ahead of finished and failed threads", () => {
    const nowMs = Date.parse("2026-12-03T02:00:00.000Z");
    const queue = deriveCatchUpQueue({
      nowMs,
      projects: [
        {
          environmentId: EnvironmentId.make("env-1"),
          id: ProjectId.make("proj-1"),
          title: "Cue",
        } as never,
      ],
      threads: [
        makeThread({ id: "t-finished", title: "Finished refactor" }),
        makeThread({ id: "t-approval", title: "Needs bash", hasPendingApprovals: true }),
        makeThread({ id: "t-question", title: "Needs answer", hasPendingUserInput: true }),
        makeThread({
          id: "t-settled",
          title: "Already settled",
          settledAt: "2026-12-03T01:05:00.000Z",
        }),
        makeThread({
          id: "t-snoozed",
          title: "Snoozed",
          snoozedUntil: "2026-12-03T05:00:00.000Z",
        }),
        makeThread({
          id: "t-visited",
          title: "Already read",
          lastVisitedAt: "2026-12-03T01:30:00.000Z",
        }),
      ],
    });

    expect(queue.map((item) => [item.thread.id, item.reason])).toEqual([
      ["t-approval", "approval"],
      ["t-question", "question"],
      ["t-finished", "finished"],
    ]);
    expect(summarizeCatchUpCounts(queue)).toEqual({
      total: 3,
      needsInputCount: 2,
      finishedCount: 1,
    });
  });
});
