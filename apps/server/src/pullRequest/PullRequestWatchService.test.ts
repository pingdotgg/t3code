import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EventId,
  ProjectId,
  ProviderInstanceId,
  SourceControlProviderKind,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2ServerCommand as OrchestrationCommand,
  type PullRequestAutoMergeSettleInput,
  type PullRequestCheck,
  type PullRequestMergeCapabilities,
  type PullRequestSummary,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import {
  PullRequestProviderError,
  type ProviderChangeRequestSummary,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as PullRequestWatchService from "./PullRequestWatchService.ts";
import type { PullRequestTarget } from "./pullRequestTarget.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const NOW = DateTime.makeUnsafe("2026-08-20T00:00:00.000Z");

function makeProject(): OrchestrationProjectShell {
  return {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    repositoryIdentity: {
      canonicalKey: "github.com/t3tools/t3code",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:T3Tools/T3Code.git",
      },
      provider: SourceControlProviderKind.make("github"),
      displayName: "T3Tools/T3Code",
      owner: "T3Tools",
      name: "T3Code",
    },
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

function makeThread(
  pullRequests: ReadonlyArray<ThreadPullRequestLink>,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    pullRequests,
    lineage: {
      rootThreadId: THREAD_ID,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"),
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeLink(
  number: number,
  overrides: Partial<ThreadPullRequestLink> & {
    readonly headBranch?: string;
  } = {},
): ThreadPullRequestLink {
  const { headBranch, ...rest } = overrides;
  return {
    host: "github.com",
    repository: "t3tools/t3code",
    number,
    url: `https://github.com/t3tools/t3code/pull/${number}`,
    source: "manual",
    linkedAt: "2026-08-10T00:00:00.000Z",
    snapshot:
      headBranch === undefined
        ? null
        : {
            state: "open",
            title: `PR ${number}`,
            headBranch,
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: "2026-08-27T00:00:00.000Z",
          },
    stack: null,
    ...rest,
  };
}

interface HarnessOptions {
  readonly thread?: OrchestrationV2AppThread;
  readonly readFailure?: PullRequestProviderError;
  readonly readState?: PullRequestSummary["state"];
  readonly readChecksState?: PullRequestSummary["checksState"];
  readonly detailChecks?: ReadonlyArray<PullRequestCheck>;
  readonly detailIsDraft?: boolean;
  readonly detailMergeCapabilities?: PullRequestMergeCapabilities;
  readonly detailEntered?: Deferred.Deferred<void>;
  readonly detailRelease?: Deferred.Deferred<void>;
  readonly mergeActionSummary?: ProviderChangeRequestSummary;
  readonly snoozedUntil?: string;
}

const makeHarness = Effect.fn("makePullRequestWatchHarness")(function* (
  options: HarnessOptions = {},
) {
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  const thread = options.thread ?? makeThread([]);
  let draws = 0;
  const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(++draws));

  const databaseLayer = SqlitePersistence.layerMemory;
  const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "pr-watch-service" },
    ProviderAdapterRegistry.layerFromAdapters([]),
  ).pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(databaseLayer));

  const runtimeContext = yield* Layer.build(runtimeLayer);
  const engine = Context.get(runtimeContext, Orchestrator.OrchestratorV2);
  const eventSink = Context.get(runtimeContext, EventSink.EventSinkV2);
  const seededThread =
    options.snoozedUntil === undefined
      ? thread
      : { ...thread, snoozedUntil: DateTime.makeUnsafe(options.snoozedUntil) };
  yield* eventSink.write({
    events: [
      {
        id: EventId.make(`event:seed:${thread.id}`),
        type: "thread.created",
        threadId: thread.id,
        occurredAt: NOW,
        payload: seededThread,
      },
    ],
  });

  const observedOrchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
    ...engine,
    dispatch: (command) =>
      Ref.update(commands, (recorded) => [...recorded, command]).pipe(
        Effect.andThen(engine.dispatch(command)),
      ),
  });

  const mergeActions = yield* Ref.make<ReadonlyArray<unknown>>([]);
  const prHarness = yield* makePullRequestServiceHarness({
    projects: [makeProject()],
    providers: [
      fakePullRequestProvider("github", {
        capabilities: {
          diff: true,
          comment: true,
          actions: ["merge"],
          mergeMethods: ["merge", "squash", "rebase"],
          search: false,
          review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
          reviewers: { request: false, listCandidates: false },
        },
        getChangeRequestSummary: ({ number, repository }) =>
          options.readFailure !== undefined
            ? Effect.fail(options.readFailure)
            : Effect.succeed({
                number,
                title: "Pull request",
                url: `https://github.com/${repository}/pull/${number}`,
                state: options.readState ?? "open",
                isDraft: options.detailIsDraft ?? false,
                headBranch: "feature",
                baseBranch: "main",
                author: { login: "julius", name: null, avatarUrl: null },
                createdAt: "2026-08-19T00:00:00.000Z",
                updatedAt: "2026-08-20T00:00:00.000Z",
                labels: [],
                ...(options.readChecksState === undefined
                  ? {}
                  : { checksState: options.readChecksState }),
              }),
        getChangeRequest: ({ number, repository }) =>
          Effect.gen(function* () {
            if (options.detailEntered !== undefined) {
              yield* Deferred.succeed(options.detailEntered, undefined);
            }
            if (options.detailRelease !== undefined) {
              yield* Deferred.await(options.detailRelease);
            }
            if (options.readFailure !== undefined) {
              return yield* options.readFailure;
            }
            return {
              number,
              title: "Pull request",
              body: "",
              url: `https://github.com/${repository}/pull/${number}`,
              state: options.readState ?? "open",
              isDraft: options.detailIsDraft ?? false,
              mergeability: "mergeable" as const,
              headBranch: "feature",
              headSha: "deadbeef01",
              baseBranch: "main",
              author: { login: "julius", name: null, avatarUrl: null },
              additions: 1,
              deletions: 0,
              changedFiles: 1,
              createdAt: "2026-08-19T00:00:00.000Z",
              updatedAt: "2026-08-20T00:00:00.000Z",
              mergedAt: null,
              closedAt: null,
              reviewers: [],
              reviewRequestLogins: [],
              labels: [],
              checks: options.detailChecks ?? [
                { name: "ci", status: "pending", description: null, url: null },
              ],
              mergeCapabilities: options.detailMergeCapabilities ?? {
                merge: true,
                squash: true,
                rebase: true,
              },
              viewerPermissions: {
                actions: ["merge"],
                comment: true,
                resolve: true,
                verdicts: [],
                requestReviewers: false,
              },
            };
          }),
        getViewerPermissions: () =>
          Effect.succeed({
            actions: ["merge"],
            comment: true,
            resolve: true,
            verdicts: [],
            requestReviewers: false,
            headSha: "deadbeef01",
          }),
        runAction: (input) =>
          Ref.update(mergeActions, (existing) => [...existing, input]).pipe(
            Effect.as(options.mergeActionSummary),
          ),
      }),
    ],
  });

  const dependencies = Layer.mergeAll(
    observedOrchestrator,
    prHarness.layer,
    Layer.succeed(ProjectService.ProjectService, prHarness.projectService),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
  );
  const service = yield* PullRequestWatchService.PullRequestWatchService.pipe(
    Effect.provide(PullRequestWatchService.layer.pipe(Layer.provide(dependencies))),
  );
  return {
    commands,
    mergeActions,
    getThread: () => engine.getThreadShell(THREAD_ID),
    setWatching: (watching: boolean, target: PullRequestTarget) =>
      service.setWatching({ threadId: THREAD_ID, target, watching }),
    setAutoMergeSettle: (input: Omit<PullRequestAutoMergeSettleInput, "threadId">) =>
      service.setAutoMergeSettle({ threadId: THREAD_ID, ...input }),
  };
});

