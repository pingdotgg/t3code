import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as GitManager from "../git/GitManager.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

type SettlementShell = OrchestrationV2ThreadShell &
  Pick<ProjectionStore.ProjectionSettlementCandidate, "latestResumingMessageAt">;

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
    latestResumingMessageAt: overrides.latestUserMessageAt ?? null,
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
  state: "open" | "merged" | null,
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
            ...(state === "merged" && { mergedAt: DateTime.formatIso(at(-1_000)) }),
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

  it("keeps snoozed threads snoozed until a fresh failure or timer wake", () => {
    const snoozed = shell({
      snoozedUntil: at(60 * 60 * 1_000),
      snoozedAt: at(-60 * 60 * 1_000),
    });
    expect(ThreadSettlementService.isSnoozed(snoozed, NOW_MS)).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-30 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-2 * 60 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: snoozed.snoozedAt }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: null }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(shell({ ...snoozed, snoozedUntil: at(-1) }), NOW_MS),
    ).toBe(false);
  });
});

describe("resolveAutoSettlementAt", () => {
  it("keeps a planning thread active when the agent merges a PR from another checkout", () => {
    const link = { ...persistedLink("merged", at(-5 * 60_000)), source: "agent" as const };
    const thread = shell({
      branch: "planning",
      latestUserMessageAt: at(-6 * 60_000),
      latestRunCompletedAt: at(-100),
      pullRequests: [link],
    });
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 7,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();

    // A checked-out fork can have a different local branch name.
    const branchPullRequest = { ...link, projectId: thread.projectId };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...thread, branchPullRequest },
      }),
    ).toEqual(thread.latestRunCompletedAt);
  });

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
        pullRequests: [{ ...persistedLink("open", at(-5 * DAY_MS)), source: "agent" }],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
    // Even a PR from another checkout keeps the thread's own merge from settling it.
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
        autoSettleAfterDays: null,
      }),
    ).toBeNull();
  });

  it("settles an idle thread whose link was never synced only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [persistedLink(null, at(-5 * DAY_MS))],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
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
    ).toEqual(shell().createdAt);
  });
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
  it("keeps a run completed after snoozing parked until the timer or a merge", () => {
    const thread = shell({
      ...snoozed,
      status: "completed",
      latestRunRequestedAt: at(-2 * DAY_MS + 1),
      latestRunStartedAt: at(-DAY_MS - 1),
      latestRunCompletedAt: at(-DAY_MS),
    });

    const input = {
      thread,
      pullRequest: { state: "merged" as const, mergedAt: DateTime.formatIso(at(-1)) },
      nowMs: NOW_MS,
      autoSettleAfterDays: 0,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.isSnoozed(thread, NOW_MS)).toBe(true);
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-DAY_MS));
    const reopened = { ...thread, settledOverride: "active" as const };
    expect(ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: reopened })).toEqual(
      at(-DAY_MS),
    );
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: reopened,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * DAY_MS)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, pullRequest: null }),
    ).toBeNull();
  });
});

describe("worktreeUsedByOtherThread", () => {
  it("waits for the last open thread in the worktree, not for children of a thread there", () => {
    const settling = ThreadId.make("thread-1");
    const sibling = (id: string, overrides: Partial<SettlementShell> = {}) =>
      shell({ id: ThreadId.make(id), ...overrides });
    const childOf = (parentThreadId: ThreadId) =>
      sibling("child", {
        lineage: { rootThreadId: parentThreadId, parentThreadId, relationshipToParent: "subagent" },
      });
    const used = (
      others: ReadonlyArray<SettlementShell>,
      archivedThreads: ReadonlyArray<SettlementShell> = [],
    ) =>
      ThreadSettlementService.worktreeUsedByOtherThread(settling, {
        threads: [shell(), ...others],
        archivedThreads,
      });

    expect(used([sibling("open")])).toBe(true);
    expect(used([sibling("settled", { settledOverride: "settled" })])).toBe(false);
    expect(used([childOf(settling)])).toBe(false);
    const archivedParent = sibling("archived-parent", { archivedAt: at(-1) });
    expect(used([childOf(archivedParent.id)], [archivedParent])).toBe(false);
  });
});

