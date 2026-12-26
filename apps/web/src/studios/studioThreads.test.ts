import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  collectClaimedStudioThreadKeys,
  resolveStudioSummaryStatus,
  resolveStudioThreadStatusLabel,
  selectVisibleStudioSidebarThreads,
  sortStudioSidebarThreads,
  type StudioThreadStatusInput,
} from "./studioThreads";

const ENV = EnvironmentId.make("env-local");
const STUDIO_ID = ProjectId.make("proj-studio");
const CODING_ID = ProjectId.make("proj-coding");
const MAIN_ID = ThreadId.make("thread-studio-main");
const PROVIDER_ID = ProviderInstanceId.make("provider-default");

function makeRuntime(
  status: NonNullable<EnvironmentThreadShell["runtime"]>["status"] = "completed",
): NonNullable<EnvironmentThreadShell["runtime"]> {
  return {
    status,
    activeRunId: null,
    providerInstanceId: PROVIDER_ID,
    providerName: null,
    lastError: null,
    updatedAt: "2026-12-18T00:00:00.000Z",
  };
}

type TestStudioThread = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "projectId" | "updatedAt" | "lineage"
> &
  StudioThreadStatusInput;

function makeThread(
  id: string,
  overrides: Partial<
    Pick<
      EnvironmentThreadShell,
      | "projectId"
      | "updatedAt"
      | "hasPendingApprovals"
      | "hasPendingUserInput"
      | "runtime"
      | "settledAt"
      | "lineage"
      | "latestRun"
      | "lastVisitedAt"
    >
  > = {},
): TestStudioThread {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    environmentId: ENV,
    projectId: overrides.projectId ?? STUDIO_ID,
    updatedAt: overrides.updatedAt ?? "2026-12-18T00:00:00.000Z",
    hasPendingApprovals: overrides.hasPendingApprovals ?? false,
    hasPendingUserInput: overrides.hasPendingUserInput ?? false,
    runtime: overrides.runtime === undefined ? makeRuntime("completed") : overrides.runtime,
    settledAt: overrides.settledAt ?? null,
    latestRun: overrides.latestRun ?? null,
    lastVisitedAt: overrides.lastVisitedAt ?? null,
    lineage: overrides.lineage ?? {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
  };
}