describe("PullRequestWatchService", () => {
  it.effect("links an unlinked watch even while the host has a transient read failure", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cases: ReadonlyArray<readonly [HarnessOptions, boolean | undefined]> = [
          [{ readChecksState: "pending" }, true],
          [{ readChecksState: "failing" }, false],
          [{}, false],
          [
            {
              readFailure: new PullRequestProviderError({
                provider: SourceControlProviderKind.make("github"),
                operation: "getChangeRequestSummary",
                reason: "failed",
                detail: "The host is temporarily unavailable.",
              }),
            },
            undefined,
          ],
        ];
        for (const [options, checksPending] of cases) {
          const harness = yield* makeHarness(options);
          const result = yield* harness.setWatching(true, {
            url: "https://github.com/t3tools/t3code/pull/9",
          });
          expect(result).toMatchObject({ number: 9, wasWatching: false });
          const commands = yield* Ref.get(harness.commands);
          expect(commands).toMatchObject([
            {
              type: "thread.pull-request.watch",
              number: 9,
              watching: true,
              link: { url: "https://github.com/t3tools/t3code/pull/9", source: "agent" },
            },
          ]);
          const [command] = commands;
          expect(command?.type === "thread.pull-request.watch" ? command.checksPending : null).toBe(
            checksPending,
          );
          const persisted = yield* harness.getThread();
          expect(persisted?.pullRequests?.some((link) => link.number === 9 && link.watch)).toBe(
            true,
          );
        }
      }),
    ),
  );

  it.effect("tells the caller when the checks already passed, since no wake will report it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({ readChecksState: "passing" });
        const result = yield* harness.setWatching(true, {
          url: "https://github.com/t3tools/t3code/pull/9",
        });
        expect(result).toMatchObject({ wasWatching: false, checksState: "passing" });
      }),
    ),
  );

  it.effect("reports merged PRs without watching and keeps an active watch usable offline", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const freshMerged = yield* makeHarness({ readState: "merged" });
        expect(
          yield* freshMerged.setWatching(true, { repository: "t3tools/t3code", number: 1 }),
        ).toMatchObject({ number: 1, watching: false, wasWatching: false, state: "merged" });
        expect(yield* Ref.get(freshMerged.commands)).toEqual([]);

        const watch = {
          startedAt: "2026-08-20T00:00:00.000Z",
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-08-20T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        };
        const merged = makeLink(1, { headBranch: "done" });
        const harness = yield* makeHarness({
          readFailure: new PullRequestProviderError({
            provider: SourceControlProviderKind.make("github"),
            operation: "getChangeRequestSummary",
            reason: "missing-tool",
            detail: "gh is not installed.",
          }),
          thread: makeThread([
            { ...merged, snapshot: merged.snapshot && { ...merged.snapshot, state: "merged" } },
            makeLink(2, { headBranch: "idle" }),
            makeLink(3, { headBranch: "watched", watch }),
          ]),
        });
        expect(
          yield* harness.setWatching(true, { repository: "t3tools/t3code", number: 1 }),
        ).toMatchObject({ number: 1, watching: false, state: "merged" });
        expect(
          yield* harness.setWatching(true, { repository: "t3tools/t3code", number: 3 }),
        ).toMatchObject({ watching: true, wasWatching: true });
        expect(
          yield* harness.setWatching(false, { repository: "t3tools/t3code", number: 3 }),
        ).toMatchObject({ wasWatching: true });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.watch", number: 3, watching: true },
          { type: "thread.pull-request.watch", number: 3, watching: false },
        ]);
        const persisted = yield* harness.getThread();
        expect(persisted?.pullRequests?.find((link) => link.number === 3)?.watch).toBeUndefined();
      }),
    ),
  );

  it.effect("watches a PR linked before a repository rename on its existing link", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // link_pull_request on the old name stores the old repository with the URL the host reports.
        const linked = makeLink(9, {
          repository: "t3tools/old-name",
          url: "https://github.com/t3tools/new-name/pull/9",
          source: "agent",
          headBranch: "feature",
        });
        const harness = yield* makeHarness({ thread: makeThread([linked]) });
        yield* harness.setWatching(true, { url: "https://github.com/t3tools/new-name/pull/9" });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          {
            type: "thread.pull-request.watch",
            host: "github.com",
            repository: "t3tools/old-name",
            number: 9,
            watching: true,
          },
        ]);
      }),
    ),
  );

  it.effect("refuses a watch from a subagent thread, whose parent owns the pull request", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(1, { headBranch: "feature" })], {
            lineage: {
              rootThreadId: ThreadId.make("parent"),
              parentThreadId: ThreadId.make("parent"),
              relationshipToParent: "subagent",
            },
          }),
        });
        const error = yield* harness
          .setWatching(true, { repository: "t3tools/t3code", number: 1 })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "PullRequestWatchFromSubagentError" });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    ),
  );

  it.effect("does not end a watch silently on a thread snoozed with no end time", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const watch = {
          startedAt: "2026-08-20T00:00:00.000Z",
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-08-20T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        };
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(3, { headBranch: "approved", watch })]),
          snoozedUntil: "9999-12-31T23:59:59.000Z",
        });
        const result = yield* harness.setWatching(false, {
          repository: "t3tools/t3code",
          number: 3,
        });
        expect(result).toMatchObject({ wasWatching: true });
        // The watch was the only thing that could bring this thread back, so ending it must either
        // wake the thread or tell the agent it is still snoozed.
        const wokeThread = (yield* Ref.get(harness.commands)).some(
          (command) => command.type === "thread.unsnooze",
        );
        const toldStillSnoozed = JSON.stringify(result).toLowerCase().includes("snooze");
        expect({ wokeThread, toldStillSnoozed }).not.toEqual({
          wokeThread: false,
          toldStillSnoozed: false,
        });
      }),
    ),
  );

  it.effect("arms auto-merge while checks are pending and cancels cleanly", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(5, { headBranch: "feature" })]),
          detailChecks: [{ name: "ci", status: "pending", description: null, url: null }],
          detailMergeCapabilities: { merge: false, squash: true, rebase: false },
        });
        const armed = yield* harness.setAutoMergeSettle({ enabled: true });
        expect(armed).toMatchObject({
          status: "armed",
          number: 5,
          mergeMethod: "squash",
        });
        const afterArm = yield* harness.getThread();
        expect(afterArm?.pullRequests?.[0]?.watch?.autoMerge).toMatchObject({
          settleOnMerge: true,
          mergeMethod: "squash",
          pinnedHeadSha: "deadbeef01",
        });

        const cancelled = yield* harness.setAutoMergeSettle({ enabled: false });
        expect(cancelled).toMatchObject({ status: "cancelled", number: 5 });
        const afterCancel = yield* harness.getThread();
        expect(afterCancel?.pullRequests?.[0]?.watch).toBeUndefined();
      }),
    ),
  );

  it.effect("merges and settles immediately when checks are already green", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(6, { headBranch: "feature" })]),
          detailChecks: [{ name: "ci", status: "success", description: null, url: null }],
        });
        const merged = yield* harness.setAutoMergeSettle({ enabled: true });
        expect(merged).toMatchObject({ status: "merged", number: 6, mergeMethod: "merge" });
        expect(yield* Ref.get(harness.mergeActions)).toHaveLength(1);
        const after = yield* harness.getThread();
        expect(after?.settledOverride).toBe("settled");
      }),
    ),
  );

  it.effect("refuses to arm auto-merge on a draft pull request", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(7, { headBranch: "feature" })]),
          detailIsDraft: true,
        });
        const error = yield* harness.setAutoMergeSettle({ enabled: true }).pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "PullRequestOperationError" });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    ),
  );

  it.effect("aborts arming when a concurrent cancel arrives while detail is in flight", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const detailEntered = yield* Deferred.make<void>();
        const detailRelease = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(8, { headBranch: "feature" })]),
          detailChecks: [{ name: "ci", status: "success", description: null, url: null }],
          detailEntered,
          detailRelease,
        });
        const armFiber = yield* Effect.forkChild(harness.setAutoMergeSettle({ enabled: true }));
        yield* Deferred.await(detailEntered);
        const cancelResult = yield* harness.setAutoMergeSettle({ enabled: false });
        expect(cancelResult).toMatchObject({ status: "cancelled", number: 8 });
        yield* Deferred.succeed(detailRelease, undefined);
        const armResult = yield* Fiber.join(armFiber);
        expect(armResult).toMatchObject({ status: "cancelled", number: 8 });
        expect(yield* Ref.get(harness.mergeActions)).toHaveLength(0);
        const after = yield* harness.getThread();
        expect(after?.settledOverride).not.toBe("settled");
        expect(after?.pullRequests?.[0]?.watch).toBeUndefined();
      }),
    ),
  );

  it.effect("arms instead of settling when merge enqueues into a merge queue", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(10, { headBranch: "feature" })]),
          detailChecks: [{ name: "ci", status: "success", description: null, url: null }],
          mergeActionSummary: {
            number: 10,
            title: "Queued PR",
            url: "https://github.com/t3tools/t3code/pull/10",
            state: "open",
            isDraft: false,
            headBranch: "feature",
            baseBranch: "main",
            author: { login: "julius", name: null, avatarUrl: null },
            updatedAt: "2026-08-20T00:00:00.000Z",
            mergeQueue: { position: 1, state: "queued" },
          },
        });
        const result = yield* harness.setAutoMergeSettle({ enabled: true });
        expect(result).toMatchObject({ status: "armed", number: 10 });
        expect(yield* Ref.get(harness.mergeActions)).toHaveLength(1);
        const after = yield* harness.getThread();
        expect(after?.settledOverride).not.toBe("settled");
        expect(after?.pullRequests?.[0]?.watch?.autoMerge?.settleOnMerge).toBe(true);
      }),
    ),
  );
});
