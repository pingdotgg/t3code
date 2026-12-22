import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ThreadForkService from "./ThreadForkService.ts";
import { workspaceFixture } from "../../testkit/workspaceFixtures.ts";

const sourceThreadId = ThreadId.make("thread:fork-snoozed-source");
const targetThreadId = ThreadId.make("thread:fork-awake-target");
const sourceRunId = RunId.make("run:fork-snoozed-source");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;
const sourceCreatedAt = DateTime.makeUnsafe("2026-07-24T09:00:00.000Z");
const snoozedAt = DateTime.makeUnsafe("2026-07-24T09:05:00.000Z");
const snoozedUntil = DateTime.makeUnsafe("2026-07-25T09:00:00.000Z");
const forkCreatedAt = DateTime.makeUnsafe("2026-07-24T09:10:00.000Z");

function makeSourceThread(): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: sourceThreadId,
    projectId: ProjectId.make("project:fork-snooze"),
    title: "Snoozed source",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "plan",
    branch: "feature/source",
    worktreePath: "/tmp/source-worktree",
    activeProviderThreadId: ProviderThreadId.make("provider-thread:fork-snoozed-source"),
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: sourceThreadId,
    },
    forkedFrom: null,
    createdAt: sourceCreatedAt,
    updatedAt: snoozedAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    snoozedUntil,
    snoozedAt,
    deletedAt: null,
  };
}

function makeSourceRun(status: OrchestrationV2Run["status"]): OrchestrationV2Run {
  return {
    id: sourceRunId,
    threadId: sourceThreadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId: ProviderThreadId.make("provider-thread:fork-snoozed-source"),
    userMessageId: MessageId.make("message:fork-snoozed-source"),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    queuePosition: null,
    requestedAt: sourceCreatedAt,
    startedAt: sourceCreatedAt,
    completedAt: snoozedAt,
    checkpointId: null,
    contextHandoffId: null,
  };
}

function makeSourceProjection(sourceRun: OrchestrationV2Run): OrchestrationV2ThreadProjection {
  return {
    thread: makeSourceThread(),
    runs: [sourceRun],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: snoozedAt,
  };
}

const planFork = (
  sourceRun: OrchestrationV2Run,
  sourceProjection = makeSourceProjection(sourceRun),
  options: { readonly sideChat?: boolean; readonly isolateWorkspace?: boolean } = {},
) =>
  Effect.gen(function* () {
    const service = yield* ThreadForkService.ThreadForkServiceV2;
    return yield* service.plan({
      sourceProjection,
      sourceRun,
      sourceProviderThread: undefined,
      canonicalSourcePoint: {
        threadId: sourceThreadId,
        runId: sourceRunId,
      },
      transferId: ContextTransferId.make("context-transfer:fork-snoozed-source"),
      targetThreadId,
      title: "Awake fork",
      ...options,
      createdBy: "user",
      creationSource: "mobile",
      createdAt: forkCreatedAt,
    });
  }).pipe(Effect.provide(ThreadForkService.layer));