function makeSharedWorktreeSettlementFixture(options: {
  readonly commandWritten: Effect.Effect<boolean>;
  readonly onRun?: (threadId: ThreadId, callCount: number) => Effect.Effect<void>;
  readonly onSettle?: (threadId: ThreadId, settledAt: DateTime.Utc) => Effect.Effect<void>;
}) {
  return Effect.gen(function* () {
    const worktreePath = "/tmp/shared-worktree";
    const settledAt = at(-1_000);
    const first = shell({
      id: ThreadId.make("thread-1"),
      worktreePath,
      settledOverride: "settled",
      settledAt,
    });
    const second = shell({
      id: ThreadId.make("thread-2"),
      worktreePath,
      settledOverride: "settled",
      settledAt,
    });
    const threads = new Map<ThreadId, SettlementShell>([
      [first.id, first],
      [second.id, second],
    ]);
    const queued = new Map<ThreadId, string>([
      [first.id, DateTime.formatIso(settledAt)],
      [second.id, DateTime.formatIso(settledAt)],
    ]);
    const settled: ThreadId[] = [];
    const calls: ThreadId[] = [];
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const pending: PendingSettleScripts.PendingSettleScripts["Service"] = {
      has: (threadId) => queued.has(threadId),
      isQueued: (threadId, ts) => queued.get(threadId) === DateTime.formatIso(ts),
      track: () => (effect) => effect,
      unstarted: [
        { threadId: first.id, settledAt },
        { threadId: second.id, settledAt },
      ],
      enqueue: (threadId, ts) =>
        Effect.sync(() => {
          queued.set(threadId, DateTime.formatIso(ts));
          return true;
        }),
      settle: (threadId, ts) =>
        Effect.sync(() => {
          const iso = DateTime.formatIso(ts);
          if (queued.get(threadId) === iso) queued.delete(threadId);
          settled.push(threadId);
        }).pipe(Effect.andThen(options.onSettle?.(threadId, ts) ?? Effect.void)),
      isPersisted: (threadId) => Effect.sync(() => queued.has(threadId)),
    };

    const service = yield* ThreadSettlementService.make.pipe(
      Effect.provideService(Orchestrator.OrchestratorV2, {
        streamDomainEvents: Stream.fromQueue(events),
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        getThread: (threadId: ThreadId) => {
          const found = threads.get(threadId);
          if (!found) {
            return Effect.fail(
              new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }),
            );
          }
          return Effect.succeed(found);
        },
        getShellSnapshot: () =>
          Effect.succeed({
            threads: [first, second],
            archivedThreads: [],
          }),
        getSettlementCandidates: () => Effect.succeed([]),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        listShells: () => Effect.succeed([]),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ServerSettings.ServerSettingsService, {
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        subscribeChanges: Effect.succeed(Stream.empty),
      } as unknown as ServerSettings.ServerSettingsService["Service"]),
      Effect.provideService(
        GitManager.GitManager,
        {} as unknown as GitManager.GitManager["Service"],
      ),
      Effect.provideService(PullRequestService.PullRequestService, {
        subscribeMerges: Effect.succeed(Stream.empty),
        subscribeRefreshes: Stream.empty,
      } as unknown as PullRequestService.PullRequestService["Service"]),
      Effect.provideService(
        RepositoryIdentityResolver.RepositoryIdentityResolver,
        {} as unknown as RepositoryIdentityResolver.RepositoryIdentityResolver["Service"],
      ),
      Effect.provideService(
        SecureRandom.SecureRandom,
        {} as unknown as SecureRandom.SecureRandom["Service"],
      ),
      Effect.provideService(FileSystem.FileSystem, {
        exists: () => Effect.succeed(true),
      } as unknown as FileSystem.FileSystem),
      Effect.provideService(Path.Path, {} as unknown as Path.Path),
      Effect.provideService(TerminalManager.TerminalManager, {
        closeOnSettle: () => Effect.void,
      } as unknown as TerminalManager.TerminalManager["Service"]),
      Effect.provideService(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
        runForThread: (input: { readonly threadId: ThreadId }) =>
          Effect.sync(() => {
            calls.push(input.threadId);
            return calls.length;
          }).pipe(
            Effect.tap((count) => options.onRun?.(input.threadId, count) ?? Effect.void),
            Effect.as({
              status: "started" as const,
              scriptId: "settle",
              scriptName: "Settle",
              scriptCommand: "echo settle",
              terminalId: `term-${input.threadId}`,
              cwd: worktreePath,
              async: true,
              completion: Effect.void,
              commandWritten: options.commandWritten,
            }),
          ),
      } as unknown as ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]),
      Effect.provideService(PendingSettleScripts.PendingSettleScripts, pending),
    );

    yield* service.start();
    return { first, second, settledAt, calls, settled, queued, events };
  });
}

