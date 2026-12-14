import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  GitCommandError,
  GitManagerError,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type VcsUnmergedWorkResult,
} from "@t3tools/contracts/git";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ContractServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ParkedWork from "./ParkedWork.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";
import { observeWorkspaceStarts, withWorkspaceProcessStart } from "../workspace/workspaceLease.ts";
import { letAdmissionsRun } from "../workspace/workspaceLease.testkit.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;
const HOUR_MS = 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

type SettlementShell = OrchestrationV2ThreadShell &
  Pick<
    ProjectionStore.ProjectionSettlementCandidate,
    | "latestUserAuthoredMessageAt"
    | "latestResumingMessageAt"
    | "hasPersonWrittenMessage"
    | "startedByScheduledTask"
    | "hasPendingScheduledWork"
    | "hasExecutedRun"
    | "hasTurnItems"
    | "parentWorktreePath"
    | "parentResultAt"
    | "parentDone"
    | "parentResultKey"
    | "hasScheduledFollowUp"
    | "hasActiveLaunchedChat"
  >;

function shell(overrides: Partial<SettlementShell> = {}): SettlementShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    latestUserAuthoredMessageAt: null,
    latestResumingMessageAt: overrides.latestUserMessageAt ?? null,
    hasPersonWrittenMessage: (overrides.latestUserMessageAt ?? null) !== null,
    startedByScheduledTask: false,
    hasPendingScheduledWork: false,
    hasExecutedRun: false,
    hasTurnItems: (overrides.itemCount ?? 0) > 0,
    parentWorktreePath: null,
    parentResultAt: null,
    parentDone: false,
    parentResultKey: null,
    hasScheduledFollowUp: false,
    hasActiveLaunchedChat: false,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

function persistedLink(
  state: "open" | null,
  linkedAt: DateTime.Utc,
): NonNullable<SettlementShell["pullRequests"]>[number] {
  return {
    host: "example.test",
    repository: "owner/repository",
    number: 42,
    url: "https://example.test/owner/repository/pull/42",
    source: "manual",
    linkedAt: DateTime.formatIso(linkedAt),
    snapshot:
      state === null
        ? null
        : {
            state,
            title: "Pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: DateTime.formatIso(linkedAt),
            syncedAt: DateTime.formatIso(linkedAt),
          },
    stack: null,
  };
}

describe("isAutoSettlementCandidate", () => {
  it("settles a thread whose only background work is a command left running", () => {
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "dev", kind: "command", description: "vp run dev --share" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(true);
    // A pull request watch whose checks finished holds nothing, yet still keeps the thread.
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("never settles, or keeps snoozed, a thread whose guest is waiting on the owner", () => {
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({ pendingGuestMessageCount: 1 }),
        NOW_MS,
      ),
    ).toBe(false);
    const snoozed = shell({
      snoozedUntil: at(60 * 60 * 1_000),
      snoozedAt: at(-60 * 60 * 1_000),
      pendingGuestMessageCount: 1,
    });
    expect(ThreadSettlementService.isSnoozed(snoozed, NOW_MS)).toBe(false);
  });

  it("keeps snoozed threads parked until a fresh failure or timer wake", () => {
    const snoozed = shell({
      snoozedUntil: at(60 * 60 * 1_000),
      snoozedAt: at(-60 * 60 * 1_000),
    });
    expect(ThreadSettlementService.isAutoSettlementCandidate(snoozed, NOW_MS)).toBe(false);
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-30 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-2 * 60 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: snoozed.snoozedAt }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: null }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({ ...snoozed, snoozedUntil: at(-1) }),
        NOW_MS,
      ),
    ).toBe(true);
  });
});

describe("dropExpiredHolds", () => {
  it("drops only the holds that have run out", () => {
    const holds = new Map([
      ["expired", 1_000],
      ["ends-now", 2_000],
      ["running", 3_000],
    ]);
    ThreadSettlementService.dropExpiredHolds(holds, 2_000);
    expect([...holds.keys()]).toEqual(["running"]);
  });
});

describe("resolveAutoSettlementAt", () => {
  it.each([
    ["a scheduled task", { startedByScheduledTask: true }],
    ["another chat", { launchedFrom: { threadId: ThreadId.make("launcher") } }],
  ])(
    "settles a chat %s started at completion only when the setting is on and work is clear",
    (_, starter) => {
      const thread = shell({
        ...starter,
        status: "completed",
        latestRunCompletedAt: at(-1),
      });
      const input = {
        thread,
        pullRequest: null,
        nowMs: NOW_MS,
        autoSettleAfterDays: null,
        autoSettleOnMerge: false,
        autoSettleAgentStartedThreads: true,
      };
      expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-1));
      expect(
        ThreadSettlementService.resolveAutoSettlementAt({
          ...input,
          autoSettleAgentStartedThreads: false,
        }),
      ).toBeNull();
      for (const changes of [
        { startedByScheduledTask: false, launchedFrom: undefined },
        { hasPersonWrittenMessage: true },
        { status: "failed" as const },
        { hasPendingScheduledWork: true },
        { rollbackFailure: { requestId: CommandId.make("rollback"), message: "Restore failed" } },
        { hasScheduledFollowUp: true },
        { hasActiveLaunchedChat: true },
        {
          delegatedFrom: {
            environmentId: EnvironmentId.make("remote"),
            threadId: ThreadId.make("remote-parent"),
            title: "Remote parent",
          },
        },
        {
          lineage: {
            rootThreadId: ThreadId.make("parent"),
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "fork" as const,
          },
        },
        { pinnedAt: at(-10) },
        { pullRequests: [persistedLink("open", at(-10))] },
      ]) {
        expect(
          ThreadSettlementService.resolveAutoSettlementAt({
            ...input,
            thread: { ...thread, ...changes },
          }),
        ).toBeNull();
      }
    },
  );

  it("keeps threads with a PR from inactivity settlement only when asked", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        linkedPullRequest: {
          projectId: ProjectId.make("project-1"),
          repository: "owner/repo",
          number: 1,
          url: "https://example.test/owner/repo/pull/1",
        },
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: false,
      }),
    ).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
      }),
    ).toEqual(at(-4 * DAY_MS));
  });

  it("settles an idle thread with an open persisted link only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [persistedLink("open", at(-5 * DAY_MS))],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlement(input)?.reason).toBe("inactivity");
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
    // The open link outranks a merged lookup, so only inactivity can settle it.
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
        autoSettleAfterDays: null,
      }),
    ).toBeNull();
  });

  it("keeps an idle thread whose persisted link was never synced", () => {
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        thread: shell({
          latestUserMessageAt: at(-4 * DAY_MS),
          pullRequests: [persistedLink(null, at(-5 * DAY_MS))],
        }),
        pullRequest: null,
        nowMs: NOW_MS,
        autoSettleAfterDays: 3,
        autoSettleOnMerge: true,
        autoSettleKeepPullRequests: false,
      }),
    ).toBeNull();
  });

  it("uses the latest activity time when the inactivity window elapses", () => {
    const idle = shell({
      latestUserMessageAt: at(-4 * DAY_MS),
      latestRunRequestedAt: at(-4 * DAY_MS),
      latestRunStartedAt: at(-4 * DAY_MS),
      latestRunCompletedAt: at(-3 * DAY_MS),
    });
    const input = {
      thread: idle,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: 5 }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: null }),
    ).toBeNull();
  });

  it("settles a finished worktree chat after its idle hours, long before the inactivity days", () => {
    const finished = shell({
      worktreePath: "/worktrees/feature",
      status: "completed",
      latestUserMessageAt: at(-5 * HOUR_MS),
      latestRunCompletedAt: at(-4 * HOUR_MS),
    });
    const input = {
      thread: finished,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 7,
      autoSettleIdleLandedHours: 3,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlement(input)).toEqual({
      settledAt: at(-4 * HOUR_MS),
      reason: "idle_landed",
    });
    expect(
      ThreadSettlementService.resolveAutoSettlement({ ...input, autoSettleIdleLandedHours: 5 }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlement({ ...input, autoSettleIdleLandedHours: null }),
    ).toBeNull();
    // Without a worktree there is nothing to land, and an unfinished chat is not done.
    expect(
      ThreadSettlementService.resolveAutoSettlement({
        ...input,
        thread: { ...finished, worktreePath: null },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlement({
        ...input,
        thread: { ...finished, status: "failed" },
      }),
    ).toBeNull();
    // Whichever rule applies, the idle hours name the reason until the inactivity days pass.
    expect(
      ThreadSettlementService.resolveAutoSettlement({ ...input, autoSettleAfterDays: 1 })?.reason,
    ).toBe("idle_landed");
    expect(
      ThreadSettlementService.resolveAutoSettlement({
        ...input,
        thread: {
          ...finished,
          latestUserMessageAt: at(-8 * DAY_MS),
          latestRunCompletedAt: at(-8 * DAY_MS),
        },
      })?.reason,
    ).toBe("inactivity");
  });

  it("anchors an empty thread's inactivity at its creation time", () => {
    const input = {
      thread: shell({ createdAt: at(-3 * DAY_MS) }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell({ createdAt: at(-DAY_MS) }),
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...input.thread, lastSnoozeWakeAt: at(-DAY_MS) },
      }),
    ).toBeNull();
  });

  it.each(["manual", "timer"])("restarts inactivity on a %s snooze wake", (wake) => {
    const thread = {
      ...shell({ latestRunCompletedAt: at(-4 * DAY_MS) }),
      ...(wake === "manual"
        ? { lastSnoozeWakeAt: at(-1_000) }
        : { snoozedAt: at(-3 * DAY_MS), snoozedUntil: at(-1_000) }),
    };
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 1,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, nowMs: NOW_MS + DAY_MS }),
    ).toEqual(at(-1_000));
  });

  it("settles on merge only after the user's last action and preserves the activity time", () => {
    const thread = shell({
      latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
      latestRunCompletedAt: at(-90 * 60 * 1_000),
    });
    const input = {
      thread,
      pullRequest: {
        state: "merged" as const,
        mergedAt: DateTime.formatIso(at(-60 * 60 * 1_000)),
      },
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-90 * 60 * 1_000));
    expect(ThreadSettlementService.resolveAutoSettlement(input)?.reason).toBe("pull_request");
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleOnMerge: false }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * 60 * 60 * 1_000)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell(),
        pullRequest: { state: "closed", closedAt: DateTime.formatIso(at(-1)) },
        autoSettleOnMerge: false,
      }),
    ).toBeNull();
  });

  it("settles on merge after automatic agent wakes, but not after the thread is resumed", () => {
    const woken = shell({
      latestUserMessageAt: at(-30 * 60 * 1_000),
      latestResumingMessageAt: at(-2 * 60 * 60 * 1_000),
      latestRunRequestedAt: at(-30 * 60 * 1_000),
      latestRunCompletedAt: at(-29 * 60 * 1_000),
    });
    const input = {
      thread: woken,
      pullRequest: { state: "merged" as const, mergedAt: DateTime.formatIso(at(-60 * 60 * 1_000)) },
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-29 * 60 * 1_000));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...woken, latestResumingMessageAt: at(-30 * 60 * 1_000) },
      }),
    ).toBeNull();
  });

  it("does not settle on pull requests that were already merged when linked", () => {
    const link = (number: number, linkedAt: DateTime.Utc, mergedAt: DateTime.Utc) => ({
      host: "example.test",
      repository: "owner/repository",
      number,
      url: `https://example.test/owner/repository/pull/${number}`,
      source: "agent" as const,
      linkedAt: DateTime.formatIso(linkedAt),
      snapshot: {
        state: "merged" as const,
        title: "Pull request",
        headBranch: `feature-${number}`,
        baseBranch: "main",
        isDraft: false,
        updatedAt: DateTime.formatIso(mergedAt),
        syncedAt: DateTime.formatIso(linkedAt),
        mergedAt: DateTime.formatIso(mergedAt),
      },
      stack: null,
    });
    const recorded = link(1, at(-50 * 60 * 1_000), at(-55 * 60 * 1_000));
    const input = {
      thread: shell({
        latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
        latestRunCompletedAt: at(-45 * 60 * 1_000),
        pullRequests: [recorded],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: {
          ...input.thread,
          pullRequests: [recorded, link(2, at(-90 * 60 * 1_000), at(-40 * 60 * 1_000))],
        },
      }),
    ).toEqual(at(-45 * 60 * 1_000));
  });

  it("defers merge settlement while the merged pull request is still watched", () => {
    const watch = {
      startedAt: DateTime.formatIso(at(-50 * 60 * 1_000)),
      headSha: "abc123",
      failedChecks: [],
      passed: true,
      passedChecks: [],
      remarksThrough: DateTime.formatIso(at(-50 * 60 * 1_000)),
      remarkIds: [],
      conflicting: false,
      wakes: 0,
    };
    const open = persistedLink("open", at(-60 * 60 * 1_000));
    const merged = {
      ...open,
      snapshot: {
        ...open.snapshot!,
        state: "merged" as const,
        mergedAt: DateTime.formatIso(at(-1_000)),
        syncedAt: DateTime.formatIso(at(-1_000)),
      },
    };
    const input = {
      thread: shell({
        latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
        latestRunCompletedAt: at(-45 * 60 * 1_000),
        pullRequests: [{ ...merged, watch }],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...input.thread, pullRequests: [{ ...merged, endedWatch: watch }] },
      }),
    ).toEqual(at(-45 * 60 * 1_000));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...input.thread, pullRequests: [merged] },
      }),
    ).toEqual(at(-45 * 60 * 1_000));
    const later = (state: "closed" | "merged") => ({
      ...open,
      number: 43,
      url: "https://example.test/owner/repository/pull/43",
      snapshot: {
        ...open.snapshot!,
        headBranch: "feature-43",
        state,
        [state === "merged" ? "mergedAt" : "closedAt"]: DateTime.formatIso(at(-500)),
        syncedAt: DateTime.formatIso(at(-500)),
      },
    });
    for (const state of ["closed", "merged"] as const) {
      const withLater = (first: ReturnType<typeof persistedLink>) =>
        ThreadSettlementService.resolveAutoSettlementAt({
          ...input,
          thread: { ...input.thread, pullRequests: [first, later(state)] },
        });
      expect(withLater({ ...merged, watch }), `watched merge, later ${state}`).toBeNull();
      expect(withLater({ ...merged, endedWatch: watch }), `ended watch, later ${state}`).toEqual(
        at(-45 * 60 * 1_000),
      );
      expect(withLater(merged), `no watch, later ${state}`).toEqual(at(-45 * 60 * 1_000));
    }
  });
});

const NOW = "2026-08-28T12:00:00.000Z";
const PROJECT_ID = ProjectId.make("settlement-project");

describe("autoSettlementSettingsKey", () => {
  it("distinguishes a project that inherits the threshold from one that disables it", () => {
    const inherits = ThreadSettlementService.autoSettlementSettingsKey({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: { [PROJECT_ID]: { sidebarAutoSettleOnMerge: true } },
    });
    const never = ThreadSettlementService.autoSettlementSettingsKey({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [PROJECT_ID]: { sidebarAutoSettleOnMerge: true, sidebarAutoSettleAfterDays: null },
      },
    });
    assert.notStrictEqual(inherits, never);
  });
});

type AutoSettleCommand = Extract<OrchestrationV2Command, { readonly type: "thread.auto-settle" }>;

const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(1));

function makeProject(
  id: ProjectId = PROJECT_ID,
  workspaceRoot = "/workspace/project",
): OrchestrationProjectShell {
  return {
    id,
    title: `Project ${id}`,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: NOW,
  };
}

function makeThread(id: string, overrides: Partial<SettlementShell> = {}): SettlementShell {
  return shell({
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    title: id,
    createdAt: DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
    latestUserMessageAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
    ...overrides,
  });
}

type SettlementSnapshot = Omit<OrchestrationV2ShellSnapshot, "threads"> & {
  readonly threads: ReadonlyArray<SettlementShell>;
};

function makeSnapshot(
  threads: ReadonlyArray<SettlementShell>,
  projects: ReadonlyArray<OrchestrationProjectShell> = [makeProject()],
): SettlementSnapshot {
  return {
    schemaVersion: 1,
    snapshotSequence: 1,
    projects,
    threads,
    archivedThreads: [],
  };
}

function makePullRequestSummary(input: {
  readonly projectId: ProjectId;
  readonly repository: string;
  readonly number: number;
  readonly state: "open" | "closed" | "merged";
  readonly updatedAt?: string;
}): PullRequestSummary {
  return {
    provider: SourceControlProviderKind.make("github"),
    projectId: input.projectId,
    repository: input.repository,
    number: input.number,
    title: "Pull request",
    url: `https://example.test/${input.repository}/pull/${input.number}`,
    state: input.state,
    headBranch: "feature",
    baseBranch: "main",
    updatedAt: input.updatedAt ?? NOW,
  };
}

// The checkout's commits are all in a pull request whose head is WORKTREE_HEAD.
const WORKTREE_HEAD = "worktree-head";
const UNFETCHED_HEAD = "unfetched-head";

function makeBranchPullRequest(state: "open" | "closed" | "merged", headSha = WORKTREE_HEAD) {
  return {
    number: 42,
    title: "Pull request",
    url: "https://example.test/owner/repository/pull/42",
    baseRef: "main",
    headRef: "feature",
    state,
    repositoryKey: "example.test/owner/repository",
    updatedAt: NOW,
    closedAt: state === "closed" ? NOW : null,
    mergedAt: state === "merged" ? NOW : null,
    headSha,
  } satisfies GitManager.GitBranchPullRequest;
}

// GitManager rereads git state on request, and by default whenever its
// remembered answer is merged or closed.
function readsFreshGitState(
  options: Parameters<GitManager.GitManager["Service"]["branchPullRequest"]>[1],
): boolean {
  return (
    options?.refresh === true ||
    options?.freshGitState === true ||
    options?.confirmTerminal !== false
  );
}