it.effect("resets a fork's pin, snooze, settle and delegation state but keeps its origin", () =>
  Effect.gen(function* () {
    const linkOrigin = { sessionId: "mcp-session:fork-source", label: "Linked laptop" };
    const sourceThread: OrchestrationV2AppThread = {
      ...makeSourceThread(),
      workspace: workspaceFixture(),
      lastSnoozeWakeAt: snoozedAt,
      pinnedAt: snoozedAt,
      pinOrderKey: "a0",
      activeOrderKey: "a1",
      autoSettleDisabledAt: snoozedAt,
      delegatedFrom: {
        environmentId: EnvironmentId.make("linked-environment"),
        threadId: ThreadId.make("linked-parent"),
        title: "Linked parent",
      },
      handoff: {
        state: "departed",
        handoffId: "handoff:fork-source",
        environmentId: EnvironmentId.make("linked-environment"),
        label: "Linked laptop",
        threadId: ThreadId.make("linked-moved-source"),
      },
      historyOrigin: "v1_import",
      linkOrigin,
      tags: ["private"],
    };
    const sourceRun = makeSourceRun("completed");
    const result = yield* planFork(sourceRun, {
      ...makeSourceProjection(sourceRun),
      thread: sourceThread,
    });

    assert.isNull(result.targetThread.snoozedUntil);
    assert.isNull(result.targetThread.snoozedAt);
    assert.isNull(result.targetThread.lastSnoozeWakeAt);
    assert.isNull(result.targetThread.pinnedAt);
    assert.isNull(result.targetThread.pinOrderKey);
    assert.isNull(result.targetThread.activeOrderKey);
    assert.isNull(result.targetThread.autoSettleDisabledAt);
    assert.isUndefined(result.targetThread.delegatedFrom);
    assert.isUndefined(result.targetThread.handoff);
    assert.equal(result.targetThread.historyOrigin, "v1_import");
    assert.deepEqual(result.targetThread.linkOrigin, linkOrigin);
    assert.deepEqual(result.targetThread.tags, ["private"]);
    assert.equal(result.targetThread.projectId, sourceThread.projectId);
    assert.equal(result.targetThread.providerInstanceId, sourceThread.providerInstanceId);
    assert.deepEqual(result.targetThread.modelSelection, sourceThread.modelSelection);
    assert.equal(result.targetThread.runtimeMode, sourceThread.runtimeMode);
    assert.equal(result.targetThread.interactionMode, sourceThread.interactionMode);
    assert.equal(result.targetThread.branch, sourceThread.branch);
    assert.equal(result.targetThread.worktreePath, sourceThread.worktreePath);
    const isolated = yield* planFork(
      sourceRun,
      {
        ...makeSourceProjection(sourceRun),
        thread: sourceThread,
      },
      { isolateWorkspace: true },
    );
    assert.isNull(isolated.targetThread.worktreePath);
    assert.isNull(isolated.targetThread.branch);
    assert.isUndefined(isolated.targetThread.workspace);
    assert.isUndefined(isolated.targetThread.lineage.sideChat);
    assert.isTrue(isolated.targetThread.lineage.isolatedWorkspace);
    assert.isNull(result.targetThread.activeProviderThreadId);
    assert.deepEqual(result.targetThread.lineage, {
      parentThreadId: sourceThreadId,
      relationshipToParent: "fork",
      rootThreadId: sourceThreadId,
    });
    assert.deepEqual(result.targetThread.forkedFrom, {
      type: "run",
      threadId: sourceThreadId,
      runId: sourceRunId,
    });
  }),
);

it.effect.each(["isolatedWorkspace"] as const)(
  "preserves the source's %s constraint across ordinary forks",
  (constraint) =>
    Effect.gen(function* () {
      const sourceRun = makeSourceRun("completed");
      const sourceProjection = makeSourceProjection(sourceRun);
      const result = yield* planFork(sourceRun, {
        ...sourceProjection,
        thread: {
          ...sourceProjection.thread,
          worktreePath: null,
          lineage: { ...sourceProjection.thread.lineage, [constraint]: true },
        },
      });
      assert.isTrue(result.targetThread.lineage[constraint]);
    }),
);

it.effect("starts a fork without the source thread's pending title regeneration", () =>
  Effect.gen(function* () {
    const sourceRun = makeSourceRun("completed");
    const titleRegeneration = {
      requestId: CommandId.make("command:fork-source-title"),
      startedAt: snoozedAt,
    };
    const sourceProjection = {
      ...makeSourceProjection(sourceRun),
      thread: { ...makeSourceThread(), titleRegeneration },
    };
    const result = yield* planFork(sourceRun, sourceProjection);

    assert.isNull(result.targetThread.titleRegeneration);
    assert.deepEqual(sourceProjection.thread.titleRegeneration, titleRegeneration);
  }),
);

it.effect("preserves pull request context without inheriting any watches", () =>
  Effect.gen(function* () {
    const sourceRun = makeSourceRun("completed");
    const watch = {
      startedAt: DateTime.formatIso(sourceCreatedAt),
      headSha: "source-head",
      failedChecks: ["lint"],
      passed: false,
      passedChecks: [],
      remarksThrough: DateTime.formatIso(snoozedAt),
      remarkIds: ["review-1"],
      conflicting: true,
      wakes: 2,
    };
    const links = (["agent", "stack", "manual", "stack-dismissed"] as const).map(
      (source, index) =>
        ({
          host: "github.com",
          repository: "example/repo",
          number: index + 1,
          url: `https://github.com/example/repo/pull/${index + 1}`,
          source,
          linkedAt: DateTime.formatIso(sourceCreatedAt),
          snapshot: {
            state: "open",
            title: `Pull request ${index + 1}`,
            headBranch: `feature-${index + 1}`,
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: DateTime.formatIso(snoozedAt),
          },
          stack: {
            kind: "native",
            id: "stack-1",
            number: 1,
            url: "https://github.com/example/repo/stack/1",
            base: "main",
            layers: [{ number: 1, headBranch: "feature-1", state: "open" }],
          },
        }) satisfies ThreadPullRequestLink,
    );
    const watchedLinks: ReadonlyArray<ThreadPullRequestLink> = links.map((link, index) =>
      index < 2 ? { ...link, watch } : link,
    );
    const legacyLink = {
      projectId: makeSourceThread().projectId,
      repository: "example/repo",
      number: 1,
      url: links[0]!.url,
    };
    const sourceProjection = {
      ...makeSourceProjection(sourceRun),
      thread: {
        ...makeSourceThread(),
        pullRequests: watchedLinks,
        linkedPullRequest: legacyLink,
        branchPullRequest: legacyLink,
      },
    };
    const result = yield* planFork(sourceRun, sourceProjection);

    assert.deepEqual(result.targetThread.pullRequests, links);
    assert.deepEqual(result.targetThread.linkedPullRequest, legacyLink);
    assert.deepEqual(result.targetThread.branchPullRequest, legacyLink);
    assert.deepEqual(sourceProjection.thread.pullRequests, watchedLinks);
    assert.deepEqual(sourceProjection.thread.pullRequests[0]?.watch, watch);
    assert.deepEqual(sourceProjection.thread.pullRequests[1]?.watch, watch);
  }),
);

