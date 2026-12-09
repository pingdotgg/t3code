import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture, type ThreadFixtureOverrides } from "../../test-fixtures";
import type { SidebarThreadSummary } from "../../types";
import { countNeedsYou, filterNeedsYou, isNeedsYouThread } from "./needsYou.logic";

const COMPLETED_AT = "2026-03-09T10:05:00.000Z";

function runtime(
  status: "running" | "failed",
  lastErrorClass?: "usage_limit",
): NonNullable<SidebarThreadSummary["runtime"]> {
  return {
    status,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: status === "failed" ? "Provider turn failed." : null,
    ...(lastErrorClass ? { lastErrorClass } : {}),
    updatedAt: COMPLETED_AT,
  } as NonNullable<SidebarThreadSummary["runtime"]>;
}

function thread(id: string, overrides: ThreadFixtureOverrides = {}): SidebarThreadSummary {
  return makeThreadFixture({
    id: ThreadId.make(id),
    projectId: ProjectId.make("project-1"),
    ...overrides,
  });
}

function subagentOf(parentId: string, id: string, overrides: ThreadFixtureOverrides = {}) {
  return thread(id, {
    lineage: {
      rootThreadId: ThreadId.make(parentId),
      parentThreadId: ThreadId.make(parentId),
      relationshipToParent: "subagent",
    },
    ...overrides,
  });
}

const waitingApproval = { hasPendingApprovals: true } as const;
const failed = { runtime: runtime("failed") } as const;
const limited = { runtime: runtime("failed", "usage_limit") } as const;
function completedThread(id: string, lastVisitedAt: string): SidebarThreadSummary {
  const base = makeThreadFixture({ id: ThreadId.make(id), projectId: ProjectId.make("project-1") });
  return presentThreadShell(base.environmentId, {
    ...base.source,
    latestRunId: RunId.make(`run-${id}`),
    status: "completed",
    latestRunCompletedAt: DateTime.makeUnsafe(COMPLETED_AT),
    lastVisitedAt: DateTime.makeUnsafe(lastVisitedAt),
  });
}

describe("needs-you logic", () => {
  it("counts all zero for empty input", () => {
    expect(countNeedsYou([])).toEqual({ all: 0, blocked: 0, waiting: 0, done: 0 });
  });

  it("counts blocked as failed plus usage-limited", () => {
    const threads = [thread("a", failed), thread("b", limited), thread("c")];
    expect(countNeedsYou(threads)).toMatchObject({ blocked: 2, all: 2 });
    expect(filterNeedsYou(threads, "blocked").map((t) => t.id)).toEqual(["a", "b"]);
  });

  it("counts waiting as input, approval or request", () => {
    const threads = [
      thread("a", waitingApproval),
      thread("b", { hasPendingUserInput: true }),
      thread("c", { pendingGuestMessageCount: 1 }),
      thread("d"),
    ];
    expect(countNeedsYou(threads)).toMatchObject({ waiting: 3, all: 3 });
    expect(filterNeedsYou(threads, "waiting").map((t) => t.id)).toEqual(["a", "b", "c"]);
  });

  it("counts done as ready with an unseen completion", () => {
    const seen = completedThread("seen", "2026-03-09T10:06:00.000Z");
    const threads = [completedThread("unseen", "2026-03-09T10:01:00.000Z"), seen];
    expect(countNeedsYou(threads)).toMatchObject({ done: 1, all: 1 });
    expect(filterNeedsYou(threads, "done").map((t) => t.id)).toEqual(["unseen"]);
  });

  it("counts a waiting subagent and its waiting parent once", () => {
    const threads = [
      thread("parent", waitingApproval),
      subagentOf("parent", "child", waitingApproval),
      subagentOf("child", "grandchild", { hasPendingUserInput: true }),
    ];
    expect(countNeedsYou(threads)).toMatchObject({ waiting: 1, all: 1 });
  });

  it("counts a waiting subagent whose parent is not waiting", () => {
    const threads = [thread("parent"), subagentOf("parent", "child", waitingApproval)];
    expect(countNeedsYou(threads)).toMatchObject({ waiting: 1 });
  });

  it("filters all to every thread that needs you", () => {
    const threads = [
      thread("a", failed),
      thread("b", waitingApproval),
      completedThread("c", "2026-03-09T10:01:00.000Z"),
      thread("d"),
    ];
    expect(filterNeedsYou(threads, "all").map((t) => t.id)).toEqual(["a", "b", "c"]);
  });

  it("counts a waiting delegated task and the parent its request rolls up to once", () => {
    const parent = thread("parent", {
      environmentId: EnvironmentId.make("env-a"),
      ...waitingApproval,
    });
    const task: SidebarThreadSummary = {
      ...thread("task", { environmentId: EnvironmentId.make("env-b"), ...waitingApproval }),
      delegatedFrom: { environmentId: parent.environmentId, threadId: parent.id, title: "Parent" },
    };
    expect(countNeedsYou([parent, task])).toMatchObject({ waiting: 1, all: 1 });
  });

  it("counts a waiting delegated task whose parent is not waiting", () => {
    const parent = thread("parent");
    const task: SidebarThreadSummary = {
      ...thread("task", waitingApproval),
      delegatedFrom: { environmentId: parent.environmentId, threadId: parent.id, title: "Parent" },
    };
    expect(countNeedsYou([parent, task])).toMatchObject({ waiting: 1, all: 1 });
  });

  it("tells whether one row needs the user, for the needs-you shortcuts", () => {
    expect(isNeedsYouThread(thread("waiting", waitingApproval), undefined)).toBe(true);
    expect(isNeedsYouThread(thread("blocked", failed), undefined)).toBe(true);
    expect(isNeedsYouThread(completedThread("unseen", "2026-03-09T10:01:00.000Z"), undefined)).toBe(
      true,
    );
    expect(isNeedsYouThread(completedThread("seen", "2026-03-09T10:06:00.000Z"), undefined)).toBe(
      false,
    );
    expect(isNeedsYouThread(thread("idle"), undefined)).toBe(false);
  });
});