function appThread(
  id: string,
  settledOverride: OrchestrationV2AppThread["settledOverride"],
  worktreePath: string | null = null,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  const threadId = ThreadId.make(id);
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: PROJECT_ID,
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride,
    settledAt: settledOverride === "settled" ? DateTime.makeUnsafe(NOW) : null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

const launchedAppThread = (id: string, launcherId: ThreadId) =>
  appThread(id, "settled", null, { launchedFrom: { threadId: launcherId } });

/** The project repository a chat's branch is checked in once its worktree folder is gone. */
interface FakeRepository {
  readonly localBranches?: Readonly<Record<string, string>>;
  readonly remoteBranches?: Readonly<Record<string, string>>;
  /** Commits the remote default branch holds. */
  readonly landedCommits?: ReadonlyArray<string>;
  /** Git commands that fail, by their first argument. */
  readonly failing?: ReadonlyArray<"rev-parse" | "ls-remote" | "merge-base" | "for-each-ref">;
  /** By folder, the branches its default branch lacks, listed beside origin's main. */
  readonly unmergedByFolder?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** The project folder has no .git of its own, so git there would answer for a parent. */
  readonly notARepository?: boolean;
}

interface HarnessOptions {
  readonly snapshot: SettlementSnapshot;
  readonly repository?: FakeRepository;
  readonly parkBranchTip?: ParkedWork.ParkedWork["Service"]["parkBranchTip"];
  readonly settings?: ContractServerSettings;
  readonly branchPullRequest?: GitManager.GitManager["Service"]["branchPullRequest"];
  readonly pullRequestSummary?: PullRequestService.PullRequestService["Service"]["summary"];
  readonly existingWorktreePaths?: ReadonlyArray<string>;
  readonly unmergedWork?: VcsUnmergedWorkResult;
  readonly beforeUnmergedWork?: () => Effect.Effect<void>;
  readonly hasPrimaryRemote?: boolean;
  readonly unreadablePaths?: ReadonlyArray<string>;
  /** Threads only agents or scheduled tasks wrote in; the user wrote in every other thread. */
  readonly onDispatch?: (command: AutoSettleCommand) => Effect.Effect<void>;
  readonly onScriptRun?: (
    input: ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput,
  ) => Effect.Effect<void>;
  readonly onCloseIdle?: () => Effect.Effect<void>;
  readonly hasActiveSubprocess?: (input: {
    readonly threadId: string;
    readonly includeStopOnSettle?: boolean;
  }) => Effect.Effect<boolean>;
  readonly currentThreads?: ReadonlyArray<OrchestrationV2AppThread>;
  readonly projections?: ProjectionStore.ProjectionStoreV2Shape;
  readonly scheduledFollowUpThreadIds?: ReadonlyArray<ThreadId>;
  readonly park?: ParkedWork.ParkedWork["Service"]["park"];
  /** The git commits and pushes the threads' commands recorded. */
  readonly gitWrites?: ReadonlyArray<{ readonly input: string; readonly output: string }>;
}

const makeHarness = Effect.fn("makeThreadSettlementHarness")(function* (options: HarnessOptions) {
  const activation = yield* Deferred.make<void>();
  const snapshots = yield* Ref.make(options.snapshot);
  const snapshotReadCount = yield* Ref.make(0);
  const snapshotReads = yield* Queue.unbounded<number>();
  const candidateReads = yield* Ref.make<
    ReadonlyArray<{ readonly threadId: string | undefined; readonly background: boolean }>
  >([]);
  const settings = yield* Ref.make(options.settings ?? DEFAULT_SERVER_SETTINGS);
  const settingsReadCount = yield* Ref.make(0);
  const settingsChanges = yield* PubSub.unbounded<ContractServerSettings>();
  const mergedPullRequests = yield* PubSub.unbounded<PullRequestService.PullRequestMergeEvent>();
  const pullRequestRefreshes = yield* PubSub.unbounded<number>();
  const commands = yield* Ref.make<ReadonlyArray<AutoSettleCommand>>([]);
  const branchCalls = yield* Ref.make<
    ReadonlyArray<{ readonly cwd: string; readonly branch: string }>
  >([]);
  const summaryCalls = yield* Ref.make<
    ReadonlyArray<{
      readonly projectId: ProjectId;
      readonly repository: string;
      readonly number: number;
    }>
  >([]);
  const summaryRecovery = yield* Ref.make<ReadonlyArray<boolean | undefined>>([]);
  const invalidatedCwds = yield* Ref.make<ReadonlyArray<string>>([]);
  const stackedActions = yield* Ref.make<ReadonlyArray<GitRunStackedActionInput>>([]);
  const pullRequestLinks = yield* Ref.make<ReadonlyArray<string>>([]);
  const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
  const observedEvents = yield* Queue.unbounded<EventId>();
  const scheduledTaskChanges = yield* PubSub.unbounded<void>();
  const scheduledFollowUpThreadIds = yield* Ref.make<ReadonlyArray<ThreadId>>(
    options.scheduledFollowUpThreadIds ?? [],
  );
  const closedIdle = yield* Queue.unbounded<{ readonly threadId: string }>();
  const gitCalls = yield* Ref.make<ReadonlyArray<string>>([]);
  const unmergedWorkCalls = yield* Ref.make(0);
  const repository = yield* Ref.make<FakeRepository>(options.repository ?? {});
  const gitCall = (name: string) => Ref.update(gitCalls, (calls) => [...calls, name]);
  const gitResult = (exitCode: number, stdout = "") => ({
    exitCode: ChildProcessSpawner.ExitCode(exitCode),
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  });
  const execute: GitVcsDriver.GitVcsDriver["Service"]["execute"] = ({ args, cwd }) =>
    Effect.gen(function* () {
      yield* gitCall(args.join(" "));
      const repo = yield* Ref.get(repository);
      const command = args[0];
      if (command === "for-each-ref") {
        if (repo.failing?.includes(command)) {
          return yield* new GitCommandError({
            operation: "test.forEachRef",
            command: "git",
            cwd,
            detail: "cannot lock ref",
          });
        }
        const unmerged = repo.unmergedByFolder?.[cwd];
        if (unmerged === undefined) return gitResult(0);
        return gitResult(
          0,
          [
            "main-tip refs/remotes/origin/HEAD refs/remotes/origin/main",
            "main-tip refs/remotes/origin/main ",
            ...Object.entries(unmerged).map(([branch, sha]) => `${sha} refs/heads/${branch} `),
          ]
            .map((line) => `${line}\n`)
            .join(""),
        );
      }
      if (command === "cherry") return gitResult(0, `+ ${args[2]}\n`);
      if (command !== "rev-parse" && command !== "merge-base") return gitResult(128);
      if (repo.failing?.includes(command)) return gitResult(128);
      if (command === "merge-base") {
        return gitResult(repo.landedCommits?.includes(args[2]!) === true ? 0 : 1);
      }
      const ref = args[3]!.replace("^{commit}", "");
      const sha = ref.startsWith("refs/remotes/origin/")
        ? repo.remoteBranches?.[ref.slice("refs/remotes/origin/".length)]
        : repo.localBranches?.[ref.replace(/^refs\/heads\//, "")];
      return sha === undefined ? gitResult(1) : gitResult(0, `${sha}\n`);
    });
  const executeRemote: GitVcsDriver.GitVcsDriver["Service"]["executeRemote"] = ({ args, cwd }) =>
    Effect.gen(function* () {
      yield* gitCall(args.join(" "));
      const repo = yield* Ref.get(repository);
      if (repo.failing?.includes("ls-remote")) {
        return yield* new GitCommandError({
          operation: "test.lsRemote",
          command: "git",
          cwd,
          detail: "could not read from remote",
        });
      }
      return gitResult(
        0,
        Object.entries(repo.remoteBranches ?? {})
          .filter(([branch]) => args.at(-1) === `refs/heads/${branch}`)
          .map(([branch, sha]) => `${sha}\trefs/heads/${branch}\n`)
          .join(""),
      );
    });
  const scriptRuns =
    yield* Queue.unbounded<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput>();

  const updateSettings = (patch: ServerSettingsPatch) =>
    Effect.gen(function* () {
      const next = applyServerSettingsPatch(yield* Ref.get(settings), patch);
      yield* Ref.set(settings, next);
      yield* PubSub.publish(settingsChanges, next);
      return next;
    });

  const branchPullRequest: GitManager.GitManager["Service"]["branchPullRequest"] = (
    input,
    lookupOptions,
  ) =>
    Ref.update(branchCalls, (calls) => [...calls, input]).pipe(
      Effect.andThen(options.branchPullRequest?.(input, lookupOptions) ?? Effect.succeed(null)),
    );
  const pullRequestSummary: PullRequestService.PullRequestService["Service"]["summary"] = (
    input,
    readOptions,
  ) =>
    Effect.gen(function* () {
      yield* Ref.update(summaryCalls, (calls) => [...calls, input]);
      yield* Ref.update(summaryRecovery, (values) => [
        ...values,
        readOptions?.recoverTransientFailure,
      ]);
      return yield* (
        options.pullRequestSummary?.(input, readOptions) ??
        Effect.succeed(
          makePullRequestSummary({
            ...input,
            state: "open",
          }),
        )
      );
    });

  const dispatch: Orchestrator.OrchestratorV2Shape["dispatch"] = (command) => {
    if (command.type === "thread.pull-request.link") {
      return Ref.update(pullRequestLinks, (links) => [...links, command.threadId]).pipe(
        Effect.as({ sequence: 1, storedEvents: [] }),
      );
    }
    if (command.type !== "thread.auto-settle") {
      return Effect.die(new Error(`Unexpected command: ${command.type}`));
    }
    return Ref.update(commands, (recorded) => [...recorded, command]).pipe(
      Effect.andThen(options.onDispatch?.(command) ?? Effect.void),
      Effect.as({ sequence: 1, storedEvents: [] }),
    );
  };

  const serverSettings = ServerSettings.ServerSettingsService.of({
    start: Effect.void,
    ready: Effect.void,
    getSettings: Ref.update(settingsReadCount, (count) => count + 1).pipe(
      Effect.andThen(Ref.get(settings)),
    ),
    updateSettings,
    updateProviderInstance: () => Effect.die("Unexpected provider mutation"),
    updateProjectScripts: () => Effect.die("Unexpected action change"),
    withSettingsSnapshot: (use) => Ref.get(settings).pipe(Effect.flatMap(use)),
    streamChanges: Stream.fromPubSub(settingsChanges),
    subscribeChanges: PubSub.subscribe(settingsChanges).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
  });

  const layerDependencies = Layer.mergeAll(
    Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
      resolve: () => Effect.succeed(null),
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      listShells: () => Ref.get(snapshots).pipe(Effect.map((snapshot) => snapshot.projects)),
      getShell: (projectId) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            Option.fromNullishOr(snapshot.projects.find((project) => project.id === projectId)),
          ),
        ),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadsWithPullRequests: (_threadId, readOptions) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            snapshot.threads
              .filter(
                (thread) => readOptions?.includeArchived === true || thread.archivedAt === null,
              )
              .map((thread) => ({ ...thread, pullRequests: thread.pullRequests ?? [] })),
          ),
        ),
      getThreadGitWrites: () =>
        Effect.succeed({ commands: options.gitWrites ?? [], commandTaskFolders: [] }),
      ...options.projections,
      getSettlementCandidates: (threadId) =>
        Effect.gen(function* () {
          const background = yield* NodeSqliteClient.Background;
          yield* Ref.update(candidateReads, (reads) => [...reads, { threadId, background }]);
        }).pipe(
          Effect.andThen(Ref.updateAndGet(snapshotReadCount, (count) => count + 1)),
          Effect.tap((count) => Queue.offer(snapshotReads, count)),
          Effect.andThen(
            options.projections?.getSettlementCandidates(threadId) ??
              Ref.get(snapshots).pipe(
                Effect.map((snapshot) =>
                  threadId === undefined
                    ? snapshot.threads
                    : snapshot.threads.filter((thread) => thread.id === threadId),
                ),
              ),
          ),
        ),
      getScheduledFollowUpThreadIds: () => Ref.get(scheduledFollowUpThreadIds),
      getThreadWorktreePaths:
        options.projections?.getThreadWorktreePaths ??
        (() =>
          Ref.get(snapshots).pipe(
            Effect.map((snapshot) =>
              snapshot.threads.flatMap((thread) =>
                thread.worktreePath === null
                  ? []
                  : [{ threadId: thread.id, worktreePath: thread.worktreePath }],
              ),
            ),
          )),
      getActiveTurnWorkspaces:
        options.projections?.getActiveTurnWorkspaces ?? (() => Effect.succeed([])),
      getCheckoutThreads:
        options.projections?.getCheckoutThreads ??
        ((worktreePath: string) =>
          Ref.get(snapshots).pipe(
            Effect.map((snapshot) =>
              snapshot.threads.flatMap((thread) =>
                thread.worktreePath === worktreePath
                  ? [{ threadId: thread.id, turnActive: false }]
                  : [],
              ),
            ),
          )),
      hasOtherLiveWorktreeOwner: ({ threadId, worktreePath, requiresPersonWritten }) =>
        Effect.gen(function* () {
          const autoSettled = new Set(
            (yield* Ref.get(commands)).map((command) => command.threadId),
          );
          const byId = new Map<string, OrchestrationV2AppThread | SettlementShell>();
          for (const thread of (yield* Ref.get(snapshots)).threads) byId.set(thread.id, thread);
          for (const thread of options.currentThreads ?? []) byId.set(thread.id, thread);
          const shared = [...byId.values()].some(
            (thread) =>
              thread.id !== threadId &&
              thread.worktreePath === worktreePath &&
              thread.archivedAt === null &&
              thread.settledOverride !== "settled" &&
              !autoSettled.has(thread.id) &&
              (requiresPersonWritten !== true ||
                ("hasPersonWrittenMessage" in thread && thread.hasPersonWrittenMessage)) &&
              (isListedThreadLineage(thread.lineage) ||
                byId.get(thread.lineage.parentThreadId ?? "")?.worktreePath !== worktreePath),
          );
          // The yield stands in for the read's I/O, which lets another decision run meanwhile.
          yield* Effect.yieldNow;
          return shared;
        }),
      getThread: (threadId) => {
        if (options.projections) return options.projections.getThread(threadId);
        const thread = options.currentThreads?.find((candidate) => candidate.id === threadId);
        return thread
          ? Effect.succeed(thread)
          : Effect.die(new Error(`Unexpected thread read: ${threadId}`));
      },
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      streamDomainEvents: Stream.fromPubSub(domainEvents).pipe(
        Stream.tap((event) => Queue.offer(observedEvents, event.id)),
      ),
      dispatch,
      getThreadShell: (threadId) =>
        Ref.get(snapshots).pipe(
          Effect.map(
            (snapshot) => snapshot.threads.find((thread) => thread.id === threadId) ?? null,
          ),
        ),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getShell: () => Effect.succeedNone,
    }),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({
      subscribeChanges: PubSub.subscribe(scheduledTaskChanges).pipe(
        Effect.map(Stream.fromSubscription),
      ),
    }),
    Layer.mock(GitVcsDriver.GitVcsDriver)({
      execute,
      executeRemote,
      resolvePrimaryRemoteName: () => gitCall("remote").pipe(Effect.as("origin")),
      resolveDefaultBranchName: () => gitCall("default-branch").pipe(Effect.as("main")),
      fetchRemoteTrackingBranch: ({ remoteBranch }) => gitCall(`fetch ${remoteBranch}`),
    }),
    Layer.mock(GitWorkflowService.GitWorkflowService)({
      unmergedWork: () =>
        Ref.update(unmergedWorkCalls, (count) => count + 1).pipe(
          Effect.andThen(options.beforeUnmergedWork?.() ?? Effect.void),
          Effect.as(
            options.unmergedWork ?? { refName: null, changedFileCount: 0, unmergedCommitCount: 0 },
          ),
        ),
      countUnmergedCommits: ({ baseRef }) =>
        baseRef === UNFETCHED_HEAD
          ? Effect.fail(
              new GitCommandError({
                operation: "test.countUnmergedCommits",
                command: "git",
                cwd: "/worktrees/feature",
                detail: "bad revision",
              }),
            )
          : Effect.succeed(baseRef === WORKTREE_HEAD ? 0 : 1),
      localStatus: () =>
        Effect.succeed({
          isRepo: true,
          hasPrimaryRemote: options.hasPrimaryRemote ?? true,
          isDefaultRef: false,
          refName: options.unmergedWork?.refName ?? null,
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
        }),
      runStackedAction: (input) =>
        Ref.update(stackedActions, (actions) => [...actions, input]).pipe(
          Effect.as({
            action: input.action,
            branch: { status: "skipped_not_requested" },
            commit: { status: "created" },
            push: { status: "pushed" },
            pr: { status: "created", number: 7, url: "https://github.com/owner/repository/pull/7" },
            toast: { title: "Created pull request", cta: { kind: "none" } },
          } satisfies GitRunStackedActionResult),
        ),
    }),
    Layer.mock(TerminalManager.TerminalManager)({
      closeOnSettle: (input) =>
        Queue.offer(closedIdle, input).pipe(Effect.andThen(options.onCloseIdle?.() ?? Effect.void)),
      hasActiveSubprocess: (input) => options.hasActiveSubprocess?.(input) ?? Effect.succeed(false),
    }),
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
      runForThread: (input) =>
        Queue.offer(scriptRuns, input).pipe(
          Effect.andThen(options.onScriptRun?.(input) ?? Effect.void),
          Effect.as({ status: "no-script" } as const),
        ),
    }),
    Layer.mock(GitManager.GitManager)({
      branchPullRequest,
      invalidateStatus: (cwd) => Ref.update(invalidatedCwds, (cwds) => [...cwds, cwd]),
    }),
    Layer.mock(PullRequestService.PullRequestService)({
      summary: pullRequestSummary,
      subscribeMerges: PubSub.subscribe(mergedPullRequests).pipe(
        Effect.map((subscription) => Stream.fromSubscription(subscription)),
      ),
      subscribeRefreshes: Stream.fromPubSub(pullRequestRefreshes),
    }),
    options.park === undefined && options.parkBranchTip === undefined
      ? Layer.empty
      : Layer.succeed(
          ParkedWork.ParkedWork,
          ParkedWork.ParkedWork.of({
            park: options.park ?? (() => Effect.die(new Error("Unexpected park"))),
            parkBranchTip:
              options.parkBranchTip ?? (() => Effect.die(new Error("Unexpected branch park"))),
          }),
        ),
    Layer.succeed(ServerSettings.ServerSettingsService, serverSettings),
    Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
    FileSystem.layerNoop({
      exists: (path) =>
        options.unreadablePaths?.includes(path)
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "exists",
                pathOrDescriptor: path,
              }),
            )
          : Effect.succeed(
              (options.existingWorktreePaths?.includes(path) ?? false) ||
                (path === "/workspace/project/.git" && options.repository?.notARepository !== true),
            ),
    }),
    Path.layer,
  );

  return {
    activation,
    settings,
    snapshots,
    snapshotReadCount,
    settingsReadCount,
    snapshotReads,
    candidateReads,
    commands,
    branchCalls,
    summaryCalls,
    summaryRecovery,
    invalidatedCwds,
    stackedActions,
    pullRequestLinks,
    closedIdle,
    scriptRuns,
    observedEvents,
    gitCalls,
    unmergedWorkCalls,
    repository,
    publishEvent: (event: OrchestrationV2DomainEvent) => PubSub.publish(domainEvents, event),
    scheduledFollowUpThreadIds,
    publishScheduledTaskChange: PubSub.publish(scheduledTaskChanges, undefined),
    updateSettings,
    publishRefresh: PubSub.publish(pullRequestRefreshes, 1),
    publishMerge: PubSub.publish(mergedPullRequests, {
      projectId: PROJECT_ID,
      repository: "owner/repository",
      number: 42,
      mergedAt: NOW,
    }),
    layer: Layer.effect(
      ThreadSettlementService.ThreadSettlementServiceV2,
      ThreadSettlementService.make,
    ).pipe(Layer.provide(layerDependencies)),
  };
});