it.effect("rejects in-progress and rolled-back fork sources", () =>
  Effect.gen(function* () {
    for (const status of ["running", "rolled_back"] as const) {
      const sourceRun = makeSourceRun(status);
      const error = yield* planFork(sourceRun).pipe(Effect.flip);
      assert.equal(error._tag, "ThreadForkPlanError");
      assert.equal(error.sourceThreadId, sourceThreadId);
      assert.equal(error.targetThreadId, targetThreadId);
      assert.equal(error.cause, ThreadForkService.forkableSourceRunStatusError(sourceRun));
    }
  }),
);

it.effect("preserves side chat permissions until an isolated fork is requested", () =>
  Effect.gen(function* () {
    const sourceRun = makeSourceRun("completed");
    const sideChat = yield* planFork(sourceRun, makeSourceProjection(sourceRun), {
      sideChat: true,
    });
    assert.isTrue(sideChat.targetThread.lineage.sideChat);
    assert.equal(sideChat.targetThread.runtimeMode, "full-access");
    for (const runtimeMode of [
      "approval-required",
      "auto-accept-edits",
      "auto",
      "full-access",
    ] as const) {
      const source = makeSourceProjection(sourceRun);
      const inherited = yield* planFork(
        sourceRun,
        {
          ...source,
          thread: { ...source.thread, runtimeMode },
        },
        { sideChat: true },
      );
      assert.equal(inherited.targetThread.runtimeMode, runtimeMode);
    }

    const sideChatSource = makeSourceProjection(sourceRun);
    const contextThreadId = ThreadId.make("thread:context-source");
    const sideChatProjection = {
      ...sideChatSource,
      thread: {
        ...sideChatSource.thread,
        lineage: {
          rootThreadId: ThreadId.make("thread:family-root"),
          parentThreadId: contextThreadId,
          relationshipToParent: "fork" as const,
          sideChat: true,
        },
      },
    };
    const forkOfSideChat = yield* planFork(sourceRun, sideChatProjection);
    assert.isUndefined(forkOfSideChat.targetThread.lineage.sideChat);
    assert.equal(forkOfSideChat.targetThread.lineage.sideChatContextThreadId, contextThreadId);
    assert.equal(forkOfSideChat.targetThread.lineage.parentThreadId, sourceThreadId);
    assert.equal(forkOfSideChat.targetThread.runtimeMode, "full-access");
    const isolatedFork = yield* planFork(sourceRun, sideChatProjection, { isolateWorkspace: true });
    assert.isUndefined(isolatedFork.targetThread.lineage.sideChat);
    assert.equal(isolatedFork.targetThread.lineage.sideChatContextThreadId, contextThreadId);
    assert.isTrue(isolatedFork.targetThread.lineage.isolatedWorkspace);
    assert.isNull(isolatedFork.targetThread.worktreePath);

    const readOnlyDelegatedProjection = {
      ...sideChatSource,
      thread: {
        ...sideChatSource.thread,
        lineage: {
          ...sideChatSource.thread.lineage,
          relationshipToParent: "subagent" as const,
          readOnlyWorkspace: true,
        },
      },
    };
    const inPlaceReadOnlyFork = yield* planFork(sourceRun, readOnlyDelegatedProjection);
    assert.isTrue(inPlaceReadOnlyFork.targetThread.lineage.readOnlyWorkspace);
    const isolatedReadOnlyFork = yield* planFork(sourceRun, readOnlyDelegatedProjection, {
      isolateWorkspace: true,
    });
    assert.isUndefined(isolatedReadOnlyFork.targetThread.lineage.readOnlyWorkspace);
    assert.isTrue(isolatedReadOnlyFork.targetThread.lineage.isolatedWorkspace);

    const nested = yield* planFork(sourceRun, sideChatProjection, { sideChat: true }).pipe(
      Effect.flip,
    );
    assert.equal(nested.cause, "A side chat cannot start another side chat.");

    const subagentSource = makeSourceProjection(sourceRun);
    const fromSubagent = yield* planFork(
      sourceRun,
      {
        ...subagentSource,
        thread: {
          ...subagentSource.thread,
          lineage: { ...subagentSource.thread.lineage, relationshipToParent: "subagent" },
        },
      },
      { sideChat: true },
    ).pipe(Effect.flip);
    assert.equal(fromSubagent.cause, "A subagent cannot start a side chat.");

    const delegatedSource = makeSourceProjection(sourceRun);
    const fromDelegated = yield* planFork(
      sourceRun,
      {
        ...delegatedSource,
        thread: {
          ...delegatedSource.thread,
          delegatedFrom: {
            environmentId: EnvironmentId.make("linked-environment"),
            threadId: ThreadId.make("linked-parent"),
            title: "Linked parent",
          },
        },
      },
      { sideChat: true },
    ).pipe(Effect.flip);
    assert.equal(fromDelegated.cause, "A subagent cannot start a side chat.");
  }),
);

