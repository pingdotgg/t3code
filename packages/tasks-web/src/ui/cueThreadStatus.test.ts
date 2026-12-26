import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { partitionThreadList } from "@t3tools/client-runtime/state/thread-list";
import { collectStudioThreadKeys } from "@t3tools/client-runtime/studio-threads";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  CUE_USER_DISPLAY_NAME_STORAGE_KEY,
  deriveRightSidebarActivity,
  extractLatestSnippet,
  formatSidebarGreeting,
  inferUserFirstName,
  isSubagentThread,
  readSavedUserDisplayName,
  resolveSidebarGreetingPeriod,
  sanitizeUserDisplayName,
  subscribeUserDisplayName,
  writeSavedUserDisplayName,
} from "./cueThreadStatus.ts";

const ENV = EnvironmentId.make("env-1");
const PROJECT = ProjectId.make("proj-1");
const PROVIDER = ProviderInstanceId.make("antigravity");
const NOW = DateTime.makeUnsafe("2026-11-28T08:45:00.000Z");
const NOW_ISO = "2026-11-28T08:45:00.000Z";

function makeShell(id: string, overrides: Partial<OrchestrationV2ThreadShell> = {}) {
  const threadId = ThreadId.make(id);
  const raw: OrchestrationV2ThreadShell = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: PROJECT,
    title: id,
    providerInstanceId: PROVIDER,
    modelSelection: { instanceId: PROVIDER, model: "gemini-3.1-pro", options: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    activityRunStatus: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
  };
  return presentThreadShell(ENV, raw);
}

function makeSubagentShell(
  id: string,
  parentId: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
) {
  return makeShell(id, {
    createdBy: "agent",
    creationSource: "provider",
    lineage: {
      rootThreadId: ThreadId.make(parentId),
      parentThreadId: ThreadId.make(parentId),
      relationshipToParent: "subagent",
    },
    latestRunId: null,
    activeRunId: null,
    activityRunStatus: null,
    status: "idle",
    ...overrides,
  });
}