const startHarness = Effect.fn("startThreadSettlementHarness")(function* (
  reactor: ThreadSettlementService.ThreadSettlementServiceV2["Service"],
  activation: Deferred.Deferred<void>,
  snapshotReads: Queue.Queue<number>,
) {
  yield* reactor.start();
  yield* Deferred.succeed(activation, undefined);
  yield* Queue.take(snapshotReads);
  yield* reactor.drain;
});

const projectionStoreSql = ProjectionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const settledEvent = (thread: OrchestrationV2AppThread): OrchestrationV2DomainEvent => ({
  type: "thread.settled",
  id: EventId.make(`event:settled:${thread.id}`),
  threadId: thread.id,
  occurredAt: DateTime.makeUnsafe(NOW),
  payload: thread,
});

describe("ThreadSettlementServiceV2 worker", () => {
  it.effect("skips settings and PR decisions for recent branchless threads", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const threads = Array.from({ length: 32 }, (_, index) =>
        makeThread(`recent-${index}`, {
          updatedAt: DateTime.makeUnsafe(NOW),
          latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS),
        }),
      );
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(threads),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        assert.deepEqual(yield* Ref.get(fixture.commands), []);
        assert.deepEqual(yield* Ref.get(fixture.branchCalls), []);
        assert.equal(yield* Ref.get(fixture.settingsReadCount), 2);
        yield* fixture.updateSettings({ sidebarAutoSettleAfterDays: 1 });
        yield* Queue.take(fixture.snapshotReads);
        yield* service.drain;
        assert.deepEqual(
          new Set((yield* Ref.get(fixture.commands)).map((command) => command.threadId)),
          new Set(threads.map((thread) => thread.id)),
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
  it.effect("settles a merged pull request stored only in the thread links", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("merged-link", {
        pullRequests: [
          {
            host: "example.test",
            repository: "owner/repository",
            number: 42,
            url: "https://example.test/owner/repository/pull/42",
            source: "manual",
            linkedAt: "2026-08-20T00:00:00.000Z",
            snapshot: {
              state: "merged",
              title: "Pull request",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: NOW,
              syncedAt: NOW,
              mergedAt: NOW,
            },
            stack: null,
          },
        ],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          thread.id,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles an idle thread with an open persisted link on the inactivity sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("open-link", {
        pullRequests: [persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"))],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: 3,
          sidebarAutoSettleKeepPullRequests: false,
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          thread.id,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "settles a clean launched chat as agent-started and holds one with an active chat",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          const launched = {
            launchedFrom: { threadId: ThreadId.make("launcher") },
            status: "completed" as const,
            latestRunCompletedAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
            latestUserMessageAt: null,
          };
          const clean = makeThread("launched-clean", launched);
          const holding = makeThread("launched-holding", {
            ...launched,
            hasActiveLaunchedChat: true,
          });
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([clean, holding]),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              sidebarAutoSettleAfterDays: null,
              sidebarAutoSettleIdleLandedHours: null,
              sidebarAutoSettleOnMerge: false,
              sidebarAutoSettleScheduledThreads: true,
            },
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            expect(
              (yield* Ref.get(fixture.commands)).map((command) => [
                command.threadId,
                command.settledReason,
              ]),
            ).toEqual([[clean.id, "agent_started_complete"]]);
          }).pipe(Effect.provide(fixture.layer));
        }),
      ),
  );

  describe("agent-started chains", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      sidebarAutoSettleAfterDays: null,
      sidebarAutoSettleIdleLandedHours: null,
      sidebarAutoSettleOnMerge: false,
      sidebarAutoSettleScheduledThreads: true,
    };
    const finishedAt = DateTime.makeUnsafe("2026-08-20T00:00:00.000Z");
    const agentStarted = (id: string, overrides: Partial<SettlementShell> = {}) =>
      makeThread(id, {
        startedByScheduledTask: true,
        status: "completed",
        latestRunCompletedAt: finishedAt,
        latestUserMessageAt: null,
        ...overrides,
      });
    const runEnded = (threadId: ThreadId): OrchestrationV2DomainEvent => ({
      type: "run.background-work-cancelled",
      id: EventId.make(`event:run-ended:${threadId}`),
      threadId,
      occurredAt: DateTime.makeUnsafe(NOW),
      payload: { runId: RunId.make(`run:${threadId}`), restartCancelledBackgroundWork: [] },
    });

    it.effect("settles a launcher from its launched child's settle, not the next full sweep", () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          const launcher = agentStarted("launcher", { hasActiveLaunchedChat: true });
          const running = agentStarted("launched-child", {
            startedByScheduledTask: false,
            launchedFrom: { threadId: launcher.id },
            status: "running",
            activityRunStatus: "running",
          });
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([launcher, running]),
            settings,
            currentThreads: [launchedAppThread(running.id, launcher.id)],
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            // The launcher's own turn ends while its launched child still works.
            yield* fixture.publishEvent(runEnded(launcher.id));
            yield* Queue.take(fixture.snapshotReads);
            yield* service.drain;
            assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

            const finished = { ...running, status: "completed" as const, activityRunStatus: null };
            yield* Ref.set(fixture.snapshots, makeSnapshot([launcher, finished]));
            yield* fixture.publishEvent(runEnded(finished.id));
            yield* Queue.take(fixture.snapshotReads);
            yield* service.drain;

            yield* Ref.set(
              fixture.snapshots,
              makeSnapshot([{ ...launcher, hasActiveLaunchedChat: false }]),
            );
            yield* fixture.publishEvent({
              type: "thread.settled",
              id: EventId.make("event:settled:launched-child"),
              threadId: finished.id,
              occurredAt: DateTime.makeUnsafe(NOW),
              payload: launchedAppThread(finished.id, launcher.id),
            });
            yield* Queue.take(fixture.snapshotReads);
            yield* service.drain;

            expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
              finished.id,
              launcher.id,
            ]);
            expect(
              (yield* service.recentDecisions).map(({ threadId, outcome, reason, blockers }) => ({
                threadId,
                outcome,
                reason,
                blockers,
              })),
            ).toEqual([
              {
                threadId: launcher.id,
                outcome: "held",
                reason: "agent-started-blocked",
                blockers: ["launched-chat-active"],
              },
              {
                threadId: finished.id,
                outcome: "settled",
                reason: "agent_started_complete",
                blockers: [],
              },
              {
                threadId: launcher.id,
                outcome: "settled",
                reason: "agent_started_complete",
                blockers: [],
              },
            ]);
          }).pipe(Effect.provide(fixture.layer));
        }),
      ),
    );

    it.effect("records only the rule that settled a blocked agent-started thread", () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          // A person replied, which blocks the agent-started rule; inactivity still settles it.
          const replied = agentStarted("replied", {
            latestUserMessageAt: finishedAt,
            hasPersonWrittenMessage: true,
          });
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([replied]),
            settings: { ...settings, sidebarAutoSettleAfterDays: 7 },
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            yield* service.drain;
            const before = (yield* service.recentDecisions).length;
            // The run that ends changes the thread, so its sweep reads past the startup sweep's settle.
            yield* Ref.set(
              fixture.snapshots,
              makeSnapshot([{ ...replied, updatedAt: DateTime.makeUnsafe(NOW) }]),
            );
            yield* fixture.publishEvent(runEnded(replied.id));
            yield* Queue.take(fixture.snapshotReads);
            yield* service.drain;

            expect(
              (yield* service.recentDecisions)
                .slice(before)
                .map(({ threadId, outcome, reason }) => ({
                  threadId,
                  outcome,
                  reason,
                })),
            ).toEqual([{ threadId: replied.id, outcome: "settled", reason: "inactivity" }]);
          }).pipe(Effect.provide(fixture.layer));
        }),
      ),
    );

    it.effect("settles a thread as soon as its scheduled follow-up ends", () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          const waiting = agentStarted("follow-up-owner", { hasScheduledFollowUp: true });
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([waiting]),
            settings,
            scheduledFollowUpThreadIds: [waiting.id],
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

            yield* Ref.set(
              fixture.snapshots,
              makeSnapshot([{ ...waiting, hasScheduledFollowUp: false }]),
            );
            yield* Ref.set(fixture.scheduledFollowUpThreadIds, []);
            yield* fixture.publishScheduledTaskChange;
            yield* Queue.take(fixture.snapshotReads);
            yield* service.drain;

            expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
              waiting.id,
            ]);
          }).pipe(Effect.provide(fixture.layer));
        }),
      ),
    );
  });

  it.effect("opens a pull request for unmerged worktree work instead of settling it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const unmerged = { refName: "feature", changedFileCount: 1, unmergedCommitCount: 2 };
        const pushed = { refName: "feature", changedFileCount: 0, unmergedCommitCount: 2 };
        const cases = [
          { name: "clean", work: undefined, pr: null, settles: true, opensPr: false },
          { name: "no pull request", work: unmerged, pr: null, settles: false, opensPr: true },
          { name: "pushed to open PR", work: pushed, pr: "open", settles: true, opensPr: false },
          // Commits made after the pull request's head are in no pull request yet.
          { name: "ahead of open PR", work: pushed, pr: "open", settles: false, opensPr: true },
          { name: "unfetched open PR", work: pushed, pr: "open", settles: false, opensPr: true },
          { name: "closed PR", work: pushed, pr: "closed", settles: true, opensPr: false },
          // Work made after the user closed the pull request stays in view without a new one.
          {
            name: "ahead of closed PR",
            work: pushed,
            pr: "closed",
            settles: false,
            opensPr: false,
          },
          {
            name: "edited after closed PR",
            work: unmerged,
            pr: "closed",
            settles: false,
            opensPr: false,
          },
          { name: "setting off", work: unmerged, pr: null, settles: false, opensPr: false },
          { name: "no remote", work: unmerged, pr: null, settles: false, opensPr: false },
          // A done parent no longer lands the work, so its unlanded child stays in view.
          { name: "subagent", work: unmerged, pr: null, settles: false, opensPr: false },
          { name: "linked delegate", work: unmerged, pr: null, settles: false, opensPr: false },
          { name: "landed subagent", work: undefined, pr: null, settles: true, opensPr: false },
          // Before that, agents wrote its prompts, so the agent that started it decides how its
          // own worktree's work lands.
          { name: "delivered subagent", work: unmerged, pr: null, settles: false, opensPr: false },
          // Agents and scheduled runs own how their work lands; auto-settle never publishes it.
          { name: "nobody wrote", work: unmerged, pr: null, settles: false, opensPr: false },
        ] as const;
        for (const testCase of cases) {
          const threadId = ThreadId.make(`worktree-${testCase.name}`);
          const subagent = testCase.name.endsWith("subagent");
          const thread = makeThread(threadId, {
            branch: "feature",
            worktreePath: "/worktrees/feature",
            ...(testCase.name === "nobody wrote" || testCase.name === "linked delegate" || subagent
              ? { hasPersonWrittenMessage: false }
              : {}),
            ...(testCase.name === "linked delegate"
              ? {
                  delegatedFrom: {
                    environmentId: EnvironmentId.make("remote"),
                    threadId: ThreadId.make("remote-parent"),
                    title: "Remote parent",
                  },
                }
              : {}),
            ...(subagent
              ? {
                  lineage: {
                    parentThreadId: ThreadId.make("parent"),
                    relationshipToParent: "subagent",
                    rootThreadId: ThreadId.make("parent"),
                  },
                  ...(testCase.name !== "delivered subagent"
                    ? { parentDone: true }
                    : { parentResultAt: at(-DAY_MS) }),
                }
              : {}),
          });
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([thread]),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              sidebarAutoSettleAfterDays: 3,
              sidebarAutoSettleOpensPullRequests: testCase.name !== "setting off",
            },
            existingWorktreePaths: ["/worktrees/feature"],
            ...(testCase.work === undefined ? {} : { unmergedWork: testCase.work }),
            hasPrimaryRemote: testCase.name !== "no remote",
            branchPullRequest: () =>
              Effect.succeed(
                testCase.pr === null
                  ? null
                  : makeBranchPullRequest(
                      testCase.pr,
                      testCase.name.startsWith("ahead of")
                        ? "pull-request-head"
                        : testCase.name === "unfetched open PR"
                          ? UNFETCHED_HEAD
                          : WORKTREE_HEAD,
                    ),
              ),
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            expect(
              (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
              testCase.name,
            ).toEqual(testCase.settles ? [thread.id] : []);
            expect(
              (yield* Ref.get(fixture.stackedActions)).map((input) => input.action),
              testCase.name,
            ).toEqual(testCase.opensPr ? ["commit_push_pr"] : []);
            expect(yield* Ref.get(fixture.pullRequestLinks), testCase.name).toEqual(
              testCase.opensPr ? [thread.id] : [],
            );
          }).pipe(Effect.provide(fixture.layer));
        }
      }),
    ),
  );

  it.effect("settles an idle finished worktree chat only once its work has landed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const cases = [
          { name: "landed", work: undefined, settles: true },
          {
            name: "uncommitted",
            work: { refName: "f", changedFileCount: 1, unmergedCommitCount: 0 },
            settles: false,
          },
          {
            name: "unlanded commits",
            work: { refName: "f", changedFileCount: 0, unmergedCommitCount: 2 },
            settles: false,
          },
        ] as const;
        for (const testCase of cases) {
          const thread = makeThread(`idle-${testCase.name}`, {
            branch: "f",
            worktreePath: "/worktrees/f",
            status: "completed",
            latestRunCompletedAt: at(-4 * HOUR_MS),
            latestUserMessageAt: at(-5 * HOUR_MS),
          });
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([thread]),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              sidebarAutoSettleAfterDays: null,
              sidebarAutoSettleIdleLandedHours: 3,
              sidebarAutoSettleOpensPullRequests: true,
            },
            existingWorktreePaths: ["/worktrees/f"],
            ...(testCase.work === undefined ? {} : { unmergedWork: testCase.work }),
            branchPullRequest: () => Effect.succeed(null),
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            expect(
              (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
              testCase.name,
            ).toEqual(testCase.settles ? [thread.id] : []);
            // An idle chat is not abandoned, so holding its work never publishes it.
            expect(yield* Ref.get(fixture.stackedActions), testCase.name).toEqual([]);
          }).pipe(Effect.provide(fixture.layer));
        }
      }),
    ),
  );

  const sweepThread = (
    fixture: { readonly snapshotReads: Queue.Queue<number> } & {
      readonly publishEvent: (event: OrchestrationV2DomainEvent) => Effect.Effect<boolean>;
    },
    threadId: ThreadId,
    index: number,
  ) =>
    Effect.gen(function* () {
      const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
      yield* fixture.publishEvent({
        type: "run.background-work-cancelled",
        id: EventId.make(`event:gone:${index}`),
        threadId,
        occurredAt: DateTime.makeUnsafe(NOW),
        payload: { runId: RunId.make("run:gone"), restartCancelledBackgroundWork: [] },
      });
      yield* Queue.take(fixture.snapshotReads);
      yield* service.drain;
    });

  // Every rule that settles a chat on its own, with what makes a chat qualify for it.
  const automaticRules: Record<
    string,
    { readonly settings: ContractServerSettings; readonly thread: Partial<SettlementShell> }
  > = {
    inactivity: {
      settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
      thread: {},
    },
    idle_landed: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        sidebarAutoSettleAfterDays: null,
        sidebarAutoSettleIdleLandedHours: 3,
      },
      thread: {
        status: "completed",
        latestRunCompletedAt: at(-4 * HOUR_MS),
        latestUserMessageAt: at(-5 * HOUR_MS),
      },
    },
    agent_started_complete: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        sidebarAutoSettleAfterDays: null,
        sidebarAutoSettleIdleLandedHours: null,
        sidebarAutoSettleOnMerge: false,
        sidebarAutoSettleScheduledThreads: true,
      },
      thread: {
        startedByScheduledTask: true,
        status: "completed",
        latestRunCompletedAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
        latestUserMessageAt: null,
        hasPersonWrittenMessage: false,
      },
    },
    pull_request: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        sidebarAutoSettleAfterDays: null,
        sidebarAutoSettleOnMerge: true,
      },
      thread: { latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z") },
    },
    delivered: {
      settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
      thread: {
        hasPersonWrittenMessage: false,
        lineage: {
          parentThreadId: ThreadId.make("parent"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("parent"),
        },
        parentDone: true,
      },
    },
  };

  describe("a chat whose worktree folder is gone", () => {
    const TIP = "branch-tip";
    const gone = { branch: "feature", worktreePath: "/worktrees/gone" } as const;
    // The merge rule needs a merged pull request; its head is the tip only when it squashed it.
    const cases = [
      {
        name: "one commit ahead of main",
        repository: { localBranches: { feature: TIP } },
        mergedHead: "earlier-head",
        outcome: "parked",
      },
      {
        name: "only on origin and unlanded",
        repository: { remoteBranches: { feature: TIP } },
        mergedHead: "earlier-head",
        outcome: "parked",
      },
      {
        name: "merged into main",
        repository: { localBranches: { feature: TIP }, landedCommits: [TIP] },
        mergedHead: TIP,
        outcome: "finished",
      },
      {
        name: "squash merged",
        repository: { localBranches: { feature: TIP } },
        mergedHead: TIP,
        outcome: "finished",
      },
      {
        name: "deleted locally and on origin",
        repository: {},
        mergedHead: TIP,
        outcome: "finished",
      },
      {
        name: "failed local git call",
        repository: { failing: ["rev-parse"] },
        mergedHead: TIP,
        outcome: "held",
      },
      {
        name: "failed remote call",
        repository: { failing: ["ls-remote"] },
        mergedHead: TIP,
        outcome: "held",
      },
      // The tip is known, so work that cannot be compared is parked rather than kept in a slot.
      {
        name: "failed comparison",
        repository: { localBranches: { feature: TIP }, failing: ["merge-base"] },
        mergedHead: TIP,
        outcome: "parked",
      },
    ] satisfies ReadonlyArray<{
      readonly name: string;
      readonly repository: FakeRepository;
      readonly mergedHead: string;
      readonly outcome: "parked" | "finished" | "held";
    }>;

    it.effect.each(Object.entries(automaticRules))(
      "%s: settles as finished only once the recorded branch landed",
      ([rule, setup]) =>
        Effect.gen(function* () {
          for (const testCase of cases) {
            yield* TestClock.setTime(Date.parse(NOW));
            const thread = makeThread(`gone-${rule}-${testCase.name}`, {
              ...gone,
              ...setup.thread,
            });
            const parked: Array<ParkedWork.ParkBranchTipInput> = [];
            const fixture = yield* makeHarness({
              snapshot: makeSnapshot([thread]),
              settings: setup.settings,
              repository: testCase.repository,
              branchPullRequest: () =>
                Effect.succeed(
                  rule === "pull_request" || testCase.name === "squash merged"
                    ? makeBranchPullRequest("merged", testCase.mergedHead)
                    : null,
                ),
              parkBranchTip: (input) =>
                Effect.sync(() => parked.push(input)).pipe(
                  Effect.as({
                    status: "parked",
                    sha: input.sha,
                    ref: `refs/t3/parked/${input.threadId}/${input.sha}`,
                    handoff: "not-configured",
                  } as const),
                ),
            });
            yield* Effect.gen(function* () {
              const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
              yield* startHarness(service, fixture.activation, fixture.snapshotReads);
              const reasons = (yield* Ref.get(fixture.commands)).map(
                (command) => command.settledReason,
              );
              expect(
                testCase.outcome === "held"
                  ? reasons
                  : reasons.map((reason) => (reason === "parked" ? "parked" : "finished")),
                testCase.name,
              ).toEqual(testCase.outcome === "held" ? [] : [testCase.outcome]);
              expect(parked, testCase.name).toEqual(
                testCase.outcome === "parked"
                  ? [{ threadId: thread.id, repositoryPath: "/workspace/project", sha: TIP }]
                  : [],
              );
            }).pipe(Effect.provide(fixture.layer));
          }
        }),
    );

    it.effect("settles a chat with no worktree path without any git call", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("no-checkout", { branch: null, worktreePath: null });
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect({
            settled: (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
            gitCalls: yield* Ref.get(fixture.gitCalls),
            unmergedWorkCalls: yield* Ref.get(fixture.unmergedWorkCalls),
            branchCalls: yield* Ref.get(fixture.branchCalls),
          }).toEqual({ settled: [thread.id], gitCalls: [], unmergedWorkCalls: 0, branchCalls: [] });
        }).pipe(Effect.provide(fixture.layer));
      }),
    );

    it.effect("holds an unlanded branch it cannot park and settles it once merged", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("gone-then-merged", gone);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
          repository: { localBranches: { feature: TIP } },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

          yield* Ref.set(fixture.repository, {
            localBranches: { feature: TIP },
            landedCommits: [TIP],
          });
          yield* TestClock.adjust("1 hour");
          yield* sweepThread(fixture, thread.id, 1);
          expect(
            (yield* Ref.get(fixture.commands)).map((command) => [
              command.threadId,
              command.settledReason,
            ]),
          ).toEqual([[thread.id, "inactivity"]]);
        }).pipe(Effect.provide(fixture.layer));
      }),
    );

    it.effect("ends a check that stays unknown as one logged finding", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("gone-unknown", gone);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
          repository: { failing: ["rev-parse"] },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          for (let index = 1; index <= 8; index += 1) {
            yield* TestClock.adjust("1 hour");
            yield* sweepThread(fixture, thread.id, index);
          }
          const checks = (yield* Ref.get(fixture.gitCalls)).filter((call) =>
            call.startsWith("rev-parse"),
          );
          expect({
            settled: yield* Ref.get(fixture.commands),
            checks: checks.length,
            findings: (yield* service.recentDecisions).filter(
              (decision) => decision.reason === "missing-worktree-unknown",
            ).length,
          }).toEqual({ settled: [], checks: 6, findings: 1 });
        }).pipe(Effect.provide(fixture.layer));
      }),
    );

    it.effect("leaves a removed folder's chat to its own branch rather than a live sibling", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const idle = makeThread("gone-shared-idle", gone);
        const live = makeThread("gone-shared-live", {
          ...gone,
          branch: "other",
          latestUserMessageAt: DateTime.makeUnsafe(NOW),
        });
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([idle, live]),
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
          repository: { localBranches: { feature: TIP } },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
        }).pipe(Effect.provide(fixture.layer));
      }),
    );

    it.effect("checks no branch of a project folder that is not a repository", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("gone-no-repository", gone);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
          repository: { localBranches: { feature: TIP }, notARepository: true },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect({
            settled: yield* Ref.get(fixture.commands),
            gitCalls: yield* Ref.get(fixture.gitCalls),
          }).toEqual({ settled: [], gitCalls: [] });
        }).pipe(Effect.provide(fixture.layer));
      }),
    );

    it.effect("rechecks a refused parked settle only on the hourly cadence", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("gone-park-refused", gone);
        const parked: Array<ParkedWork.ParkBranchTipInput> = [];
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
          repository: { localBranches: { feature: TIP } },
          onDispatch: (command) =>
            command.settledReason === "parked"
              ? Effect.die(new Error("work resumed before it was parked"))
              : Effect.void,
          parkBranchTip: (input) =>
            Effect.sync(() => parked.push(input)).pipe(
              Effect.as({
                status: "parked",
                sha: input.sha,
                ref: `refs/t3/parked/${input.threadId}/${input.sha}`,
                handoff: "not-configured",
              } as const),
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          for (let index = 1; index <= 3; index += 1) {
            yield* TestClock.adjust("1 minute");
            yield* sweepThread(fixture, thread.id, index);
          }
          const withinTheHour = parked.length;
          yield* TestClock.adjust("1 hour");
          yield* sweepThread(fixture, thread.id, 4);
          expect({ withinTheHour, afterTheHour: parked.length }).toEqual({
            withinTheHour: 1,
            afterTheHour: 2,
          });
        }).pipe(Effect.provide(fixture.layer));
      }),
    );

    it.effect("parks a removed folder's chat as a checkout no other chat can be using", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("gone-park-removed", gone);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
          repository: { localBranches: { feature: TIP } },
          parkBranchTip: (input) =>
            Effect.succeed({
              status: "parked",
              sha: input.sha,
              ref: `refs/t3/parked/${input.threadId}/${input.sha}`,
              handoff: "not-configured",
            } as const),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;

          yield* startHarness(service, fixture.activation, fixture.snapshotReads);

          expect(
            (yield* Ref.get(fixture.commands)).map((command) => [
              command.settledReason,
              command.checkoutRemoved,
            ]),
          ).toEqual([["parked", true]]);
        }).pipe(Effect.provide(fixture.layer));
      }),
    );

    it.effect("looks up pull requests again once a folder whose check ran out comes back", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("gone-returns", gone);
        const existingWorktreePaths: Array<string> = [];
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: 3,
            sidebarAutoSettleOnMerge: true,
            sidebarAutoSettleKeepPullRequests: true,
          },
          repository: { failing: ["rev-parse"] },
          existingWorktreePaths,
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          for (let index = 1; index <= 6; index += 1) {
            yield* TestClock.adjust("1 hour");
            yield* sweepThread(fixture, thread.id, index);
          }
          const beforeReturn = (yield* Ref.get(fixture.branchCalls)).length;
          existingWorktreePaths.push(gone.worktreePath, `${gone.worktreePath}/.git`);

          yield* TestClock.adjust("1 hour");
          yield* sweepThread(fixture, thread.id, 7);

          expect((yield* Ref.get(fixture.branchCalls)).length).toBeGreaterThan(beforeReturn);
        }).pipe(Effect.provide(fixture.layer));
      }),
    );

    it.effect("looks up no pull request for a folder without .git while its work is held", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("no-git-held", gone);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: 3,
            sidebarAutoSettleOpensPullRequests: false,
            sidebarAutoSettleOnMerge: true,
            sidebarAutoSettleKeepPullRequests: true,
          },
          existingWorktreePaths: [gone.worktreePath],
          unmergedWork: { refName: "feature", changedFileCount: 1, unmergedCommitCount: 2 },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          const afterFirstSweep = (yield* Ref.get(fixture.branchCalls)).length;

          for (let index = 1; index <= 3; index += 1) {
            yield* TestClock.adjust("1 minute");
            yield* sweepThread(fixture, thread.id, index);
          }

          expect({
            settled: yield* Ref.get(fixture.commands),
            lookups: (yield* Ref.get(fixture.branchCalls)).length,
          }).toEqual({ settled: [], lookups: afterFirstSweep });
        }).pipe(Effect.provide(fixture.layer));
      }),
    );

    it.effect("looks up no pull request for a held chat until its hold ends", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("gone-held-lookups", gone);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: 3,
            sidebarAutoSettleOnMerge: true,
            sidebarAutoSettleKeepPullRequests: true,
          },
          repository: { failing: ["rev-parse"] },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          const afterFirstSweep = (yield* Ref.get(fixture.branchCalls)).length;
          for (let index = 1; index <= 3; index += 1) {
            yield* TestClock.adjust("1 minute");
            yield* sweepThread(fixture, thread.id, index);
          }
          expect((yield* Ref.get(fixture.branchCalls)).length).toBe(afterFirstSweep);
        }).pipe(Effect.provide(fixture.layer));
      }),
    );
  });

  describe("a chat that committed in another repository", () => {
    const OTHER_TIP = "other-tip";
    const clean = { branch: "feature", worktreePath: "/worktrees/clean" } as const;
    const commitElsewhere = {
      input: "cd /repos/other && git commit -m 'Fix the inbox'",
      output: "[fix/other 1a2b3c4] Fix the inbox\n 1 file changed, 2 insertions(+)",
    };
    const unlandedElsewhere = { unmergedByFolder: { "/repos/other": { "fix/other": OTHER_TIP } } };
    const settledReasons = (fixture: {
      readonly commands: Ref.Ref<ReadonlyArray<AutoSettleCommand>>;
    }) =>
      Ref.get(fixture.commands).pipe(
        Effect.map((commands) => commands.map((command) => command.settledReason)),
      );

    it.effect.each(Object.entries(automaticRules))(
      "%s: holds the chat until the branch lands, though its own worktree is clean",
      ([rule, setup]) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          const thread = makeThread(`elsewhere-${rule}`, { ...clean, ...setup.thread });
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([thread]),
            settings: setup.settings,
            existingWorktreePaths: [clean.worktreePath],
            gitWrites: [commitElsewhere],
            repository: unlandedElsewhere,
            branchPullRequest: ({ branch }) =>
              Effect.succeed(
                rule === "pull_request" && branch === clean.branch
                  ? makeBranchPullRequest("merged")
                  : null,
              ),
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            expect(yield* settledReasons(fixture)).toEqual([]);
            expect(
              (yield* service.recentDecisions).map(({ reason, detail }) => ({ reason, detail })),
            ).toContainEqual({ reason: "unlanded-branch", detail: "fix/other in /repos/other" });

            yield* Ref.set(fixture.repository, {});
            yield* TestClock.adjust("1 hour");
            yield* sweepThread(fixture, thread.id, 1);
            expect(yield* settledReasons(fixture)).toEqual([rule]);
          }).pipe(Effect.provide(fixture.layer));
        }),
    );

    it.effect("holds without a finding while a repository cannot be listed", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("elsewhere-unreadable", clean);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          settings: automaticRules.inactivity!.settings,
          existingWorktreePaths: [clean.worktreePath],
          gitWrites: [commitElsewhere],
          repository: { ...unlandedElsewhere, failing: ["for-each-ref"] },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect({
            settled: yield* settledReasons(fixture),
            decisions: (yield* service.recentDecisions).map((decision) => decision.reason),
          }).toEqual({ settled: [], decisions: [] });
        }).pipe(Effect.provide(fixture.layer));
      }),
    );

    it.effect("leaves the chat's own branch to the worktree check, with no listing", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("elsewhere-own-branch", clean);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          settings: automaticRules.inactivity!.settings,
          existingWorktreePaths: [clean.worktreePath],
          gitWrites: [{ input: "git commit -m 'Fix'", output: "[feature 1a2b3c4] Fix" }],
          repository: { unmergedByFolder: { [clean.worktreePath]: { feature: OTHER_TIP } } },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect({
            settled: yield* settledReasons(fixture),
            gitCalls: yield* Ref.get(fixture.gitCalls),
          }).toEqual({ settled: ["inactivity"], gitCalls: [] });
        }).pipe(Effect.provide(fixture.layer));
      }),
    );
  });

  it.effect("keeps idle unlinked branch threads with an open PR under retention", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const earlier = "2026-08-19T00:00:00.000Z";
      const openPr = makeThread("idle-open", {
        branch: "open",
        latestUserMessageAt: DateTime.makeUnsafe(earlier),
      });
      const reused = makeThread("idle-reused", { branch: "reused" });
      const link = persistedLink("open", DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"));
      const reusedOwner = makeThread("archived-reused-owner", {
        branch: "reused",
        archivedAt: DateTime.makeUnsafe("2026-07-02T00:00:00.000Z"),
        pullRequests: [
          {
            ...link,
            snapshot: { ...link.snapshot!, state: "merged", mergedAt: "2026-07-01T00:00:00.000Z" },
          },
        ],
      });
      const noPr = makeThread("idle-none", { branch: "none" });
      const merged = makeThread("idle-merged", { branch: "merged" });
      const failed = makeThread("idle-failed", { branch: "failed" });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([openPr, reused, reusedOwner, noPr, merged, failed]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: 3,
          sidebarAutoSettleKeepPullRequests: true,
        },
        branchPullRequest: ({ branch, cwd }, options) =>
          branch === "open"
            ? Effect.succeed(makeBranchPullRequest("open"))
            : branch === "reused"
              ? Effect.succeed(
                  options?.freshGitState === true
                    ? { ...makeBranchPullRequest("open"), number: 43 }
                    : { ...makeBranchPullRequest("merged"), mergedAt: "2026-07-01T00:00:00.000Z" },
                )
              : branch === "merged"
                ? Effect.succeed({ ...makeBranchPullRequest("merged"), mergedAt: earlier })
                : branch === "failed"
                  ? Effect.fail(
                      new GitManagerError({
                        operation: "branchPullRequest",
                        cwd,
                        detail: "failed",
                      }),
                    )
                  : Effect.succeed(null),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId).toSorted(),
        ).toEqual([failed.id, merged.id, noPr.id]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  // The checkout guard resolves the path it observes, so the parked worktree has to exist.
  const parkWorktree = process.cwd();
  const parkedResult: ParkedWork.ParkResult = {
    status: "parked",
    sha: "abc",
    ref: "refs/t3/parked/x/abc",
    handoff: "not-configured",
  };
  const idleThread = (id: string, idleHours = 13, overrides: Partial<SettlementShell> = {}) => {
    const activityAt = DateTime.makeUnsafe(Date.parse(NOW) - idleHours * 3_600_000);
    return makeThread(id, {
      branch: "feature",
      worktreePath: parkWorktree,
      updatedAt: activityAt,
      latestUserMessageAt: activityAt,
      ...overrides,
    });
  };
  const parkHarness = (thread: SettlementShell, options: Partial<HarnessOptions>) =>
    makeHarness({
      snapshot: makeSnapshot([thread]),
      settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoParkIdleHours: 12 },
      existingWorktreePaths: [parkWorktree, `${parkWorktree}/.git`],
      unmergedWork: { refName: "feature", changedFileCount: 1, unmergedCommitCount: 2 },
      currentThreads: [appThread(thread.id, null, parkWorktree)],
      ...options,
    });
  /** Runs one startup sweep and reports what parking was asked, sent and logged. */
  const sweepOnce = Effect.fnUntraced(function* (
    thread: SettlementShell,
    options: Partial<HarnessOptions> & { readonly result?: ParkedWork.ParkResult } = {},
  ) {
    const parks: ParkedWork.ParkInput[] = [];
    const fixture = yield* parkHarness(thread, {
      park: (input) =>
        Effect.sync(() => {
          parks.push(input);
          return options.result ?? parkedResult;
        }),
      ...options,
    });
    return yield* Effect.gen(function* () {
      const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
      yield* startHarness(service, fixture.activation, fixture.snapshotReads);
      return {
        parks: parks.length,
        settled: (yield* Ref.get(fixture.commands)).map((command) => command.settledReason),
        decisions: (yield* service.recentDecisions).map((decision) => decision.reason),
      };
    }).pipe(Effect.provide(fixture.layer));
  });

  it.effect("parks a worktree chat that stayed open past the idle threshold", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      expect(yield* sweepOnce(idleThread("park-idle"))).toEqual({
        parks: 1,
        settled: ["parked"],
        decisions: ["parked"],
      });
    }),
  );

  it.effect("leaves a held parking open and records why", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const outcome = yield* sweepOnce(idleThread("park-held"), {
        result: { status: "held", reason: "handoff-failed", detail: "tracker down" },
      });
      expect(outcome).toEqual({ parks: 1, settled: [], decisions: ["park-held-handoff-failed"] });
    }),
  );

  it.effect("does not park a chat whose branch in another repository has not landed", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const outcome = yield* sweepOnce(idleThread("park-elsewhere"), {
        gitWrites: [
          {
            input: "git -C /repos/other push -u origin HEAD",
            output: " * [new branch]      HEAD -> fix/other",
          },
        ],
        repository: { unmergedByFolder: { "/repos/other": { "fix/other": "other-tip" } } },
      });
      expect(outcome.parks).toBe(0);
      expect(outcome.settled).toEqual([]);
      expect(outcome.decisions).toContain("park-held-unlanded-branch");
    }),
  );

  it.effect("holds a thread folder that is not a single checkout", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const outcome = yield* sweepOnce(idleThread("park-layout"), {
        existingWorktreePaths: [parkWorktree],
      });
      expect(outcome).toEqual({
        parks: 0,
        settled: [],
        decisions: ["park-held-unsupported-layout"],
      });
    }),
  );

  it.effect("does not park a chat that is recent, busy, owes work or shares its worktree", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const shared = idleThread("park-shared");
      const cases = [
        { name: "recent", thread: idleThread("park-recent", 1), options: {} },
        {
          name: "queued work",
          thread: idleThread("park-queued", 13, { hasPendingScheduledWork: true }),
          options: {},
        },
        {
          name: "scheduled follow-up",
          thread: idleThread("park-follow-up", 13, { hasScheduledFollowUp: true }),
          options: {},
        },
        {
          name: "launched chat",
          thread: idleThread("park-launcher", 13, { hasActiveLaunchedChat: true }),
          options: {},
        },
        {
          name: "terminal command",
          thread: idleThread("park-busy"),
          options: { hasActiveSubprocess: () => Effect.succeed(true) },
        },
        {
          name: "shared worktree",
          thread: shared,
          options: {
            currentThreads: [
              appThread(shared.id, null, parkWorktree),
              appThread(ThreadId.make("park-other-owner"), null, parkWorktree),
            ],
          },
        },
      ];
      for (const testCase of cases) {
        const outcome = yield* sweepOnce(testCase.thread, testCase.options);
        expect(outcome.parks, testCase.name).toBe(0);
        expect(outcome.settled, testCase.name).toEqual([]);
      }
    }),
  );

  it.effect("does not park a chat the other rules settle", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const outcome = yield* sweepOnce(idleThread("park-landed", 48), {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoParkIdleHours: 12,
          sidebarAutoSettleAfterDays: 1,
        },
        unmergedWork: { refName: "feature", changedFileCount: 0, unmergedCommitCount: 0 },
      });
      expect(outcome.parks).toBe(0);
      expect(outcome.settled).toHaveLength(1);
      expect(outcome.settled).not.toContain("parked");
    }),
  );

  it.effect("sees a chat that wakes while its terminals are inspected", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = idleThread("park-woke-in-inspection");
      let current = thread;
      const outcome = yield* sweepOnce(thread, {
        projections: {
          getSettlementCandidates: () => Effect.sync(() => [current]),
          getThread: () => Effect.succeed(appThread(thread.id, null, parkWorktree)),
        } as unknown as ProjectionStore.ProjectionStoreV2Shape,
        hasActiveSubprocess: () =>
          Effect.sync(() => {
            current = idleThread("park-woke-in-inspection", 0);
            return false;
          }),
      });
      expect(outcome.parks).toBe(0);
      expect(outcome.settled).toEqual([]);
    }),
  );

  it.effect("does not settle a chat that changed while it was being parked", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = idleThread("park-woke-in-park");
      let current = thread;
      const stillIdle: boolean[] = [];
      const outcome = yield* sweepOnce(thread, {
        projections: {
          getSettlementCandidates: () => Effect.sync(() => [current]),
          getThread: () => Effect.succeed(appThread(thread.id, null, parkWorktree)),
          hasOtherLiveWorktreeOwner: () => Effect.succeed(false),
        } as unknown as ProjectionStore.ProjectionStoreV2Shape,
        park: (input) =>
          Effect.gen(function* () {
            current = idleThread("park-woke-in-park", 0);
            stillIdle.push(yield* input.stillIdle);
            return parkedResult;
          }),
      });
      expect(stillIdle).toEqual([false]);
      expect(outcome.settled).toEqual([]);
      expect(outcome.decisions).toEqual(["park-held-wake-raced"]);
    }),
  );

  it.effect("publishes nothing for a chat that changed after the sweep read it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = idleThread("park-stale-publisher", 72);
      const fixture = yield* parkHarness(thread, {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoParkIdleHours: null,
          sidebarAutoSettleAfterDays: 1,
          sidebarAutoSettleOpensPullRequests: true,
        },
        hasPrimaryRemote: true,
        projections: {
          // The sweep's read still shows the open chat; a park has settled it since.
          getSettlementCandidates: (threadId?: ThreadId) =>
            Effect.succeed(threadId === undefined ? [thread] : []),
          getThread: () => Effect.succeed(appThread(thread.id, null, parkWorktree)),
          hasOtherLiveWorktreeOwner: () => Effect.succeed(false),
        } as unknown as ProjectionStore.ProjectionStoreV2Shape,
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect(yield* Ref.get(fixture.stackedActions)).toEqual([]);
        expect(yield* Ref.get(fixture.commands)).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("does not park while another chat in the worktree is working", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = idleThread("park-parent");
      const sideId = ThreadId.make("park-side-chat");
      const bindings = (turnActive: boolean) =>
        ({
          // Parking reads one checkout; the whole-machine reads are not mocked.
          getCheckoutThreads: () =>
            Effect.succeed([
              { threadId: thread.id, turnActive: false },
              { threadId: sideId, turnActive },
            ]),
          getThreadWorktreePaths: () => Effect.die("parking read every binding"),
          getActiveTurnWorkspaces: () => Effect.die("parking read every active turn"),
          getSettlementCandidates: () => Effect.succeed([thread]),
          getThread: () => Effect.succeed(appThread(thread.id, null, parkWorktree)),
          hasOtherLiveWorktreeOwner: () => Effect.succeed(false),
        }) as unknown as ProjectionStore.ProjectionStoreV2Shape;
      const running = yield* sweepOnce(thread, { projections: bindings(true) });
      expect(running.parks).toBe(0);
      const command = yield* sweepOnce(thread, {
        projections: bindings(false),
        hasActiveSubprocess: (input) => Effect.succeed(input.threadId === sideId),
      });
      expect(command.parks).toBe(0);
      const idle = yield* sweepOnce(thread, { projections: bindings(false) });
      expect(idle.parks).toBe(1);
    }),
  );

  it.effect("waits for a command in a terminal that settling would close", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const outcome = yield* sweepOnce(idleThread("park-stop-on-settle"), {
        hasActiveSubprocess: (input) => Effect.succeed(input.includeStopOnSettle === true),
      });
      expect(outcome.parks).toBe(0);
      expect(outcome.settled).toEqual([]);
    }),
  );

  // Whatever uses a checkout passes the same guard a park observes, so each kind of user is
  // interleaved with a park here; each production entry point has its own admission test.
  const use = withWorkspaceProcessStart(Effect.void, [parkWorktree]);

  it.effect.each([
    "a use of the checkout during the handoff",
    "one after the last terminal inspection",
    "storage cleanup removing the checkout",
  ] as const)("leaves a chat open for %s", (user) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      let parked = false;
      let used = false;
      const outcome = yield* Effect.scoped(
        Effect.gen(function* () {
          if (user === "storage cleanup removing the checkout") {
            const remove = yield* observeWorkspaceStarts(parkWorktree);
            expect(yield* remove).toBeNull();
          }
          return yield* sweepOnce(idleThread("park-guarded"), {
            park: () =>
              (user === "a use of the checkout during the handoff" ? use : Effect.void).pipe(
                Effect.andThen(Effect.sync(() => (parked = true))),
                Effect.as(parkedResult),
              ),
            // The inspection after the handoff is the last one: input then is not seen by it.
            hasActiveSubprocess: () =>
              Effect.suspend(() => {
                if (user !== "one after the last terminal inspection" || !parked || used)
                  return Effect.succeed(false);
                used = true;
                return use.pipe(Effect.as(false), Effect.orDie);
              }),
          });
        }),
      );
      expect(parked).toBe(true);
      expect(outcome).toMatchObject({ settled: [], decisions: ["park-held-wake-raced"] });
    }),
  );

  it.effect("makes a use of the checkout wait for the settle commit", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const order: string[] = [];
      let waiting: Fiber.Fiber<unknown> | undefined;
      const outcome = yield* sweepOnce(idleThread("park-committing"), {
        onDispatch: () =>
          Effect.gen(function* () {
            waiting = yield* Effect.forkDetach(
              use.pipe(Effect.andThen(Effect.sync(() => order.push("use")))),
              { startImmediately: true },
            );
            yield* letAdmissionsRun;
            order.push("settle");
          }).pipe(Effect.orDie),
      });
      yield* Fiber.join(waiting!);
      expect(outcome.settled).toEqual(["parked"]);
      expect(order).toEqual(["settle", "use"]);
    }),
  );

  it.effect("closes no terminal of a parked chat, so none can lose a command typed late", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const parked = appThread("park-terminals", "settled", parkWorktree, {
        settledReason: "parked",
      });
      const marker = appThread("park-terminals-marker", "settled");
      const fixture = yield* parkHarness(idleThread(parked.id, 1), {
        currentThreads: [parked, marker],
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(parked));
        // Events are handled in order, so the marker closing first means the parked chat did not.
        yield* fixture.publishEvent(settledEvent(marker));
        expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: marker.id });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("does not auto-settle a thread whose terminal has an active subprocess", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("active-terminal");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: 3,
        },
        hasActiveSubprocess: ({ threadId }) => Effect.succeed(threadId === thread.id),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles only the project opted in while environment settlement is disabled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("project-opt-in", {
        latestRunCompletedAt: DateTime.makeUnsafe("2026-08-25T00:00:00.000Z"),
      });
      const other = makeThread("environment-off", { projectId: ProjectId.make("other-project") });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread, other]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleIdleLandedHours: null,
          sidebarAutoSettleOnMerge: false,
          projectSettingsOverrides: { [PROJECT_ID]: { sidebarAutoSettleAfterDays: 2 } },
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        const commands = yield* Ref.get(fixture.commands);
        expect(commands.map((command) => command.threadId)).toEqual([thread.id]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles a closed pull request only in the project whose merge rule is on", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const optedIn = makeThread("closed-opted-in", { branch: "feature" });
      const optedOut = makeThread("closed-opted-out", {
        branch: "feature",
        projectId: ProjectId.make("other-project"),
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([optedIn, optedOut]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleIdleLandedHours: null,
          sidebarAutoSettleOnMerge: false,
          projectSettingsOverrides: { [PROJECT_ID]: { sidebarAutoSettleOnMerge: true } },
        },
        branchPullRequest: () => Effect.succeed(makeBranchPullRequest("closed")),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        const commands = yield* Ref.get(fixture.commands);
        expect(commands.map((command) => command.threadId)).toEqual([optedIn.id]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("stops settling the rest of a sweep once auto-settlement is turned off", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      // Sweeps settle 8 threads at a time, so the ninth starts after a dispatch turned it off.
      const threads = Array.from({ length: 9 }, (_, index) => makeThread(`idle-${index}`));
      let disable: Effect.Effect<unknown> = Effect.void;
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(threads),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
        onDispatch: () => disable,
      });
      disable = fixture.updateSettings({ sidebarAutoSettleAfterDays: null });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        const settled = (yield* Ref.get(fixture.commands)).map((command) => command.threadId);
        expect(settled).not.toContain(threads[8]!.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "drains idle subagents of a settled parent and retries busy children without PR lookups",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const parent = appThread("subagent-parent", "settled");
        const child = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) => ({
          ...appThread(id, null),
          branch: "feature",
          lineage: {
            rootThreadId: parent.id,
            parentThreadId: parent.id,
            relationshipToParent: "subagent" as const,
          },
          ...overrides,
        });
        const empty = child("empty");
        const recent = child("recent");
        const busy = child("busy");
        const marker = appThread("marker", "settled");
        for (const thread of [
          parent,
          empty,
          recent,
          busy,
          marker,
          child("pinned", { pinnedAt: DateTime.makeUnsafe(NOW) }),
          child("opted-out", { autoSettleDisabledAt: DateTime.makeUnsafe(NOW) }),
        ]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        const run = (threadId: ThreadId, status: "running" | "completed"): OrchestrationV2Run => ({
          id: RunId.make(`run:${threadId}`),
          threadId,
          ordinal: 1,
          providerInstanceId: parent.providerInstanceId,
          modelSelection: parent.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`message:${threadId}`),
          rootNodeId: null,
          activeAttemptId: null,
          status,
          requestedAt: DateTime.makeUnsafe(NOW),
          startedAt: DateTime.makeUnsafe(NOW),
          completedAt: status === "completed" ? DateTime.makeUnsafe(NOW) : null,
          checkpointId: null,
          contextHandoffId: null,
        });
        for (const payload of [run(recent.id, "completed"), run(busy.id, "running")]) {
          yield* store.apply({
            type: "run.created",
            id: EventId.make(`created:${payload.id}`),
            threadId: payload.threadId,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload,
          });
        }
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
          onDispatch: (command) =>
            store.getThread(command.threadId).pipe(
              Effect.flatMap((thread) =>
                store.apply(
                  settledEvent({
                    ...thread,
                    settledOverride: "settled",
                    settledAt: DateTime.makeUnsafe(NOW),
                  }),
                ),
              ),
              Effect.orDie,
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          const commands = yield* Ref.get(fixture.commands);
          expect(commands.map((command) => command.threadId).toSorted()).toEqual([
            empty.id,
            recent.id,
          ]);
          for (const command of commands) {
            expect(command.snapshotAt).toEqual(DateTime.makeUnsafe(NOW));
            expect(command.settledAt).toBeUndefined();
          }
          const finished: OrchestrationV2DomainEvent = {
            type: "run.updated",
            id: EventId.make("busy:completed"),
            threadId: busy.id,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload: run(busy.id, "completed"),
          };
          yield* store.apply(finished);
          yield* fixture.publishEvent(finished);
          // Cleanup of the following event marks delivery of the run event before draining.
          yield* fixture.publishEvent(settledEvent(marker));
          expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: marker.id });
          yield* service.drain;
          expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
            empty.id,
            recent.id,
            busy.id,
          ]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          expect(yield* Ref.get(fixture.summaryCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("settles a finished subagent whose pinned parent never settles", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const parent = { ...appThread("pinned-parent", null), pinnedAt: DateTime.makeUnsafe(NOW) };
      const child = {
        ...appThread("finished-child", null),
        lineage: {
          rootThreadId: parent.id,
          parentThreadId: parent.id,
          relationshipToParent: "subagent" as const,
        },
      };
      for (const thread of [parent, child]) {
        yield* store.apply({
          type: "thread.created",
          id: EventId.make(`created:${thread.id}`),
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload: thread,
        });
      }
      const run: OrchestrationV2Run = {
        id: RunId.make(`run:${child.id}`),
        threadId: child.id,
        ordinal: 1,
        providerInstanceId: parent.providerInstanceId,
        modelSelection: parent.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${child.id}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: DateTime.makeUnsafe(NOW),
        startedAt: DateTime.makeUnsafe(NOW),
        completedAt: DateTime.makeUnsafe(NOW),
        checkpointId: null,
        contextHandoffId: null,
      };
      yield* store.apply({
        type: "run.created",
        id: EventId.make(`created:${run.id}`),
        threadId: child.id,
        occurredAt: DateTime.makeUnsafe(NOW),
        payload: run,
      });
      yield* store.apply({
        type: "subagent.updated",
        id: EventId.make(`subagent:${child.id}`),
        threadId: parent.id,
        occurredAt: DateTime.makeUnsafe(NOW),
        payload: {
          id: NodeId.make(`node:subagent:${child.id}`),
          threadId: parent.id,
          runId: RunId.make(`run:${parent.id}`),
          parentNodeId: NodeId.make(`node:${parent.id}`),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: parent.providerInstanceId,
          providerThreadId: null,
          childThreadId: child.id,
          nativeTaskRef: null,
          prompt: "Finish work",
          title: "Finished child",
          model: null,
          status: "completed",
          result: "Done",
          startedAt: DateTime.makeUnsafe(NOW),
          completedAt: DateTime.makeUnsafe(NOW),
          updatedAt: DateTime.makeUnsafe(NOW),
        },
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        projections: store,
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* service.drain;
        expect(yield* Ref.get(fixture.commands)).toEqual([
          expect.objectContaining({ type: "thread.auto-settle", threadId: child.id }),
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect(
    "manual parent settlement drains hidden children with automatic settlement disabled",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const parent = appThread("manual-parent", null);
        const child = {
          ...appThread("manual-child", null),
          branch: "feature",
          lineage: {
            rootThreadId: parent.id,
            parentThreadId: parent.id,
            relationshipToParent: "subagent" as const,
          },
        };
        const marker = appThread("marker", "settled");
        for (const thread of [parent, child, marker]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
          onDispatch: (command) =>
            store.getThread(command.threadId).pipe(
              Effect.flatMap((thread) =>
                store.apply(
                  settledEvent({
                    ...thread,
                    settledOverride: "settled",
                    settledAt: DateTime.makeUnsafe(NOW),
                  }),
                ),
              ),
              Effect.orDie,
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect(yield* Ref.get(fixture.commands)).toEqual([]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          // Avoid a settings-change sweep: the parent event must trigger the child dispatch.
          yield* Ref.set(fixture.settings, {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: null,
            sidebarAutoSettleIdleLandedHours: null,
            sidebarAutoSettleOnMerge: false,
          });
          const event = settledEvent({
            ...parent,
            settledOverride: "settled",
            settledAt: DateTime.makeUnsafe(NOW),
          });
          yield* store.apply(event);
          yield* fixture.publishEvent(event);
          yield* fixture.publishEvent(settledEvent(marker));
          expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: parent.id });
          expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: marker.id });
          yield* service.drain;
          expect(yield* Ref.get(fixture.commands)).toEqual([
            expect.objectContaining({
              type: "thread.auto-settle",
              threadId: child.id,
              snapshotAt: child.updatedAt,
            }),
          ]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          expect(yield* Ref.get(fixture.summaryCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect(
    "settles a finished task delegated from a linked environment, which has no parent here",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const delegated: OrchestrationV2AppThread = {
          ...appThread("delegated-here", null),
          branch: "feature",
          delegatedFrom: {
            environmentId: EnvironmentId.make("environment-elsewhere"),
            threadId: ThreadId.make("parent-elsewhere"),
            title: "Parent",
          },
        };
        const ordinary = { ...appThread("ordinary", null), branch: "feature" };
        const waiting = (["queueHeldByRepoCap", "queueHeldByUpdateDrain"] as const).map((hold) => ({
          hold,
          thread: { ...delegated, id: ThreadId.make(hold) },
        }));
        for (const thread of [delegated, ordinary, ...waiting.map((entry) => entry.thread)]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        for (const { hold, thread } of waiting) {
          yield* store.apply({
            type: "run.created",
            id: EventId.make(`queued:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: {
              id: RunId.make(`run:${thread.id}`),
              threadId: thread.id,
              ordinal: 1,
              providerInstanceId: thread.providerInstanceId,
              modelSelection: thread.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make(`message:${thread.id}`),
              rootNodeId: null,
              activeAttemptId: null,
              status: "queued",
              queueHeld: true,
              [hold]: true,
              requestedAt: thread.createdAt,
              startedAt: null,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          });
        }
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: null,
            sidebarAutoSettleIdleLandedHours: null,
            sidebarAutoSettleOnMerge: false,
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* service.drain;
          expect(yield* Ref.get(fixture.commands)).toEqual([
            expect.objectContaining({
              type: "thread.auto-settle",
              threadId: delegated.id,
              snapshotAt: delegated.updatedAt,
            }),
          ]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect(
    "coalesces bulk cleanup wakes and still drains children discovered during a sweep",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sweepStarted = yield* Deferred.make<void>();
        const releaseSweep = yield* Deferred.make<void>();
        const childSettled = yield* Deferred.make<void>();
        const parent = appThread("bulk-parent", null);
        const child = {
          ...appThread("bulk-child", null),
          lineage: {
            parentThreadId: parent.id,
            rootThreadId: parent.id,
            relationshipToParent: "subagent" as const,
          },
        };
        const marker = appThread("bulk-marker", "settled");
        const parents = [
          parent,
          ...Array.from({ length: 233 }, (_, i) => appThread(`bulk-parent-${i}`, null)),
        ];
        for (const thread of [...parents, child, marker]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        let blockNextSweep = false;
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: null,
            sidebarAutoSettleIdleLandedHours: null,
            sidebarAutoSettleOnMerge: false,
          },
          projections: {
            ...store,
            getSettlementCandidates: (threadId) =>
              Effect.gen(function* () {
                const candidates = yield* store.getSettlementCandidates(threadId);
                if (blockNextSweep) {
                  blockNextSweep = false;
                  yield* Deferred.succeed(sweepStarted, undefined);
                  yield* Deferred.await(releaseSweep);
                }
                return candidates;
              }),
          },
          onDispatch: (command): Effect.Effect<void> =>
            Effect.gen(function* () {
              const thread = yield* store.getThread(command.threadId);
              const event = settledEvent({
                ...thread,
                settledOverride: "settled",
                settledAt: DateTime.makeUnsafe(NOW),
              });
              yield* store.apply(event);
              yield* fixture.publishEvent(event);
              yield* Deferred.succeed(childSettled, undefined);
            }).pipe(Effect.orDie),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* Ref.set(fixture.candidateReads, []);
          blockNextSweep = true;
          yield* fixture.publishEvent(settledEvent(marker));
          yield* Deferred.await(sweepStarted);

          for (const [i, thread] of parents.entries()) {
            const type = (["thread.settled", "thread.archived", "thread.deleted"] as const)[i % 3]!;
            const event: OrchestrationV2DomainEvent = {
              type,
              id: EventId.make(`bulk:${thread.id}`),
              threadId: thread.id,
              occurredAt: DateTime.makeUnsafe(NOW),
              payload: {
                ...thread,
                ...(type === "thread.settled"
                  ? { settledOverride: "settled" as const, settledAt: DateTime.makeUnsafe(NOW) }
                  : type === "thread.archived"
                    ? { archivedAt: DateTime.makeUnsafe(NOW) }
                    : { deletedAt: DateTime.makeUnsafe(NOW) }),
              },
            };
            yield* store.apply(event);
            yield* fixture.publishEvent(event);
          }
          const markDelivery = (id: string) =>
            fixture
              .publishEvent({
                type: "thread.created",
                id: EventId.make(id),
                threadId: marker.id,
                occurredAt: marker.createdAt,
                payload: marker,
              })
              .pipe(
                // The next event is observed only after the previous handler has finished enqueueing.
                Effect.andThen(
                  Queue.take(fixture.observedEvents).pipe(
                    Effect.repeat({ until: (seen) => seen === id }),
                  ),
                ),
              );
          yield* markDelivery("bulk-delivered");
          yield* Deferred.succeed(releaseSweep, undefined);
          yield* Deferred.await(childSettled);
          yield* markDelivery("child-delivered");
          yield* service.drain;

          // Three full sweeps, each on the background readers.
          expect(yield* Ref.get(fixture.candidateReads)).toEqual(
            Array.from({ length: 3 }, () => ({ threadId: undefined, background: true })),
          );
          expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
            child.id,
          ]);
          expect((yield* store.getThread(child.id)).settledOverride).toBe("settled");
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          expect(yield* Ref.get(fixture.summaryCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("looks up a branch in its worktree only while the worktree has .git", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("linked-worktree", {
            branch: "linked",
            worktreePath: "/worktrees/linked",
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
          }),
          // A folder that outlived its .git makes git fail with not_a_repository.
          makeThread("emptied-worktree", {
            branch: "emptied",
            worktreePath: "/worktrees/emptied",
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
          }),
        ]),
        existingWorktreePaths: [
          "/worktrees/linked",
          "/worktrees/linked/.git",
          "/worktrees/emptied",
        ],
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        const cwdByBranch = Object.fromEntries(
          (yield* Ref.get(fixture.branchCalls)).map((call) => [call.branch, call.cwd]),
        );
        expect(cwdByBranch).toEqual({
          linked: "/worktrees/linked",
          emptied: "/workspace/project",
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("does not settle a thread whose worktree cannot be checked", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(
          [
            makeThread("unreadable-worktree", {
              branch: "unreadable",
              worktreePath: "/worktrees/unreadable",
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            }),
            // A merged linked pull request still needs the branch recheck before settling.
            makeThread("unreadable-linked-worktree", {
              branch: "feature",
              worktreePath: "/worktrees/unreadable-linked",
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
              linkedPullRequest: {
                projectId: PROJECT_ID,
                repository: "owner/repository",
                number: 41,
                url: "https://example.test/owner/repository/pull/41",
              },
            }),
            makeThread("readable-worktree", {
              branch: "readable",
              worktreePath: "/worktrees/readable",
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            }),
          ],
          [
            {
              ...makeProject(),
              repositoryIdentity: {
                canonicalKey: "example.test/owner/repository",
                locator: {
                  source: "git-remote",
                  remoteName: "origin",
                  remoteUrl: "https://example.test/owner/repository.git",
                },
                provider: SourceControlProviderKind.make("github"),
                owner: "owner",
                name: "repository",
              },
            },
          ],
        ),
        existingWorktreePaths: ["/worktrees/readable", "/worktrees/readable/.git"],
        unreadablePaths: ["/worktrees/unreadable/.git", "/worktrees/unreadable-linked/.git"],
        pullRequestSummary: (input) =>
          Effect.succeed({
            ...makePullRequestSummary({ ...input, state: "merged" }),
            mergedAt: NOW,
          }),
        branchPullRequest: (input) =>
          input.cwd.startsWith("/worktrees/unreadable")
            ? Effect.die(new Error("git: permission denied"))
            : Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          ThreadId.make("readable-worktree"),
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("reevaluates immediately after a pull request merge", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const periodicLookupStarted = yield* Deferred.make<void>();
      const releasePeriodicLookup = yield* Deferred.make<void>();
      const mergedThreadSettled = yield* Deferred.make<void>();
      const branchLookupCount = yield* Ref.make(0);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("merged-in-app", {
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "Owner/Repository",
              number: 42,
              url: "https://example.test/owner/repository/pull/42",
            },
          }),
          makeThread("slow-periodic-lookup", {
            branch: "another-feature",
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
          }),
        ]),
        branchPullRequest: () =>
          Ref.updateAndGet(branchLookupCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.succeed(makeBranchPullRequest("open"))
                : Deferred.succeed(periodicLookupStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releasePeriodicLookup)),
                    Effect.as(makeBranchPullRequest("open")),
                  ),
            ),
          ),
        onDispatch: () => Deferred.succeed(mergedThreadSettled, undefined),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.updateSettings({ sidebarAutoSettleAfterDays: 4 });
        yield* Deferred.await(periodicLookupStarted);

        yield* fixture.publishMerge;
        yield* Deferred.await(mergedThreadSettled);

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [ThreadId.make("merged-in-app")],
        );
        yield* Deferred.succeed(releasePeriodicLookup, undefined);
        yield* reactor.drain;
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles a merged thread when its background work ends, during a slow full sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const periodicLookupStarted = yield* Deferred.make<void>();
      const releasePeriodicLookup = yield* Deferred.make<void>();
      const settled = yield* Deferred.make<void>();
      const branchLookupCount = yield* Ref.make(0);
      const mergedLink: NonNullable<SettlementShell["pullRequests"]>[number] = {
        ...persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z")),
        snapshot: {
          state: "merged",
          title: "Pull request",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: NOW,
          syncedAt: NOW,
          mergedAt: NOW,
        },
      };
      const waiting = makeThread("waiting-on-subagent", {
        pullRequests: [mergedLink],
        pendingBackgroundTasks: [{ taskId: "child", kind: "subagent", description: "Review" }],
      });
      const slow = makeThread("slow-periodic-lookup", {
        branch: "another-feature",
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([waiting, slow]),
        branchPullRequest: () =>
          Ref.updateAndGet(branchLookupCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.succeed(makeBranchPullRequest("open"))
                : Deferred.succeed(periodicLookupStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releasePeriodicLookup)),
                    Effect.as(makeBranchPullRequest("open")),
                  ),
            ),
          ),
        onDispatch: () => Deferred.succeed(settled, undefined),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
        yield* fixture.updateSettings({ sidebarAutoSettleAfterDays: 4 });
        yield* Deferred.await(periodicLookupStarted);

        yield* Ref.set(
          fixture.snapshots,
          makeSnapshot([{ ...waiting, pendingBackgroundTasks: [] }, slow]),
        );
        yield* fixture.publishEvent({
          type: "run.background-work-cancelled",
          id: EventId.make("event:background-ended"),
          threadId: waiting.id,
          occurredAt: DateTime.makeUnsafe(NOW),
          payload: { runId: RunId.make("run:waiting"), restartCancelledBackgroundWork: [] },
        });
        yield* Deferred.await(settled);

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [waiting.id],
        );
        yield* Deferred.succeed(releasePeriodicLookup, undefined);
        yield* reactor.drain;
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles a stopped thread while another thread's lookup is slow", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const slowLookupStarted = yield* Deferred.make<void>();
      const releaseSlowLookup = yield* Deferred.make<void>();
      const settled = yield* Deferred.make<void>();
      const branchLookupCount = yield* Ref.make(0);
      const recent = DateTime.makeUnsafe("2026-08-27T00:00:00.000Z");
      const slow = makeThread("slow-lookup", { branch: "feature", latestUserMessageAt: recent });
      const merged = makeThread("merged", {
        latestUserMessageAt: recent,
        pullRequests: [
          {
            ...persistedLink("open", recent),
            snapshot: {
              state: "merged",
              title: "Pull request",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: NOW,
              syncedAt: NOW,
              mergedAt: NOW,
            },
          },
        ],
        pendingBackgroundTasks: [{ taskId: "child", kind: "subagent", description: "Review" }],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([slow, merged]),
        branchPullRequest: () =>
          Ref.updateAndGet(branchLookupCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.succeed(makeBranchPullRequest("open"))
                : Deferred.succeed(slowLookupStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseSlowLookup)),
                    Effect.as(makeBranchPullRequest("open")),
                  ),
            ),
          ),
        onDispatch: () => Deferred.succeed(settled, undefined),
      });
      const backgroundEnded = (threadId: ThreadId): OrchestrationV2DomainEvent => ({
        type: "run.background-work-cancelled",
        id: EventId.make(`event:background-ended:${threadId}`),
        threadId,
        occurredAt: DateTime.makeUnsafe(NOW),
        payload: { runId: RunId.make(`run:${threadId}`), restartCancelledBackgroundWork: [] },
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(backgroundEnded(slow.id));
        yield* Deferred.await(slowLookupStarted);
        // More events for the slow thread coalesce into one more pass, not more sweeps.
        for (let index = 0; index < 9; index++) {
          yield* fixture.publishEvent(backgroundEnded(slow.id));
        }

        yield* Ref.set(
          fixture.snapshots,
          makeSnapshot([slow, { ...merged, pendingBackgroundTasks: [] }]),
        );
        yield* fixture.publishEvent(backgroundEnded(merged.id));
        yield* Deferred.await(settled);

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [merged.id],
        );
        yield* Deferred.succeed(releaseSlowLookup, undefined);
        yield* reactor.drain;
        // The startup sweep, the first per-thread sweep, and one coalesced rerun.
        assert.strictEqual(yield* Ref.get(branchLookupCount), 3);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each([
    { kind: "an unlinked", linked: false },
    { kind: "a quiet linked", linked: true },
  ])("settles $kind branch thread its agent merged from a shell, past the cache", ({ linked }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("shell-merged", {
        branch: "saved-feature",
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        ...(linked
          ? {
              branchPullRequest: {
                projectId: PROJECT_ID,
                repository: "owner/repository",
                number: 42,
                url: "https://example.test/owner/repository/pull/42",
              },
            }
          : {}),
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        // The host already merged it; only a fresh read sees that past the cached open lookup.
        branchPullRequest: (_input, lookupOptions) =>
          Effect.succeed(makeBranchPullRequest(lookupOptions?.refresh ? "merged" : "open")),
        pullRequestSummary: (input, readOptions) =>
          Effect.succeed({
            ...makePullRequestSummary({
              ...input,
              state: readOptions?.bypassCache ? "merged" : "open",
              updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS)),
            }),
            ...(readOptions?.bypassCache ? { mergedAt: NOW } : {}),
          }),
      });
      const at = DateTime.makeUnsafe(NOW);
      const runId = RunId.make("run:shell-merged");
      const runEnded: OrchestrationV2DomainEvent = {
        type: "run.background-work-cancelled",
        id: EventId.make("event:shell-merged:run-ended"),
        threadId: thread.id,
        occurredAt: at,
        payload: { runId, restartCancelledBackgroundWork: [] },
      };

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(runEnded);
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

        yield* fixture.publishEvent({
          type: "turn-item.updated",
          id: EventId.make("event:shell-merged:command"),
          threadId: thread.id,
          runId,
          occurredAt: at,
          payload: {
            id: TurnItemId.make("item:shell-merged:command"),
            threadId: thread.id,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: at,
            completedAt: at,
            updatedAt: at,
            type: "command_execution",
            input: "gh pr merge 42 --squash",
          },
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [thread.id],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("looks up a merged branch held for unmerged work only once per hold", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("held-work", {
          branch: "feature",
          worktreePath: "/worktrees/feature",
          latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        });
        const lookups: Array<Parameters<GitManager.GitManager["Service"]["branchPullRequest"]>[1]> =
          [];
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleOpensPullRequests: false },
          // Branch lookups run in the worktree only while it has .git.
          existingWorktreePaths: ["/worktrees/feature", "/worktrees/feature/.git"],
          unmergedWork: { refName: "feature", changedFileCount: 1, unmergedCommitCount: 2 },
          branchPullRequest: (_input, lookupOptions) =>
            Effect.sync(() => lookups.push(lookupOptions)).pipe(
              Effect.as(makeBranchPullRequest("merged")),
            ),
        });
        const sweepThread = (index: number) =>
          Effect.gen(function* () {
            const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            yield* fixture.publishEvent({
              type: "run.background-work-cancelled",
              id: EventId.make(`event:held-work:${index}`),
              threadId: thread.id,
              occurredAt: DateTime.makeUnsafe(NOW),
              payload: { runId: RunId.make("run:held-work"), restartCancelledBackgroundWork: [] },
            });
            yield* Queue.take(fixture.snapshotReads);
            yield* reactor.drain;
          });

        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
          // The settling lookup and the unmerged-work check read fresh git state before acting.
          expect(lookups).toEqual([
            { refresh: false, confirmTerminal: false },
            { freshGitState: true },
            { freshGitState: true },
          ]);
          yield* sweepThread(1);
          expect(lookups).toHaveLength(3);
          yield* TestClock.adjust("1 hour");
          yield* sweepThread(2);
          expect(lookups.length).toBeGreaterThan(3);
          assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
  );

  it.effect("settles one of two chats sharing a dirty worktree and checks it with the other", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const launcher = makeThread("shared-a", {
          branch: "feature",
          worktreePath: "/worktrees/feature",
        });
        const threads = [
          launcher,
          makeThread("shared-b", {
            branch: "feature",
            worktreePath: "/worktrees/feature",
            launchedFrom: { threadId: launcher.id },
          }),
        ];
        const lookups: Array<Parameters<GitManager.GitManager["Service"]["branchPullRequest"]>[1]> =
          [];
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot(threads),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: 3,
            sidebarAutoSettleOpensPullRequests: false,
          },
          existingWorktreePaths: ["/worktrees/feature"],
          unmergedWork: { refName: "feature", changedFileCount: 1, unmergedCommitCount: 2 },
          // The yield stands in for git's I/O, which lets the other thread's check run meanwhile.
          branchPullRequest: (_input, lookupOptions) =>
            Effect.sync(() => lookups.push(lookupOptions)).pipe(
              Effect.andThen(Effect.yieldNow),
              Effect.as(null),
            ),
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          // Whichever decides first leaves the worktree to the other, which stays for its work.
          expect(lookups).toEqual([{ freshGitState: true }]);
          expect(yield* Ref.get(fixture.commands)).toHaveLength(1);
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
  );

  it.effect(
    "a thread nobody wrote in does not hold back the pull request of one sharing its worktree",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          const scheduled = makeThread("shared-scheduled", {
            branch: "feature",
            worktreePath: "/worktrees/feature",
            updatedAt: DateTime.makeUnsafe("2026-08-19T00:00:00.000Z"),
            hasPersonWrittenMessage: false,
          });
          const written = makeThread("shared-written", {
            branch: "feature",
            worktreePath: "/worktrees/feature",
          });
          const fixture = yield* makeHarness({
            // The user's thread decides first, while the scheduled run is still live beside it.
            snapshot: makeSnapshot([written, scheduled]),
            settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
            existingWorktreePaths: ["/worktrees/feature"],
            unmergedWork: { refName: "feature", changedFileCount: 1, unmergedCommitCount: 2 },
          });

          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            // A check of the same worktree in flight keeps the other thread for one sweep at most.
            yield* fixture.publishEvent({
              type: "run.background-work-cancelled",
              id: EventId.make("event:shared-written"),
              threadId: written.id,
              occurredAt: DateTime.makeUnsafe(NOW),
              payload: {
                runId: RunId.make("run:shared-written"),
                restartCancelledBackgroundWork: [],
              },
            });
            yield* Queue.take(fixture.snapshotReads);
            yield* service.drain;
            const openedFor = (yield* Ref.get(fixture.stackedActions)).map(
              (input) => input.threadId,
            );
            expect(new Set(openedFor)).toEqual(new Set([written.id]));
            // The scheduled run settles first and leaves its worktree to the user's thread.
            expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
              scheduled.id,
            ]);
          }).pipe(Effect.provide(fixture.layer));
        }),
      ),
  );

  it.effect(
    "a chat a person wrote in leaves its pull request to another one still live there",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          const first = makeThread("shared-first", {
            branch: "feature",
            worktreePath: "/worktrees/feature",
          });
          const second = makeThread("shared-second", {
            branch: "feature",
            worktreePath: "/worktrees/feature",
          });
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([first, second]),
            settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
            existingWorktreePaths: ["/worktrees/feature"],
            unmergedWork: { refName: "feature", changedFileCount: 1, unmergedCommitCount: 2 },
          });

          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            // The first settles while the second is live; the second, now last, opens the one PR.
            expect((yield* Ref.get(fixture.stackedActions)).map((input) => input.threadId)).toEqual(
              [second.id],
            );
            expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
              first.id,
            ]);
          }).pipe(Effect.provide(fixture.layer));
        }),
      ),
  );

  it.effect("a chat keeps a shared worktree when another one defers to it during its check", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const checking = makeThread("shared-checking", {
          branch: "feature",
          worktreePath: "/worktrees/feature",
        });
        const deferring = makeThread("shared-deferring", {
          branch: "feature",
          worktreePath: "/worktrees/feature",
          hasPersonWrittenMessage: false,
        });
        const deferred = yield* Deferred.make<void>();
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([checking, deferring]),
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
          existingWorktreePaths: ["/worktrees/feature"],
          // The check reads a clean worktree, but only after the other chat has deferred to it.
          beforeUnmergedWork: () => Deferred.await(deferred),
          onDispatch: (command) =>
            command.threadId === deferring.id ? Deferred.succeed(deferred, undefined) : Effect.void,
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          // The deferring chat may have left work after the check looked, so the checker stays.
          expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
            deferring.id,
          ]);
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
  );

  it.effect("checks a thread nobody wrote in again as soon as the settings change", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("unwritten-held", {
          branch: "feature",
          worktreePath: "/worktrees/feature",
          hasPersonWrittenMessage: false,
        });
        const lookups: Array<Parameters<GitManager.GitManager["Service"]["branchPullRequest"]>[1]> =
          [];
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
          existingWorktreePaths: ["/worktrees/feature"],
          unmergedWork: { refName: "feature", changedFileCount: 1, unmergedCommitCount: 2 },
          branchPullRequest: (_input, lookupOptions) =>
            Effect.sync(() => lookups.push(lookupOptions)).pipe(Effect.as(null)),
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect(lookups).toEqual([{ freshGitState: true }]);
          yield* fixture.updateSettings({ sidebarAutoSettleAfterDays: 2 });
          yield* Queue.take(fixture.snapshotReads);
          yield* service.drain;
          expect(lookups).toEqual([{ freshGitState: true }, { freshGitState: true }]);
          assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
          assert.deepStrictEqual(yield* Ref.get(fixture.stackedActions), []);
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
  );

  it.effect(
    "settles branch threads on a pull request merge without waiting for the next sweep",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const state = yield* Ref.make<"open" | "merged">("open");
        const mergedThreadSettled = yield* Deferred.make<void>();
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([
            makeThread("branch-thread", {
              branch: "saved-feature",
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            }),
          ]),
          branchPullRequest: () => Ref.get(state).pipe(Effect.map(makeBranchPullRequest)),
          onDispatch: () => Deferred.succeed(mergedThreadSettled, undefined),
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
          assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
          assert.deepStrictEqual(yield* Ref.get(fixture.invalidatedCwds), []);

          yield* Ref.set(state, "merged");
          yield* fixture.publishMerge;
          yield* Deferred.await(mergedThreadSettled);

          assert.deepStrictEqual(
            (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
            [ThreadId.make("branch-thread")],
          );
          assert.deepStrictEqual(yield* Ref.get(fixture.invalidatedCwds), ["/workspace/project"]);
          yield* reactor.drain;
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("reads a quiet open branch pull request every 5 minutes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("active-branch", {
            branch: "feature",
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            branchPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 42,
              url: "https://example.test/owner/repository/pull/42",
            },
          }),
        ]),
        pullRequestSummary: (input) =>
          Effect.succeed(
            makePullRequestSummary({
              ...input,
              state: "open",
              updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS)),
            }),
          ),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);

        for (let minute = 0; minute < 4; minute++) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
        }
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);

        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);

        // An app merge the host completes later sends only a refresh; reads stay on the minute
        // cadence while the pull request still reads open.
        yield* fixture.publishRefresh;
        for (const expected of [3, 4]) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, expected);
        }
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each([
    { when: "after", mergeDuringRead: false },
    { when: "during", mergeDuringRead: true },
  ])(
    "a merge $when a quiet pull request's read, while its thread is not a candidate, rereads it next sweep",
    ({ mergeDuringRead }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("busy-branch", {
          branch: "feature",
          latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
          branchPullRequest: {
            projectId: PROJECT_ID,
            repository: "owner/repository",
            number: 42,
            url: "https://example.test/owner/repository/pull/42",
          },
        });
        const readStarted = yield* Deferred.make<void>();
        const releaseRead = yield* Deferred.make<void>();
        if (!mergeDuringRead) yield* Deferred.succeed(releaseRead, undefined);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          pullRequestSummary: (input) =>
            Deferred.succeed(readStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseRead)),
              Effect.as(
                makePullRequestSummary({
                  ...input,
                  state: "open",
                  updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS)),
                }),
              ),
            ),
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* reactor.start();
          yield* Deferred.succeed(fixture.activation, undefined);
          yield* Queue.take(fixture.snapshotReads);
          yield* Deferred.await(readStarted);
          if (!mergeDuringRead) yield* reactor.drain;
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);

          yield* Ref.set(fixture.snapshots, makeSnapshot([]));
          yield* fixture.publishMerge;
          yield* Queue.take(fixture.snapshotReads);
          yield* Deferred.succeed(releaseRead, undefined);
          yield* reactor.drain;

          yield* Ref.set(fixture.snapshots, makeSnapshot([thread]));
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("rereads a branch without a pull request less often the longer its thread idles", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const recent = makeThread("recent-branch", {
        branch: "recent-feature",
        latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - 30 * 60 * 1_000),
      });
      const old = makeThread("old-branch", {
        branch: "old-feature",
        latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS),
      });
      const fixture = yield* makeHarness({ snapshot: makeSnapshot([recent, old]) });
      const branches = Ref.get(fixture.branchCalls).pipe(
        Effect.map((calls) => calls.map((call) => call.branch).sort()),
      );

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        for (let minute = 1; minute <= 29; minute += 1) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
        }
        assert.deepStrictEqual(yield* branches, ["old-feature", "recent-feature"]);

        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(yield* branches, [
          "old-feature",
          "recent-feature",
          "recent-feature",
        ]);

        // Work ending in the thread reads its branch at once.
        yield* fixture.publishEvent({
          type: "run.background-work-cancelled",
          id: EventId.make("event:old-branch:run-ended"),
          threadId: old.id,
          occurredAt: DateTime.makeUnsafe(NOW),
          payload: { runId: RunId.make("run:old-branch"), restartCancelledBackgroundWork: [] },
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(yield* branches, [
          "old-feature",
          "old-feature",
          "recent-feature",
          "recent-feature",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a sweep looks up a few branches without a pull request, not every one", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const threads = Array.from({ length: 10 }, (_, index) =>
        makeThread(`idle-${index}`, {
          branch: `idle-${index}`,
          latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - (index + 10) * 60 * 1_000),
        }),
      );
      const fixture = yield* makeHarness({ snapshot: makeSnapshot(threads) });
      const branches = Ref.get(fixture.branchCalls).pipe(
        Effect.map((calls) => calls.map((call) => call.branch).sort()),
      );

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        // The most recently active first, then the rest in turn, each once.
        assert.deepStrictEqual(yield* branches, ["idle-0", "idle-1", "idle-2", "idle-3"]);
        for (let minute = 1; minute <= 5; minute += 1) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
        }
        assert.deepStrictEqual(
          yield* branches,
          threads.map((thread) => thread.branch),
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a merged branch PR that cannot settle its thread rereads no git state", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const freshReads = yield* Ref.make(0);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("worked-after-merge", {
            branch: "merged-feature",
            latestResumingMessageAt: DateTime.makeUnsafe("2026-08-28T06:00:00.000Z"),
          }),
        ]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
        branchPullRequest: (_input, lookupOptions) =>
          Ref.update(
            freshReads,
            (count) => count + (readsFreshGitState(lookupOptions) ? 1 : 0),
          ).pipe(
            Effect.as({
              ...makeBranchPullRequest("merged"),
              mergedAt: "2026-08-27T00:00:00.000Z",
            }),
          ),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        assert.strictEqual((yield* Ref.get(fixture.branchCalls)).length, 2);
        assert.strictEqual(yield* Ref.get(freshReads), 0);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a remembered merged branch PR settles only after fresh git state agrees", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const freshState = yield* Ref.make<"open" | "merged">("open");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([makeThread("merged-branch", { branch: "merged-feature" })]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
        branchPullRequest: (_input, lookupOptions) =>
          readsFreshGitState(lookupOptions)
            ? Ref.get(freshState).pipe(Effect.map(makeBranchPullRequest))
            : Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

        yield* Ref.set(freshState, "merged");
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [ThreadId.make("merged-branch")],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a merge does not settle threads linked to an unrelated pull request", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const mergedThreadSettled = yield* Deferred.make<void>();
      const mergeLookupStarted = yield* Deferred.make<void>();
      const releaseMergeLookup = yield* Deferred.make<void>();
      const lookupCount = yield* Ref.make(0);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("merged-in-app", {
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 42,
              url: "https://example.test/owner/repository/pull/42",
            },
          }),
          makeThread("unrelated-linked", {
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 99,
              url: "https://example.test/owner/repository/pull/99",
            },
          }),
        ]),
        pullRequestSummary: (input) =>
          Ref.updateAndGet(lookupCount, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 3 ? Deferred.succeed(mergeLookupStarted, undefined) : Effect.void,
            ),
            Effect.tap((count) => (count === 3 ? Deferred.await(releaseMergeLookup) : Effect.void)),
            Effect.map(() => makePullRequestSummary({ ...input, state: "open" })),
          ),
        onDispatch: () => Deferred.succeed(mergedThreadSettled, undefined),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

        yield* fixture.publishMerge;
        yield* Deferred.await(mergeLookupStarted);
        yield* Deferred.await(mergedThreadSettled);
        yield* Deferred.succeed(releaseMergeLookup, undefined);
        yield* reactor.drain;

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [ThreadId.make("merged-in-app")],
        );
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.summaryCalls))
            .map((call) => call.number)
            .toSorted((left, right) => left - right),
          [42, 99, 99],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
  it.effect("settles an unlinked branch thread its agent merged from a shell, past the cache", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const settled = yield* Deferred.make<void>();
        const thread = makeThread("shell-merged", {
          branch: "saved-feature",
          latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        });
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          // The host already merged it; only a fresh read sees that past the cached open lookup.
          branchPullRequest: (_input, lookupOptions) =>
            Effect.succeed(makeBranchPullRequest(lookupOptions?.refresh ? "merged" : "open")),
          onDispatch: () => Deferred.succeed(settled, undefined),
        });
        const at = DateTime.makeUnsafe(NOW);
        const runId = RunId.make("run:shell-merged");
        const runEnded: OrchestrationV2DomainEvent = {
          type: "run.background-work-cancelled",
          id: EventId.make("event:shell-merged:run-ended"),
          threadId: thread.id,
          occurredAt: at,
          payload: { runId, restartCancelledBackgroundWork: [] },
        };

        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
          yield* fixture.publishEvent(runEnded);
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
          assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

          yield* fixture.publishEvent({
            type: "turn-item.updated",
            id: EventId.make("event:shell-merged:command"),
            threadId: thread.id,
            runId,
            occurredAt: at,
            payload: {
              id: TurnItemId.make("item:shell-merged:command"),
              threadId: thread.id,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: null,
              startedAt: at,
              completedAt: at,
              updatedAt: at,
              type: "command_execution",
              input: "gh pr merge 42 --squash",
            },
          });
          yield* Deferred.await(settled);
          assert.deepStrictEqual(
            (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
            [thread.id],
          );
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
  );

  describe("delegated children", () => {
    const nowMs = Date.parse(NOW);
    const minutesAgo = (minutes: number) => DateTime.makeUnsafe(nowMs - minutes * 60_000);
    const parentId = ThreadId.make("parent");
    const resultAt = minutesAgo(1);
    const ranAt = minutesAgo(2);
    // A delegate_task child in its parent's worktree whose run produced the parent's result.
    const child = (id: string, overrides: Partial<SettlementShell> = {}) =>
      makeThread(id, {
        lineage: {
          parentThreadId: parentId,
          relationshipToParent: "subagent",
          rootThreadId: parentId,
        },
        createdBy: "agent",
        creationSource: "mcp",
        worktreePath: "/worktrees/parent",
        parentWorktreePath: "/worktrees/parent",
        updatedAt: resultAt,
        latestUserMessageAt: minutesAgo(10),
        latestRunId: RunId.make(`run:${id}`),
        latestRunRequestedAt: minutesAgo(10),
        latestRunStartedAt: minutesAgo(10),
        latestRunCompletedAt: ranAt,
        status: "completed",
        parentResultAt: resultAt,
        parentResultKey: `task:${id}:hash`,
        hasPersonWrittenMessage: false,
        ...overrides,
      });
    const delivered = child("delivered");
    const native = child("native", {
      creationSource: "provider",
      latestUserMessageAt: null,
      latestRunId: null,
      latestRunRequestedAt: null,
      latestRunStartedAt: null,
      latestRunCompletedAt: null,
      status: "idle",
    });
    // Its parent is done too, so it settles with the parent, lookup-free, but on its result. The
    // recheck then needs the parent still done, so a reopened parent keeps it.
    const parentDone = child("parent-done", { parentDone: true });
    // The parent's latest task on these has no result, or the child ran again after it.
    const keptActive = [
      child("failed", { status: "failed", parentResultAt: null, parentResultKey: null }),
      child("interrupted", { status: "interrupted", parentResultAt: null, parentResultKey: null }),
      child("ran-again", { latestRunCompletedAt: DateTime.makeUnsafe(nowMs) }),
      child("waiting", {
        status: "waiting",
        activityRunStatus: "waiting",
        latestRunCompletedAt: null,
      }),
      child("queued", { status: "queued", latestRunCompletedAt: null }),
      child("own-worktree", { worktreePath: "/worktrees/own" }),
    ];

    it.effect("settles children whose parent holds their result and keeps the rest active", () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(nowMs);
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([delivered, native, parentDone, ...keptActive]),
            settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
            existingWorktreePaths: ["/worktrees/parent", "/worktrees/own"],
            // The parent's worktree has work to land; it, not its children, keeps it in view.
            unmergedWork: { refName: "feature", changedFileCount: 1, unmergedCommitCount: 2 },
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            const settled = (yield* Ref.get(fixture.commands)).map((command) => ({
              threadId: command.threadId,
              settledAt: command.settledAt,
              parentResultKey: command.parentResultKey,
              settledReason: command.settledReason,
              rule: command.commandId.split(":").slice(0, 2).join(":"),
            }));
            const onResult = { rule: "server:settle-delivered-child", settledReason: "delivered" };
            expect(
              settled.toSorted((left, right) => left.threadId.localeCompare(right.threadId)),
            ).toEqual([
              {
                threadId: delivered.id,
                settledAt: ranAt,
                parentResultKey: "task:delivered:hash",
                ...onResult,
              },
              {
                threadId: native.id,
                settledAt: resultAt,
                parentResultKey: "task:native:hash",
                ...onResult,
              },
              {
                threadId: parentDone.id,
                settledAt: ranAt,
                parentResultKey: undefined,
                ...onResult,
              },
            ]);
          }).pipe(Effect.provide(fixture.layer));
        }),
      ),
    );

    it.effect("keeps a delivered own-worktree child active without any pull request work", () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(nowMs);
          const own = child("own-delivered", { worktreePath: "/worktrees/own" });
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([own]),
            // The user wrote in the thread and the setting is on, so only the delivery rule can stop it.
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              sidebarAutoSettleAfterDays: 3,
              sidebarAutoSettleOpensPullRequests: true,
            },
            existingWorktreePaths: ["/worktrees/own"],
            unmergedWork: { refName: "feature", changedFileCount: 1, unmergedCommitCount: 2 },
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
            assert.deepStrictEqual(yield* Ref.get(fixture.branchCalls), []);
            assert.deepStrictEqual(yield* Ref.get(fixture.stackedActions), []);
          }).pipe(Effect.provide(fixture.layer));
        }),
      ),
    );

    it.effect("settles a child on its result while automatic settlement is off", () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(nowMs);
          const idle = makeThread("idle-branch", { branch: "feature" });
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([idle, delivered]),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              sidebarAutoSettleAfterDays: null,
              sidebarAutoSettleIdleLandedHours: null,
              sidebarAutoSettleOnMerge: false,
            },
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
              delivered.id,
            ]);
            assert.deepStrictEqual(yield* Ref.get(fixture.branchCalls), []);
          }).pipe(Effect.provide(fixture.layer));
        }),
      ),
    );

    it.effect("settles a child as soon as its parent records the result", () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(nowMs);
          const waiting = child("awaiting-result", { parentResultAt: null, parentResultKey: null });
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([waiting]),
            settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
            yield* Ref.set(
              fixture.snapshots,
              makeSnapshot([
                {
                  ...waiting,
                  parentResultAt: resultAt,
                  parentResultKey: "task:awaiting-result:hash",
                },
              ]),
            );
            yield* fixture.publishEvent({
              type: "subagent.updated",
              id: EventId.make("event:task-completed"),
              threadId: parentId,
              runId: RunId.make("run:parent"),
              nodeId: NodeId.make("node:task"),
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: ProviderInstanceId.make("codex"),
              occurredAt: resultAt,
              payload: {
                id: NodeId.make("node:task"),
                threadId: parentId,
                runId: RunId.make("run:parent"),
                parentNodeId: NodeId.make("node:parent"),
                origin: "app_owned",
                createdBy: "agent",
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                providerThreadId: null,
                childThreadId: waiting.id,
                nativeTaskRef: null,
                prompt: "Do the work",
                title: "Task",
                model: null,
                status: "completed",
                result: "Done",
                startedAt: minutesAgo(10),
                completedAt: resultAt,
                updatedAt: resultAt,
              },
            });
            yield* Queue.take(fixture.snapshotReads);
            yield* service.drain;
            expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
              waiting.id,
            ]);
          }).pipe(Effect.provide(fixture.layer));
        }),
      ),
    );
  });

  it.effect("a merge does not settle a local thread on the branch of another thread's PR", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const mergedLink = {
        ...persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z")),
        snapshot: {
          ...persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z")).snapshot!,
          state: "merged" as const,
          mergedAt: NOW,
        },
      };
      const owner = makeThread("pr-owner", { branch: "feature", pullRequests: [mergedLink] });
      const sibling = makeThread("local-sibling", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      });
      const cachedSibling = makeThread("cached-sibling", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        branchPullRequest: {
          projectId: PROJECT_ID,
          repository: "owner/repository",
          number: 42,
          url: "https://example.test/owner/repository/pull/42",
        },
      });
      const legacyOwner = makeThread("legacy-owner", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        linkedPullRequest: cachedSibling.branchPullRequest,
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([owner, sibling, legacyOwner, cachedSibling]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleOnMerge: true,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleIdleLandedHours: null,
        },
        branchPullRequest: () => Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishMerge;
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        expect(
          [
            ...new Set((yield* Ref.get(fixture.commands)).map((command) => command.threadId)),
          ].toSorted(),
        ).toEqual([legacyOwner.id, owner.id].toSorted());
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
  it.effect("an archived thread's pull request does not settle a local thread on its branch", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const link = persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"));
      const owner = makeThread("archived-owner", {
        branch: "feature",
        archivedAt: DateTime.makeUnsafe("2026-08-29T00:00:00.000Z"),
        pullRequests: [
          { ...link, snapshot: { ...link.snapshot!, state: "merged", mergedAt: NOW } },
        ],
      });
      const sibling = makeThread("local-sibling", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([owner, sibling]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleOnMerge: true,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleIdleLandedHours: null,
        },
        branchPullRequest: () => Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishMerge;
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        expect(yield* Ref.get(fixture.commands)).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
});

describe("ThreadSettlementServiceV2 terminals", () => {
  it.effect.each(["re-engaged", "deleted"] as const)(
    "skips settlement actions for a thread %s before the event ran",
    (state) =>
      Effect.gen(function* () {
        const settled = appThread("stale-thread", "settled", "/worktrees/stale");
        const current =
          state === "re-engaged"
            ? { ...settled, settledOverride: "active" as const }
            : { ...settled, deletedAt: DateTime.makeUnsafe(NOW) };
        const marker = appThread("marker-thread", "settled", "/worktrees/marker");
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads: [current, marker],
          existingWorktreePaths: ["/worktrees/stale", "/worktrees/marker"],
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* fixture.publishEvent(settledEvent(settled));
          yield* fixture.publishEvent(settledEvent(marker));
          assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: marker.id });
          assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("runs the settle script in the thread's own worktree", () =>
    Effect.gen(function* () {
      const warnings: string[] = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(JSON.stringify(message));
      });
      const shared = appThread("shared-checkout-thread", "settled");
      const missing = appThread("removed-worktree-thread", "settled", "/worktrees/removed");
      const parent = appThread("parent-thread", "active", "/worktrees/parent");
      // The parent still works in this worktree, so a side chat there leaves the settle action to it.
      const sideChat: OrchestrationV2AppThread = {
        ...appThread("side-chat-thread", "settled", "/worktrees/parent"),
        lineage: {
          parentThreadId: parent.id,
          rootThreadId: parent.id,
          relationshipToParent: "fork",
          sideChat: true,
        },
      };
      const worktree = appThread("worktree-thread", "settled", "/worktrees/thread");
      const scriptless = makeProject(ProjectId.make("scriptless-project"));
      const missingScriptless = {
        ...appThread("removed-worktree-scriptless-thread", "settled", "/worktrees/scriptless"),
        projectId: scriptless.id,
      };
      const teardown = {
        id: "teardown",
        name: "Teardown",
        command: "docker compose down",
        icon: "configure",
        runOnWorktreeCreate: false,
        runOnSettle: true,
      } as const;
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([], [{ ...makeProject(), scripts: [teardown] }, scriptless]),
        currentThreads: [shared, missing, missingScriptless, parent, sideChat, worktree],
        existingWorktreePaths: ["/worktrees/thread", "/worktrees/parent"],
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(shared));
        yield* fixture.publishEvent(settledEvent(missing));
        yield* fixture.publishEvent(settledEvent(sideChat));
        yield* fixture.publishEvent(settledEvent(missingScriptless));
        yield* fixture.publishEvent(settledEvent(worktree));
        const run = yield* Queue.take(fixture.scriptRuns);
        assert.strictEqual(run.threadId, worktree.id);
        assert.strictEqual(run.worktreePath, "/worktrees/thread");
        assert.strictEqual(run.trigger, "settle");
        // A removed worktree skips a configured settle script; the log is its only trace.
        assert.strictEqual(warnings.length, 1);
        assert.include(warnings[0], missing.id);
        assert.include(warnings[0], "/worktrees/removed");
      }).pipe(
        Effect.provide(
          fixture.layer.pipe(
            Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
          ),
        ),
      );
    }),
  );

  it.effect("leaves the settle script to the last live chat in a shared worktree", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const launcher = appThread("launcher-thread", "settled", "/worktrees/shared");
        const launched: OrchestrationV2AppThread = {
          ...appThread("launched-thread", "active", "/worktrees/shared"),
          launchedFrom: { threadId: launcher.id },
        };
        const marker = appThread("marker-thread", "settled", "/worktrees/marker");
        const currentThreads = [launcher, launched, marker];
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads,
          existingWorktreePaths: ["/worktrees/shared", "/worktrees/marker"],
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* fixture.publishEvent(settledEvent(launcher));
          yield* fixture.publishEvent(settledEvent(marker));
          assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
          const settledLaunched = appThread("launched-thread", "settled", "/worktrees/shared");
          currentThreads[1] = settledLaunched;
          yield* fixture.publishEvent(settledEvent(settledLaunched));
          assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, launched.id);
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
  );

  it.effect.each(["re-engaged", "deleted"] as const)(
    "skips the settle script for a thread %s while its shells close",
    (state) =>
      Effect.gen(function* () {
        const settled = appThread("stale-thread", "settled", "/worktrees/stale");
        const marker = appThread("marker-thread", "settled", "/worktrees/marker");
        const currentThreads = [settled, marker];
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads,
          existingWorktreePaths: ["/worktrees/stale", "/worktrees/marker"],
          onCloseIdle: () =>
            Effect.sync(() => {
              currentThreads[0] =
                state === "re-engaged"
                  ? { ...settled, settledOverride: "active" }
                  : { ...settled, deletedAt: DateTime.makeUnsafe(NOW) };
            }),
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* fixture.publishEvent(settledEvent(settled));
          yield* fixture.publishEvent(settledEvent(marker));
          assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("skips the settle script for a subagent in its parent's worktree", () =>
    Effect.gen(function* () {
      const parent = appThread("subagent-parent", "settled", "/worktrees/parent");
      const subagent = (id: string, worktreePath: string) => ({
        ...appThread(id, "settled", worktreePath),
        lineage: {
          parentThreadId: parent.id,
          relationshipToParent: "subagent" as const,
          rootThreadId: parent.id,
        },
      });
      const shared = subagent("subagent-shared", "/worktrees/parent");
      const own = subagent("subagent-own", "/worktrees/own");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [parent, shared, own],
        existingWorktreePaths: ["/worktrees/parent", "/worktrees/own"],
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        // Events run in order, so the first run belongs to the second event
        // only if the shared-worktree child was skipped. Both still close.
        yield* fixture.publishEvent(settledEvent(shared));
        yield* fixture.publishEvent(settledEvent(own));
        assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: shared.id });
        assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: own.id });
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, own.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("runs the settle script once when a settlement is re-emitted", () =>
    Effect.gen(function* () {
      const repeated = appThread("repeated-thread", "settled", "/worktrees/repeated");
      const marker = appThread("marker-thread", "settled", "/worktrees/marker");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [repeated, marker],
        existingWorktreePaths: ["/worktrees/repeated", "/worktrees/marker"],
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(repeated));
        yield* fixture.publishEvent(settledEvent(repeated));
        yield* fixture.publishEvent(settledEvent(marker));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, repeated.id);
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("retries the settle script on a re-emitted settlement after a failed start", () =>
    Effect.gen(function* () {
      const thread = appThread("failed-start-thread", "settled", "/worktrees/failed-start");
      const starts = yield* Ref.make(0);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [thread],
        existingWorktreePaths: ["/worktrees/failed-start"],
        onScriptRun: () =>
          Ref.updateAndGet(starts, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1 ? Effect.die(new Error("terminal failed to open")) : Effect.void,
            ),
          ),
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(thread));
        yield* fixture.publishEvent(settledEvent(thread));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, thread.id);
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, thread.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
});

describe("isSnoozed", () => {
  const snoozed = { snoozedAt: at(-2 * DAY_MS), snoozedUntil: at(DAY_MS) };
  it("defers existing input while new questions and approvals wake the thread", () => {
    const request = {
      id: RuntimeRequestId.make("question"),
      kind: "user_input" as const,
      createdAt: snoozed.snoozedAt,
    };
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, createdAt: at(-DAY_MS) } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, kind: "command" } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, snoozedAt: null, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(false);
  });
  it("keeps a run requested and completed after snoozing parked until the timer", () => {
    const thread = shell({
      ...snoozed,
      status: "completed",
      latestRunRequestedAt: at(-2 * DAY_MS + 1),
      latestRunStartedAt: at(-DAY_MS - 1),
      latestRunCompletedAt: at(-DAY_MS),
    });

    expect(ThreadSettlementService.isSnoozed(thread, NOW_MS)).toBe(true);
    expect(ThreadSettlementService.isAutoSettlementCandidate(thread, NOW_MS)).toBe(false);
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        thread,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
        nowMs: NOW_MS,
        autoSettleAfterDays: null,
        autoSettleOnMerge: true,
      }),
    ).toBeNull();
  });
});

describe("cancelled_before_start settlement (AB#11445)", () => {
  const MINUTE_MS = 60 * 1_000;
  const cancelledAgentLaunch = (overrides: Partial<SettlementShell> = {}) =>
    shell({
      launchedFrom: { threadId: ThreadId.make("launcher-parent") },
      status: "cancelled",
      latestRunId: RunId.make("run-1"),
      latestRunRequestedAt: at(-10 * MINUTE_MS),
      latestRunStartedAt: null,
      latestRunCompletedAt: null,
      latestUserMessageAt: null,
      hasPersonWrittenMessage: false,
      itemCount: 0,
      ...overrides,
    });

  it("settles a never-started cancelled agent-launched or scheduled thread after the grace window", () => {
    const launched = cancelledAgentLaunch();
    const scheduled = cancelledAgentLaunch({
      launchedFrom: undefined,
      startedByScheduledTask: true,
      latestRunCompletedAt: at(-6 * MINUTE_MS),
    });

    expect(
      ThreadSettlementService.resolveAutoSettlement({
        thread: launched,
        pullRequest: null,
        nowMs: NOW_MS,
        autoSettleAfterDays: null,
        autoSettleOnMerge: false,
        autoSettleAgentStartedThreads: true,
      }),
    ).toEqual({
      settledAt: at(-10 * MINUTE_MS),
      reason: "cancelled_before_start",
    });

    expect(
      ThreadSettlementService.resolveAutoSettlement({
        thread: scheduled,
        pullRequest: null,
        nowMs: NOW_MS,
        autoSettleAfterDays: null,
        autoSettleOnMerge: false,
        autoSettleAgentStartedThreads: true,
      }),
    ).toEqual({
      settledAt: at(-6 * MINUTE_MS),
      reason: "cancelled_before_start",
    });

    // Inside the 5-minute grace window it stays open until the sweep grace elapses.
    expect(
      ThreadSettlementService.resolveAutoSettlement({
        thread: cancelledAgentLaunch({ latestRunRequestedAt: at(-2 * MINUTE_MS) }),
        pullRequest: null,
        nowMs: NOW_MS,
        autoSettleAfterDays: null,
        autoSettleOnMerge: false,
        autoSettleAgentStartedThreads: true,
      }),
    ).toBeNull();
  });

  it("keeps human-started drafts, person-written threads, and post-Run-1 cancellations untouched", () => {
    const cases: ReadonlyArray<readonly [string, SettlementShell]> = [
      [
        "human-started empty cancelled draft",
        cancelledAgentLaunch({ launchedFrom: undefined, startedByScheduledTask: false }),
      ],
      ["person-written message", cancelledAgentLaunch({ hasPersonWrittenMessage: true })],
      [
        "run actually started before cancel",
        cancelledAgentLaunch({
          latestRunStartedAt: at(-9 * MINUTE_MS),
          latestRunCompletedAt: at(-8 * MINUTE_MS),
        }),
      ],
      ["non-zero itemCount", cancelledAgentLaunch({ itemCount: 1 })],
      ["executed earlier run before later cancel", cancelledAgentLaunch({ hasExecutedRun: true })],
      ["pending scheduled work", cancelledAgentLaunch({ hasPendingScheduledWork: true })],
      ["scheduled follow-up", cancelledAgentLaunch({ hasScheduledFollowUp: true })],
      ["active launched child", cancelledAgentLaunch({ hasActiveLaunchedChat: true })],
      [
        "watched pull request",
        cancelledAgentLaunch({
          pullRequests: [
            {
              ...persistedLink("open", at(-12 * MINUTE_MS)),
              watch: {
                startedAt: DateTime.formatIso(at(-12 * MINUTE_MS)),
                headSha: null,
                failedChecks: [],
                passed: false,
                passedChecks: [],
                remarksThrough: DateTime.formatIso(at(-12 * MINUTE_MS)),
                remarkIds: [],
                conflicting: false,
                wakes: 0,
              },
            },
          ],
        }),
      ],
    ];

    for (const [label, candidate] of cases) {
      expect(
        ThreadSettlementService.resolveAutoSettlement({
          thread: candidate,
          pullRequest: null,
          nowMs: NOW_MS,
          autoSettleAfterDays: null,
          autoSettleOnMerge: false,
          autoSettleAgentStartedThreads: true,
        }),
        label,
      ).toBeNull();
    }
  });

  it.effect(
    "sweep settles cancelled_before_start threads without triggering unmerged-work checks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const unstarted = cancelledAgentLaunch({
            id: ThreadId.make("cancelled-unstarted-wt"),
            worktreePath: "/tmp/ab11445-dirty-worktree",
            branch: "feature/dirty-parent",
          });
          let unmergedWorkCalls = 0;
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([unstarted]),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              sidebarAutoSettleAfterDays: null,
              sidebarAutoSettleIdleLandedHours: null,
              sidebarAutoSettleOnMerge: false,
              sidebarAutoSettleScheduledThreads: true,
            },
            beforeUnmergedWork: () =>
              Effect.sync(() => {
                unmergedWorkCalls += 1;
              }),
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            expect(
              (yield* Ref.get(fixture.commands)).map((command) => [
                command.threadId,
                command.settledReason,
              ]),
            ).toEqual([[unstarted.id, "cancelled_before_start"]]);
            expect(unmergedWorkCalls).toBe(0);
          }).pipe(Effect.provide(fixture.layer));
        }),
      ),
  );
});