it.effect(
  "separates inherited run origin from the current workspace thread and honors explicit mode overrides",
  () =>
    Effect.gen(function* () {
      const service = yield* ThreadForkService.ThreadForkServiceV2;
      const sourceRun = makeSourceRun("completed");
      const sourceProjection = {
        ...makeSourceProjection(sourceRun),
        thread: {
          ...makeSourceThread(),
          lineage: { ...makeSourceThread().lineage, sideChat: true },
          branch: null,
          worktreePath: null,
        },
      };
      const workspaceThreadId = ThreadId.make("thread:fork-current-workspace");
      const overrideSelection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      } satisfies ModelSelection;
      const workspaceThread: OrchestrationV2AppThread = {
        ...makeSourceThread(),
        id: workspaceThreadId,
        title: "Promoted worktree task",
        branch: "feature/current-worktree",
        worktreePath: "/tmp/current-worktree",
        workspace: workspaceFixture(),
        runtimeMode: "approval-required",
        interactionMode: "default",
        lineage: {
          parentThreadId: sourceThreadId,
          relationshipToParent: "fork",
          rootThreadId: sourceThreadId,
          isolatedWorkspace: true,
        },
        forkedFrom: {
          type: "run",
          threadId: sourceThreadId,
          runId: sourceRunId,
        },
      };

      const inPlace = yield* service.plan({
        sourceProjection,
        workspaceProjection: { thread: workspaceThread },
        workspaceInheritsSource: true,
        sourceRun,
        sourceProviderThread: undefined,
        canonicalSourcePoint: { threadId: sourceThreadId, runId: sourceRunId },
        transferId: ContextTransferId.make("context-transfer:fork-inherited-in-place"),
        targetThreadId,
        modelSelection: overrideSelection,
        runtimeMode: "auto-accept-edits",
        createdBy: "user",
        creationSource: "web",
        createdAt: forkCreatedAt,
      });

      assert.equal(inPlace.targetThread.worktreePath, "/tmp/current-worktree");
      assert.equal(inPlace.targetThread.branch, "feature/current-worktree");
      assert.deepEqual(inPlace.targetThread.workspace, workspaceThread.workspace);
      assert.equal(inPlace.targetThread.providerInstanceId, overrideSelection.instanceId);
      assert.deepEqual(inPlace.targetThread.modelSelection, overrideSelection);
      assert.equal(inPlace.targetThread.runtimeMode, "auto-accept-edits");
      assert.equal(inPlace.targetThread.interactionMode, "default");
      assert.isUndefined(inPlace.targetThread.lineage.sideChat);
      assert.isTrue(inPlace.targetThread.lineage.isolatedWorkspace);
      assert.deepEqual(inPlace.targetThread.lineage, {
        parentThreadId: workspaceThreadId,
        relationshipToParent: "fork",
        rootThreadId: sourceThreadId,
        isolatedWorkspace: true,
      });
      assert.deepEqual(inPlace.targetThread.forkedFrom, {
        type: "run",
        threadId: sourceThreadId,
        runId: sourceRunId,
      });
      assert.equal(inPlace.transfer.sourceThreadId, sourceThreadId);

      const uninherited = yield* service
        .plan({
          sourceProjection,
          workspaceProjection: { thread: workspaceThread },
          workspaceInheritsSource: false,
          sourceRun,
          sourceProviderThread: undefined,
          canonicalSourcePoint: { threadId: sourceThreadId, runId: sourceRunId },
          transferId: ContextTransferId.make("context-transfer:fork-uninherited"),
          targetThreadId,
          createdBy: "user",
          creationSource: "web",
          createdAt: forkCreatedAt,
        })
        .pipe(Effect.flip);
      assert.equal(uninherited.cause, "Workspace thread must inherit from the fork source thread.");
    }).pipe(Effect.provide(ThreadForkService.layer)),
);