describe("studioThreads sidebar helpers", () => {
  it("claims Studio main chats, direct children, and cross-project delegated children", () => {
    const main = makeThread(MAIN_ID, { projectId: STUDIO_ID });
    const directChild = makeThread("thread-direct", { projectId: STUDIO_ID });
    const delegatedCodingChild = makeThread("thread-delegated", {
      projectId: CODING_ID,
      lineage: {
        rootThreadId: MAIN_ID,
        parentThreadId: MAIN_ID,
        relationshipToParent: "subagent",
      },
    });
    const nestedChildSubagent = makeThread("thread-child-subagent", {
      projectId: CODING_ID,
      lineage: {
        rootThreadId: directChild.id,
        parentThreadId: directChild.id,
        relationshipToParent: "subagent",
      },
    });
    const regularCodingThread = makeThread("thread-regular", { projectId: CODING_ID });

    const claimed = collectClaimedStudioThreadKeys(
      [{ environmentId: ENV, id: STUDIO_ID, studioMainThreadId: MAIN_ID }],
      [main, directChild, delegatedCodingChild, nestedChildSubagent, regularCodingThread],
    );

    expect(claimed).toEqual(
      [
        scopedThreadKey(scopeThreadRef(ENV, MAIN_ID)),
        scopedThreadKey(scopeThreadRef(ENV, directChild.id)),
        scopedThreadKey(scopeThreadRef(ENV, delegatedCodingChild.id)),
        scopedThreadKey(scopeThreadRef(ENV, nestedChildSubagent.id)),
      ].toSorted(),
    );
  });

  it("orders needs-you, active, and unseen completed/failed threads ahead of idle and resolved threads", () => {
    const resolved = makeThread("t-resolved", {
      updatedAt: "2026-12-18T05:00:00.000Z",
      settledAt: "2026-12-18T05:00:00.000Z",
    });
    const idleOld = makeThread("t-idle-old", { updatedAt: "2026-12-18T01:00:00.000Z" });
    const idleNew = makeThread("t-idle-new", { updatedAt: "2026-12-18T04:00:00.000Z" });
    const completedUnread = makeThread("t-completed-unread", {
      updatedAt: "2026-12-18T01:30:00.000Z",
      lastVisitedAt: "2026-12-18T01:00:00.000Z",
      latestRun: {
        runId: RunId.make("run-1"),
        status: "completed",
        requestedAt: "2026-12-18T01:10:00.000Z",
        startedAt: "2026-12-18T01:10:00.000Z",
        completedAt: "2026-12-18T01:30:00.000Z",
        assistantMessageId: null,
      },
    });
    const active = makeThread("t-active", {
      updatedAt: "2026-12-18T02:00:00.000Z",
      runtime: makeRuntime("running"),
    });
    const needsYou = makeThread("t-needs-you", {
      updatedAt: "2026-12-18T00:30:00.000Z",
      hasPendingUserInput: true,
    });

    const sorted = sortStudioSidebarThreads(
      [resolved, idleOld, idleNew, completedUnread, active, needsYou],
      (thread) => thread.lastVisitedAt,
    );
    expect(sorted.map((t) => t.id)).toEqual([
      "t-needs-you",
      "t-active",
      "t-completed-unread",
      "t-idle-new",
      "t-idle-old",
      "t-resolved",
    ]);
  });

  it("caps overflow while never hiding active, needs-you, unseen completed, or currently open threads", () => {
    const resolveVisitedAt = (thread: TestStudioThread) => thread.lastVisitedAt;
    const threads = sortStudioSidebarThreads(
      [
        makeThread("t-needs", {
          hasPendingApprovals: true,
          updatedAt: "2026-12-18T01:00:00.000Z",
        }),
        makeThread("t-active", {
          runtime: makeRuntime("running"),
          updatedAt: "2026-12-18T02:00:00.000Z",
        }),
        makeThread("t-done", {
          updatedAt: "2026-12-18T01:30:00.000Z",
          lastVisitedAt: "2026-12-18T01:00:00.000Z",
          latestRun: {
            runId: RunId.make("run-done"),
            status: "completed",
            requestedAt: "2026-12-18T01:10:00.000Z",
            startedAt: "2026-12-18T01:10:00.000Z",
            completedAt: "2026-12-18T01:30:00.000Z",
            assistantMessageId: null,
          },
        }),
        makeThread("t-idle-1", { updatedAt: "2026-12-18T06:00:00.000Z" }),
        makeThread("t-idle-2", { updatedAt: "2026-12-18T05:00:00.000Z" }),
        makeThread("t-resolved-open", {
          settledAt: "2026-12-18T03:00:00.000Z",
          updatedAt: "2026-12-18T03:00:00.000Z",
        }),
        makeThread("t-resolved-hidden", {
          settledAt: "2026-12-18T02:00:00.000Z",
          updatedAt: "2026-12-18T02:00:00.000Z",
        }),
      ],
      resolveVisitedAt,
    );

    const { visible, hiddenCount } = selectVisibleStudioSidebarThreads(threads, {
      expandedAll: false,
      activeThreadKey: scopedThreadKey(scopeThreadRef(ENV, ThreadId.make("t-resolved-open"))),
      defaultLimit: 4,
      resolveLastVisitedAt: resolveVisitedAt,
    });

    expect(visible.map((t) => t.id)).toEqual(["t-needs", "t-active", "t-done", "t-resolved-open"]);
    expect(hiddenCount).toBe(3);
  });

  it("resolves working, waiting, unseen completed, seen completed, and failed Studio statuses", () => {
    const working = makeThread("t-working", { runtime: makeRuntime("running") });
    const waiting = makeThread("t-waiting", { runtime: makeRuntime("idle") });
    const completed = makeThread("t-completed", {
      lastVisitedAt: "2026-12-18T01:00:00.000Z",
      latestRun: {
        runId: RunId.make("run-2"),
        status: "completed",
        requestedAt: "2026-12-18T01:10:00.000Z",
        startedAt: "2026-12-18T01:10:00.000Z",
        completedAt: "2026-12-18T01:20:00.000Z",
        assistantMessageId: null,
      },
    });
    const failed = makeThread("t-failed", {
      runtime: makeRuntime("failed"),
      lastVisitedAt: "2026-12-18T01:00:00.000Z",
      latestRun: {
        runId: RunId.make("run-3"),
        status: "failed",
        requestedAt: "2026-12-18T01:10:00.000Z",
        startedAt: "2026-12-18T01:10:00.000Z",
        completedAt: "2026-12-18T01:20:00.000Z",
        assistantMessageId: null,
      },
    });

    expect(resolveStudioThreadStatusLabel(working, null)?.kind).toBe("working");
    expect(resolveStudioThreadStatusLabel(waiting, null)?.kind).toBe("waiting");
    expect(resolveStudioThreadStatusLabel(completed, "2026-12-18T01:00:00.000Z")?.kind).toBe(
      "done",
    );
    expect(resolveStudioThreadStatusLabel(completed, "2026-12-18T01:25:00.000Z")).toBeNull();
    expect(resolveStudioThreadStatusLabel(failed, "2026-12-18T01:00:00.000Z")?.kind).toBe("failed");
    expect(resolveStudioThreadStatusLabel(failed, "2026-12-18T01:25:00.000Z")).toBeNull();

    const summaryWhileRunning = resolveStudioSummaryStatus(
      [completed, working],
      (thread) => thread.lastVisitedAt,
    );
    expect(summaryWhileRunning.topStatus?.kind).toBe("working");
    expect(summaryWhileRunning.activeCount).toBe(1);
    expect(summaryWhileRunning.completedCount).toBe(1);

    const summaryAfterFinished = resolveStudioSummaryStatus(
      [completed],
      (thread) => thread.lastVisitedAt,
    );
    expect(summaryAfterFinished.topStatus?.kind).toBe("done");
    expect(summaryAfterFinished.completedCount).toBe(1);
  });
});