describe("deriveRightSidebarActivity", () => {
  it("routes real user decisions into Needs you and excludes completed, idle, settled, and snoozed threads", () => {
    const approval = makeShell("t-approval", {
      title: "Approval thread",
      pendingRuntimeRequest: {
        id: "req-1",
        kind: "command_approval",
        createdAt: NOW,
      } as unknown as OrchestrationV2ThreadShell["pendingRuntimeRequest"],
    });
    const input = makeShell("t-input", {
      title: "Input thread",
      pendingRuntimeRequest: {
        id: "req-2",
        kind: "user_input",
        createdAt: NOW,
      } as unknown as OrchestrationV2ThreadShell["pendingRuntimeRequest"],
    });
    const guest = makeShell("t-guest", {
      title: "Guest question",
      pendingGuestMessageCount: 1,
    });
    const plan = makeShell("t-plan", {
      title: "Plan ready",
      interactionMode: "plan",
      status: "completed",
      latestRunId: RunId.make("run-plan"),
      hasActionableProposedPlan: true,
    });
    const unseenError = makeShell("t-error", {
      title: "Failed thread",
      status: "failed",
      latestRunId: RunId.make("run-err"),
      lastError: "Build failed",
    });
    const seenError = makeShell("t-seen-error", {
      title: "Inspected failure",
      status: "failed",
      latestRunId: RunId.make("run-seen"),
      latestRunCompletedAt: DateTime.makeUnsafe("2026-11-28T08:40:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-11-28T08:44:00.000Z"),
    });
    const completed = makeShell("t-done", {
      title: "Finished thread",
      status: "completed",
      latestRunId: RunId.make("run-done"),
    });
    const settledError = makeShell("t-settled", {
      title: "Settled failure",
      status: "failed",
      latestRunId: RunId.make("run-set"),
      settledOverride: "settled",
      settledAt: NOW,
    });
    const snoozed = makeShell("t-snoozed", {
      title: "Snoozed plan",
      hasActionableProposedPlan: true,
      snoozedAt: DateTime.makeUnsafe("2026-11-28T08:00:00.000Z"),
      snoozedUntil: DateTime.makeUnsafe("2026-11-28T10:00:00.000Z"),
    });

    const result = deriveRightSidebarActivity(
      [snoozed, settledError, completed, seenError, unseenError, plan, guest, input, approval],
      NOW_ISO,
    );

    expect(result.needsYou.map((entry) => [entry.shell.id, entry.kind, entry.requestId])).toEqual([
      [approval.id, "approval", "req-1"],
      [input.id, "user_input", null],
      [guest.id, "guest_request", null],
      [plan.id, "plan_ready", null],
      [unseenError.id, "error", null],
    ]);
    expect(result.working).toEqual([]);
  });

  it("keeps actively running threads in Working even with stale lastError or proposed plan", () => {
    const running = makeShell("t-running", {
      title: "Active run",
      status: "running",
      activityRunStatus: "running",
      activeRunId: RunId.make("run-1"),
      latestRunId: RunId.make("run-1"),
      lastError: "Old error from earlier turn",
      hasActionableProposedPlan: true,
    });
    const remote = {
      ...makeShell("t-remote", { title: "Remote delegated thread" }),
      remoteWorking: true,
    };

    const result = deriveRightSidebarActivity([running, remote], NOW_ISO);
    expect(result.needsYou).toEqual([]);
    expect(result.working.map((entry) => entry.shell.id)).toEqual([running.id, remote.id]);
    expect(result.workingThreadKeys.has(`${ENV}:${running.id}`)).toBe(true);
    expect(result.workingThreadKeys.has(`${ENV}:${remote.id}`)).toBe(true);
  });

  it("surfaces checkout labels and checkout queue owner for starting/queued threads", () => {
    const owner = makeShell("t-owner", {
      title: "Refactor auth",
      status: "running",
      activityRunStatus: "running",
      activeRunId: RunId.make("run-owner"),
      latestRunId: RunId.make("run-owner"),
      branch: "main",
      worktreePath: null,
      updatedAt: DateTime.makeUnsafe("2026-11-28T08:45:00.000Z"),
    });
    const waiting = makeShell("t-queued", {
      title: "Update tests",
      status: "starting",
      activityRunStatus: "starting",
      activeRunId: RunId.make("run-wait"),
      latestRunId: RunId.make("run-wait"),
      branch: "main",
      worktreePath: null,
      updatedAt: DateTime.makeUnsafe("2026-11-28T08:44:00.000Z"),
    });
    const worktree = makeShell("t-wt", {
      title: "Worktree feature",
      status: "running",
      activityRunStatus: "running",
      activeRunId: RunId.make("run-wt"),
      latestRunId: RunId.make("run-wt"),
      branch: "feat/clean-sidebar",
      worktreePath: "/Users/luke/.cue/worktrees/cue/feat-clean-sidebar",
      goal: {
        objective: "Rewrite right sidebar",
        status: "active",
      },
      updatedAt: DateTime.makeUnsafe("2026-11-28T08:43:00.000Z"),
    });

    const asking = deriveRightSidebarActivity(
      [waiting, { ...owner, hasPendingUserInput: true }, worktree],
      NOW_ISO,
    );
    expect(asking.needsYou.map(({ shell }) => shell.id)).toEqual([owner.id]);
    expect(asking.working.map(({ waitingForTitle }) => waitingForTitle)).toEqual([
      "Refactor auth",
      null,
    ]);

    const result = deriveRightSidebarActivity([waiting, owner, worktree], NOW_ISO);
    expect(result.working.map((entry) => entry.shell.id)).toEqual([
      owner.id,
      waiting.id,
      worktree.id,
    ]);
    expect(result.working[0]).toMatchObject({
      checkoutLabel: null,
      checkoutIsLocal: true,
      waitingForTitle: null,
    });
    expect(result.working[1]).toMatchObject({
      checkoutLabel: null,
      checkoutIsLocal: true,
      waitingForTitle: "Refactor auth",
      detail: null,
    });
    expect(result.working[2]).toMatchObject({
      checkoutLabel: "feat/clean-sidebar",
      checkoutIsLocal: false,
      waitingForTitle: null,
      detail: "Rewrite right sidebar",
    });
  });

  it("attaches active child subagents and pending background tasks to working parents without projections", () => {
    const childShell = makeSubagentShell("sub-1", "parent-1", {
      title: "Subagent: Codebase Researcher",
    });
    const delegatedChild = makeSubagentShell("sub-2", "parent-1", {
      title: "Subagent: Test Runner",
      creationSource: "mcp",
      latestRunId: RunId.make("run-sub-2"),
      activeRunId: RunId.make("run-sub-2"),
      activityRunStatus: "running",
      status: "running",
    });
    const orphanChild = makeSubagentShell("sub-orphan", "parent-done", {
      title: "Subagent: Background Sweeper",
      creationSource: "mcp",
      latestRunId: RunId.make("run-orphan"),
      activeRunId: RunId.make("run-orphan"),
      activityRunStatus: "running",
      status: "running",
    });
    const parent = makeShell("parent-1", {
      title: "Parent task",
      status: "completed",
      latestRunId: RunId.make("run-parent"),
      runningSubagentCount: 3,
      pendingBackgroundTasks: [
        {
          taskId: "bg-1",
          kind: "subagent",
          childThreadId: childShell.id,
          description: "Inspecting `Sidebar.tsx` left-path wiring",
        },
        {
          taskId: "bg-pending-only",
          kind: "subagent",
          description: "Checking release queue",
        },
      ],
    });
    const userFork = makeShell("fork-1", {
      lineage: {
        rootThreadId: parent.id,
        parentThreadId: parent.id,
        relationshipToParent: "fork",
      },
    });
    expect(isSubagentThread(userFork)).toBe(false);

    const result = deriveRightSidebarActivity(
      [parent, childShell, delegatedChild, orphanChild, userFork],
      NOW_ISO,
    );
    expect(result.working).toHaveLength(1);
    expect(result.working[0]?.shell.id).toBe(parent.id);
    expect(result.working[0]?.status).toBe("waiting");
    expect(result.working[0]?.subagentCount).toBe(3);
    expect(result.working[0]?.subagents.map((s) => [s.title, s.detail])).toEqual([
      ["Codebase Researcher", "Inspecting Sidebar.tsx left-path wiring"],
      ["Test Runner", null],
      ["Checking release queue", null],
    ]);
    expect(result.orphanSubagents.map((s) => s.title)).toEqual(["Background Sweeper"]);
  });

  it("extracts clean latest snippets and formats greetings", () => {
    const shell = makeShell("t-snippet", {
      latestVisibleMessage: {
        id: "msg-1" as never,
        role: "assistant",
        text: "**Finished** updating the sidebar layout.",
        updatedAt: NOW,
      },
    });
    expect(extractLatestSnippet(shell)).toBe("Finished updating the sidebar layout.");
    expect(inferUserFirstName(["/Users/luke/Development/cue"])).toBe("Luke");
    expect(inferUserFirstName(["/home/ubuntu/app", "/Users/root/test"])).toBeNull();
    expect(resolveSidebarGreetingPeriod(9, false)).toBe("morning");
    expect(resolveSidebarGreetingPeriod(14, false)).toBe("afternoon");
    expect(resolveSidebarGreetingPeriod(20, false)).toBe("evening");
    expect(resolveSidebarGreetingPeriod(14, true)).toBe("welcome_back");
    expect(formatSidebarGreeting(9, "Luke", false)).toBe("Morning, Luke.");
    expect(formatSidebarGreeting(14, "Luke", false)).toBe("Afternoon, Luke.");
    expect(formatSidebarGreeting(20, "Luke", false)).toBe("Evening, Luke.");
    expect(formatSidebarGreeting(14, "Luke", true)).toBe("Welcome back, Luke.");
    expect(formatSidebarGreeting(9, null, false)).toBe("Good morning.");
  });

  it("moves a completed thread out of right Working and back into the left active list", () => {
    const olderIdle = makeShell("t-older", {
      title: "Earlier thread",
      createdAt: DateTime.makeUnsafe("2026-11-28T08:00:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-11-28T08:00:00.000Z"),
    });
    const working = makeShell("t-job", {
      title: "Finish rewrite",
      status: "running",
      activityRunStatus: "running",
      activeRunId: RunId.make("run-job"),
      latestRunId: RunId.make("run-job"),
      createdAt: DateTime.makeUnsafe("2026-11-28T08:10:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-11-28T08:40:00.000Z"),
    });

    const whileWorkingRight = deriveRightSidebarActivity([olderIdle, working], NOW_ISO);
    const whileWorkingLeft = partitionThreadList({
      threads: [olderIdle, working],
      now: NOW_ISO,
      workingShelfEnabled: true,
    });
    expect(whileWorkingRight.working.map((entry) => entry.shell.id)).toEqual([working.id]);
    expect(whileWorkingRight.needsYou).toEqual([]);
    expect(whileWorkingLeft.workingThreads.map((entry) => entry.id)).toEqual([working.id]);
    expect(whileWorkingLeft.activeThreads.map((entry) => entry.id)).toEqual([olderIdle.id]);

    const completed = makeShell("t-job", {
      title: "Finish rewrite",
      status: "completed",
      activityRunStatus: null,
      activeRunId: null,
      latestRunId: RunId.make("run-job"),
      latestRunCompletedAt: DateTime.makeUnsafe("2026-11-28T08:44:00.000Z"),
      createdAt: DateTime.makeUnsafe("2026-11-28T08:10:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-11-28T08:44:00.000Z"),
    });

    const afterDoneRight = deriveRightSidebarActivity([olderIdle, completed], NOW_ISO);
    const afterDoneLeft = partitionThreadList({
      threads: [olderIdle, completed],
      now: NOW_ISO,
      workingShelfEnabled: true,
    });
    expect(afterDoneRight.working).toEqual([]);
    expect(afterDoneRight.needsYou).toEqual([]);
    expect(afterDoneLeft.workingThreads).toEqual([]);
    expect(afterDoneLeft.activeThreads.map((entry) => entry.id)).toEqual([
      completed.id,
      olderIdle.id,
    ]);
  });

  it("excludes Studio threads and their subagents from Needs you, Working, and orphan subagents", () => {
    const studioProjectId = ProjectId.make("proj-studio");
    const studioMainId = ThreadId.make("thread-studio-main");
    const studioMain = makeShell(studioMainId, {
      projectId: studioProjectId,
      title: "Company Launch",
      status: "running",
      activityRunStatus: "running",
      activeRunId: RunId.make("run-studio"),
      latestRunId: RunId.make("run-studio"),
    });
    const studioChild = makeShell("thread-studio-child", {
      projectId: studioProjectId,
      title: "Launch copy",
      pendingRuntimeRequest: {
        id: "req-studio",
        kind: "command_approval",
        createdAt: NOW,
      } as unknown as OrchestrationV2ThreadShell["pendingRuntimeRequest"],
    });
    const studioSubagent = makeSubagentShell("sub-studio", studioChild.id, {
      projectId: PROJECT,
      title: "Subagent: Asset Finder",
      creationSource: "mcp",
      status: "running",
      activityRunStatus: "running",
      activeRunId: RunId.make("run-sub-studio"),
      latestRunId: RunId.make("run-sub-studio"),
    });
    const codingThread = makeShell("thread-coding", {
      projectId: PROJECT,
      title: "Fix sidebar",
      status: "running",
      activityRunStatus: "running",
      activeRunId: RunId.make("run-coding"),
      latestRunId: RunId.make("run-coding"),
    });

    const shells = [studioMain, studioChild, studioSubagent, codingThread];
    const excluded = collectStudioThreadKeys(
      [
        { environmentId: ENV, id: studioProjectId, studioMainThreadId: studioMainId },
        { environmentId: ENV, id: PROJECT, studioMainThreadId: null },
      ],
      shells,
    );

    const result = deriveRightSidebarActivity(shells, NOW_ISO, excluded);
    expect(result.needsYou).toEqual([]);
    expect(result.working.map((entry) => entry.shell.id)).toEqual([codingThread.id]);
    expect(result.orphanSubagents).toEqual([]);
  });
});