describe("runSettleScript", () => {
  it.effect(
    "does not run a second settle script on a shared worktree while commandWritten is pending",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const commandWrittenGate = yield* Deferred.make<boolean>();
          const firstStarted = yield* Deferred.make<void>();
          const allSettled = yield* Deferred.make<void>();
          const settledSet = new Set<ThreadId>();
          const fixture = yield* makeSharedWorktreeSettlementFixture({
            commandWritten: Deferred.await(commandWrittenGate),
            onRun: (_threadId, count) =>
              count === 1
                ? Deferred.succeed(firstStarted, undefined).pipe(Effect.asVoid)
                : Effect.void,
            onSettle: (threadId) =>
              Effect.suspend(() => {
                settledSet.add(threadId);
                return settledSet.size === 2
                  ? Deferred.succeed(allSettled, undefined).pipe(Effect.asVoid)
                  : Effect.void;
              }),
          });

          yield* Deferred.await(firstStarted);
          // Let thread-1 release settleScriptSlot and thread-2 run through the slot check.
          for (let i = 0; i < 25; i += 1) yield* Effect.yieldNow;
          expect(fixture.calls).toEqual([fixture.first.id]);

          yield* Deferred.succeed(commandWrittenGate, true);
          yield* Deferred.await(allSettled);
          expect(fixture.calls).toEqual([fixture.first.id]);
          expect(fixture.queued.size).toBe(0);
          expect(fixture.settled).toContain(fixture.first.id);
          expect(fixture.settled).toContain(fixture.second.id);
        }),
      ),
  );

  it.effect(
    "reverts covered siblings when commandWritten resolves to false so a later settlement retries",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const commandWrittenGate = yield* Deferred.make<boolean>();
          const firstStarted = yield* Deferred.make<void>();
          const retried = yield* Deferred.make<void>();
          const fixture = yield* makeSharedWorktreeSettlementFixture({
            commandWritten: Deferred.await(commandWrittenGate),
            onRun: (_threadId, count) =>
              count === 1
                ? Deferred.succeed(firstStarted, undefined).pipe(Effect.asVoid)
                : Deferred.succeed(retried, undefined).pipe(Effect.asVoid),
          });

          yield* Deferred.await(firstStarted);
          for (let i = 0; i < 25; i += 1) yield* Effect.yieldNow;
          expect(fixture.calls).toEqual([fixture.first.id]);

          yield* Deferred.succeed(commandWrittenGate, false);
          for (let i = 0; i < 25; i += 1) yield* Effect.yieldNow;
          expect(fixture.settled).toEqual([]);
          expect(fixture.queued.size).toBe(2);

          yield* Queue.offer(fixture.events, {
            type: "thread.settled",
            threadId: fixture.second.id,
          } as unknown as OrchestrationV2DomainEvent);
          yield* Deferred.await(retried);
          expect(fixture.calls).toEqual([fixture.first.id, fixture.second.id]);
        }),
      ),
  );
});