function withMockBrowserWindow(
  run: (ctx: { readonly storage: Map<string, string>; readonly target: EventTarget }) => void,
): void {
  const storage = new Map<string, string>();
  const target = new EventTarget();
  const mockWindow = {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  };

  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    value: mockWindow,
    configurable: true,
    writable: true,
  });
  try {
    run({ storage, target });
  } finally {
    if (previous) {
      Object.defineProperty(globalThis, "window", previous);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
  }
}

describe("user display name persistence", () => {
  it("sanitizes display names by trimming, collapsing whitespace, and capping length at 32 chars", () => {
    expect(sanitizeUserDisplayName("")).toBeNull();
    expect(sanitizeUserDisplayName("   \t\n  ")).toBeNull();
    expect(sanitizeUserDisplayName("  Alex  ")).toBe("Alex");
    expect(sanitizeUserDisplayName("  Mary\t\n  Jane   Watson ")).toBe("Mary Jane Watson");
    expect(sanitizeUserDisplayName("a".repeat(40))).toBe("a".repeat(32));
    expect(sanitizeUserDisplayName(`${"a".repeat(31)} bcdef`)).toBe("a".repeat(31));
  });

  it("reads, writes, clears, and notifies subscribers for saved display names", () => {
    expect(readSavedUserDisplayName()).toBeNull();

    withMockBrowserWindow(({ storage, target }) => {
      let notifications = 0;
      const unsubscribe = subscribeUserDisplayName(() => {
        notifications += 1;
      });

      expect(readSavedUserDisplayName()).toBeNull();

      writeSavedUserDisplayName("  Alex   Rivera ");
      expect(storage.get(CUE_USER_DISPLAY_NAME_STORAGE_KEY)).toBe("Alex Rivera");
      expect(readSavedUserDisplayName()).toBe("Alex Rivera");
      expect(notifications).toBe(1);

      writeSavedUserDisplayName("   ");
      expect(storage.get(CUE_USER_DISPLAY_NAME_STORAGE_KEY)).toBe("");
      expect(readSavedUserDisplayName()).toBe("");
      expect(notifications).toBe(2);

      writeSavedUserDisplayName(null);
      expect(storage.has(CUE_USER_DISPLAY_NAME_STORAGE_KEY)).toBe(false);
      expect(readSavedUserDisplayName()).toBeNull();
      expect(notifications).toBe(3);

      const relevantStorageEvent = Object.assign(new Event("storage"), {
        key: CUE_USER_DISPLAY_NAME_STORAGE_KEY,
      });
      target.dispatchEvent(relevantStorageEvent);
      expect(notifications).toBe(4);

      const unrelatedStorageEvent = Object.assign(new Event("storage"), {
        key: "other:key",
      });
      target.dispatchEvent(unrelatedStorageEvent);
      expect(notifications).toBe(4);

      unsubscribe();
      writeSavedUserDisplayName("Taylor");
      expect(readSavedUserDisplayName()).toBe("Taylor");
      expect(notifications).toBe(4);
    });
  });
});
