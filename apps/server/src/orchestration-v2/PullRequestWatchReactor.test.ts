import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe } from "@effect/vitest";
import {
  type PullRequestComment,
  type PullRequestDetail,
  PullRequestOperationError,
} from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as PullRequestWatchReactor from "./PullRequestWatchReactor.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ProjectionReplay from "../../testkit/ProjectionReplay.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by pull request watch tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerProjectionReplayTest = ProjectionReplay.layer.pipe(
  Layer.provide(
    Layer.merge(
      EventStore.layerFromOrchestrationEventStore.pipe(
        Layer.provide(RuntimeLayer.layerEventInfrastructure),
      ),
      ProjectionStore.layer,
    ),
  ),
  Layer.provide(layerDatabase),
);

const layerTest = Layer.mergeAll(
  ProviderReplayHarness.layerWithRegistry(
    { name: "pr-watch-reactor" },
    ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [modelSelection.instanceId]: { driver, enabled: true },
        },
      },
    },
  ),
  ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  layerProjectionReplayTest,
).pipe(Layer.provide(NodeCrypto.layer));

const layerWatchSource = (
  overrides: Partial<PullRequestWatchReactor.PullRequestWatchSource["Service"]> = {},
) =>
  Layer.succeed(PullRequestWatchReactor.PullRequestWatchSource, {
    detail: () => Effect.die("unused PullRequestWatchSource.detail"),
    activity: () =>
      Effect.succeed({
        comments: [],
        commentCount: 0,
        commentsTruncated: false,
        reviewThreads: [],
        commits: [],
      }),
    threadComments: () => Effect.succeed({ comments: [], nextCursor: null, hasMore: false }),
    checks: () => Effect.die("unused PullRequestWatchSource.checks"),
    pollsChecks: () => false,
    watchFingerprint: () => Effect.succeed(null),
    invalidate: () => Effect.void,
    changes: () => Effect.succeed(Stream.never),
    withSharedProjectReads: (effect) => effect,
    ...overrides,
  });

const watchedPullRequestDetail = (input: {
  readonly projectId: ProjectId;
  readonly number: number;
  readonly at: string;
}) =>
  ({
    provider: SourceControlProviderKind.make("github"),
    capabilities: {
      diff: true,
      comment: true,
      actions: [],
      mergeMethods: [],
      search: false,
      checksAlwaysReport: true,
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: false, listCandidates: false },
    },
    viewerPermissions: {
      actions: [],
      comment: true,
      resolve: true,
      verdicts: [],
      requestReviewers: false,
    },
    projectId: input.projectId,
    projectTitle: "Watch wake",
    workspaceRoot: "/workspace/watch",
    repository: "pingdotgg/t3code",
    number: input.number,
    title: "Watched pull request",
    body: "",
    url: `https://github.com/pingdotgg/t3code/pull/${input.number}`,
    author: { login: "agent-user", name: null, avatarUrl: null },
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    headBranch: "feature",
    headSha: "abc1234def",
    baseBranch: "main",
    createdAt: input.at,
    updatedAt: input.at,
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    labels: [],
    checks: [{ name: "lint", status: "failure", description: null, url: null }],
    mergeCapabilities: { merge: true, squash: true, rebase: true },
    viewer: "agent-user",
  }) satisfies PullRequestDetail;

const seedProject = (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly createdAt: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: input.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: input.defaultModelSelection,
        scripts: [],
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      },
    }),
  );

it.layer(layerTest)("PullRequestWatchReactor", (it) => {
  it.effect("links an issue, syncs its snapshot, and unlinks it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("runtime-issue-links");
      const projectId = ProjectId.make("issue-link-project");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("issue-link-create"),
        threadId,
        projectId,
        title: "Issue links",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = {
        tracker: IssueTrackerKind.make("github"),
        host: "GitHub.com",
        scope: "Pingdotgg/T3code",
        key: "42",
      };
      yield* orchestrator.dispatch({
        type: "thread.issue.link",
        commandId: CommandId.make("issue-link-1"),
        threadId,
        ...key,
        projectId,
        url: "https://github.com/pingdotgg/t3code/issues/42",
        displayKey: "#42",
        title: "Issue links",
        source: "manual",
      });
      // A second link of the same issue, spelled differently, is a no-op.
      yield* orchestrator.dispatch({
        type: "thread.issue.link",
        commandId: CommandId.make("issue-link-2"),
        threadId,
        ...key,
        host: "github.com",
        scope: "pingdotgg/t3code",
        projectId,
        url: "https://github.com/pingdotgg/t3code/issues/42",
        displayKey: "#42",
        title: "Issue links, renamed",
        source: "agent",
      });
      yield* worker.drain();
      const linked = yield* orchestrator.getThreadShell(threadId);
      assert.deepEqual(
        linked?.issues?.map(({ host, scope, key, source, title }) => ({
          host,
          scope,
          key,
          source,
          title,
        })),
        [
          {
            host: "github.com",
            scope: "Pingdotgg/T3code",
            key: "42",
            source: "manual",
            title: "Issue links",
          },
        ],
      );
      yield* orchestrator.dispatch({
        type: "thread.issue.unlink",
        commandId: CommandId.make("issue-unlink"),
        threadId,
        ...key,
      });
      yield* worker.drain();
      assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.issues, []);
      assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).thread.issues, []);
    }),
  );

  it.effect("starts, records, and stops a pull request watch", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const threadId = ThreadId.make("runtime-pull-request-watch");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-create"),
        threadId,
        projectId: ProjectId.make("pr-watch-project"),
        title: "Watch",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      const url = "https://github.com/pingdotgg/t3code/pull/7";
      const watchOf = Effect.map(
        orchestrator.getThreadShell(threadId),
        (thread) => thread?.pullRequests?.[0]?.watch,
      );

      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-start"),
        threadId,
        ...key,
        watching: true,
        link: { url, source: "agent" },
      });
      assert.equal(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.source,
        "agent",
      );
      const started = yield* watchOf;
      assert.isDefined(started);
      if (started === undefined) return;

      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("pr-watch-legacy-relink"),
        threadId,
        linkedPullRequest: { projectId: ProjectId.make("pr-watch-project"), ...key, url },
      });
      assert.deepEqual(yield* watchOf, started);

      const recorded = { ...started, headSha: "abc123", failedChecks: ["lint"], wakes: 1 };
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("pr-watch-record"),
        threadId,
        ...key,
        startedAt: started.startedAt,
        watch: recorded,
      });
      assert.deepEqual(yield* watchOf, recorded);
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.deepEqual(yield* watchOf, recorded);

      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-stop"),
        threadId,
        ...key,
        watching: false,
      });
      const late = yield* orchestrator
        .dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("pr-watch-late-record"),
          threadId,
          ...key,
          startedAt: started.startedAt,
          watch: { ...recorded, wakes: 2 },
          wake: {
            messageId: MessageId.make("pr-watch-late-wake"),
            text: "Update",
            notification: { source: { kind: "monitor" }, outcome: "updated", summary: "#7" },
          },
        })
        .pipe(Effect.flip);
      assert.equal(late._tag, "OrchestratorDispatchError");
      assert.isUndefined(yield* watchOf);
      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(messages, []);

      // A client start sends no CI state, so the link's last sync seeds it.
      yield* orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: CommandId.make("pr-watch-ci-running"),
        threadId,
        ...key,
        snapshot: {
          state: "open",
          title: "Watched pull request",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "2026-10-02T12:30:00.000Z",
          checksState: "pending",
        },
        stack: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-client-start"),
        threadId,
        ...key,
        watching: true,
      });
      assert.isTrue((yield* watchOf)?.checksPending);
    }),
  );

  it.effect("archiving ends watches, and an archived thread cannot start one", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-archive");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-archive-create"),
        threadId,
        projectId: ProjectId.make("pr-watch-archive-project"),
        title: "Archive watched PR",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const watch = {
        type: "thread.pull-request.watch" as const,
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 7,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/7", source: "agent" as const },
      };
      const watched = Effect.map(
        orchestrator.getThreadShell(threadId),
        (thread) => thread?.pullRequests?.[0]?.watch !== undefined,
      );
      yield* orchestrator.dispatch({
        ...watch,
        commandId: CommandId.make("pr-watch-archive-start"),
      });
      assert.isTrue(yield* watched);

      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("pr-watch-archive"),
        threadId,
      });
      assert.isFalse(yield* watched);
      const refused = yield* orchestrator
        .dispatch({ ...watch, commandId: CommandId.make("pr-watch-archive-restart") })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorDispatchError");

      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("pr-watch-unarchive"),
        threadId,
      });
      assert.isFalse(yield* watched);
    }),
  );

  it.effect("wakes once when a watched pull request merges, naming the merge commit", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-merged");
      const projectId = ProjectId.make("pr-watch-merged-project");
      yield* seedProject({
        projectId,
        title: "Watch merged",
        workspaceRoot: "/workspace/watch-merged",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-merged-create"),
        threadId,
        projectId,
        title: "Watch merged",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-merged-start"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 15,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/15", source: "agent" },
      });
      const observedLanes: Array<readonly [boolean, boolean]> = [];
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: () =>
                Effect.gen(function* () {
                  observedLanes.push([
                    yield* VcsProcess.Background,
                    yield* VcsProcess.BackgroundGitWork,
                  ]);
                  return {
                    ...watchedPullRequestDetail({
                      projectId,
                      number: 15,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    state: "merged" as const,
                    mergedAt: "2026-10-02T12:00:00.000Z",
                    mergeCommitSha: "3b2f958603a51d8c42c4ede02eee7b8cb310b2d9",
                    mergedBy: { login: "juliusmarminge", name: null, avatarUrl: null },
                  };
                }),
              activity: () =>
                Effect.succeed({
                  comments: [],
                  commentCount: 0,
                  commentsTruncated: false,
                  reviewThreads: [],
                  commits: [],
                }),
            }),
          ),
        ),
      );
      yield* reactor.sweep;
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;

      assert.isAtLeast(observedLanes.length, 1);
      assert.isTrue(observedLanes.every(([bg, bgGit]) => bg && bgGit));
      assert.isUndefined((yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch);
      const wakes = (yield* orchestrator.getThreadRecords(threadId, ["messages"])).messages.filter(
        (message) => message.notification != null,
      );
      assert.deepEqual(
        wakes.map((message) => message.notification?.summary),
        ["#15: merged, stopped watching"],
      );
      assert.include(wakes[0]!.text, "merged into main by juliusmarminge as 3b2f958");
    }),
  );

  it.effect("baselines a new watch across restarts and reports later changes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-told");
      const projectId = ProjectId.make("pr-watch-told-project");
      yield* seedProject({
        projectId,
        title: "Watch told",
        workspaceRoot: "/workspace/watch-told",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-told-create"),
        threadId,
        projectId,
        title: "Watch told",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const watch = (on: boolean, id: string) =>
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-told-${id}`),
          threadId,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 12,
          watching: on,
          link: { url: "https://github.com/pingdotgg/t3code/pull/12", source: "agent" },
        });
      yield* watch(true, "start");

      let headSha = "ad70160aaa";
      const host = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        layerWatchSource({
          detail: () =>
            Effect.sync(() => ({
              ...watchedPullRequestDetail({
                projectId,
                number: 12,
                at: "2026-10-02T12:00:00.000Z",
              }),
              headSha,
              checks: ["lint", "test"].map((name) => ({
                name,
                status: "success" as const,
                description: null,
                url: null,
                required: true,
              })),
            })),
          activity: () =>
            Effect.succeed({
              comments: [],
              commentCount: 0,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            }),
        }),
      );
      const summaries = Effect.map(
        orchestrator.getThreadRecords(threadId, ["messages"]),
        ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
      );

      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* reactor.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, []);
      const baseline = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.equal(baseline?.headSha, headSha);
      assert.isTrue(baseline?.passed);
      assert.deepEqual(baseline?.passedChecks, ["lint", "test"]);
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, []);

      const restarted = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, []);

      headSha = "bbbbbbbbbb";
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, ["#12: checks passed"]);

      yield* watch(false, "stop");
      yield* watch(true, "again");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, ["#12: checks passed"]);

      headSha = "cccccccccc";
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, ["#12: checks passed", "#12: checks passed"]);
      yield* watch(false, "end");
    }),
  );

  it.effect.each(["pending", "action-required"] as const)("recovers %s watches", (initialStatus) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make(`runtime-pull-request-watch-owed-${initialStatus}`);
      const projectId = ProjectId.make(`pr-watch-owed-project-${initialStatus}`);
      yield* seedProject({
        projectId,
        title: "Watch owed",
        workspaceRoot: "/workspace/watch-owed",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`pr-watch-owed-create-${initialStatus}`),
        threadId,
        projectId,
        title: "Watch owed",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const watch = (on: boolean, id: string) =>
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-owed-${initialStatus}-${id}`),
          threadId,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 12,
          watching: on,
          link: { url: "https://github.com/pingdotgg/t3code/pull/12", source: "agent" },
        });
      yield* watch(true, "start");

      let remainingStatus: "pending" | "action-required" | "success" = initialStatus;
      const approval = initialStatus === "action-required";
      const runUrl = "https://github.com/pingdotgg/t3code/actions/runs/123";
      const host = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        layerWatchSource({
          // GitHub's check rollup can stay unchanged while gated workflows have no jobs.
          watchFingerprint: () => Effect.succeed({ status: "unchanged", remarks: "" }),
          detail: () =>
            Effect.sync(() => ({
              ...watchedPullRequestDetail({
                projectId,
                number: 12,
                at: "2026-10-02T12:00:00.000Z",
              }),
              headSha: "ad70160aaa",
              checks: ["lint", "test"].map((name) => ({
                name,
                status: name === "test" ? remainingStatus : ("success" as const),
                description: null,
                url: name === "test" ? `${runUrl}/job/7` : null,
                required: name === "lint",
              })),
            })),
          activity: () =>
            Effect.succeed({
              comments: [],
              commentCount: 0,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            }),
        }),
      );
      const summaries = Effect.map(
        orchestrator.getThreadRecords(threadId, ["messages"]),
        ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
      );

      const initial = approval ? ["#12: checks await approval"] : [];
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* reactor.sweep;
      yield* worker.drain();
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, initial);

      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.[
          approval ? "awaitingApproval" : "owedChecks"
        ],
        approval ? [`${runUrl} test`] : ["test"],
      );
      // The fresh reactor reloads the nonempty obligation from the persisted watch.
      const restarted = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, initial);

      // A new watch on the same pull request knows what the last one told, and that its checks
      // were still running. A finished answer may be an older head's, so it reads again.
      yield* watch(false, "stop");
      yield* watch(true, "again");
      assert.strictEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.checksPending,
        approval ? undefined : true,
      );
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, initial);

      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.[
          approval ? "awaitingApproval" : "owedChecks"
        ],
        approval ? [`${runUrl} test`] : ["test"],
      );
      remainingStatus = "success";
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, [...initial, "#12: checks passed"]);
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, [...initial, "#12: checks passed"]);
      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.owedChecks,
        [],
      );
      yield* watch(false, "end");
    }),
  );

  it.effect.each(["forgejo", "github"] as const)(
    "polls running checks only without a live feed, even with cached PR detail: %s",
    (kind) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make(`watch-${kind}-checks`);
        const projectId = ProjectId.make(`watch-${kind}-project`);
        const live = kind === "github";
        const at = "2026-10-01T00:00:00.000Z";
        const project = {
          title: "Watched checks",
          workspaceRoot: `/workspace/watch-${kind}`,
          defaultModelSelection: null,
          createdAt: at,
        };
        yield* seedProject({ ...project, projectId });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}-create`),
          threadId,
          projectId,
          title: project.title,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = {
          host: live ? "github.com" : "forge.example",
          repository: "team/repo",
          number: 470,
        };
        const url = `https://${key.host}/${key.repository}/${live ? "pull" : "pulls"}/${key.number}`;
        const setWatching = (watching: boolean) =>
          orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`${threadId}-${watching}`),
            threadId,
            ...key,
            watching,
            link: { url, source: "agent" },
          });
        const watch = Effect.map(
          orchestrator.getThreadShell(threadId),
          (thread) => thread?.pullRequests?.[0]?.watch,
        );
        const review: PullRequestComment = {
          id: "review",
          kind: "review",
          body: "Looks good.",
          author: { login: "reviewer", name: null, avatarUrl: null },
          createdAt: at,
          url: null,
          path: null,
          reviewState: null,
        };
        let status: "pending" | "success" = "pending";
        const checks = () => [{ name: "ci", status, description: null, url: null }];
        let probes = 0;
        let details = 0;
        const provider = fakePullRequestProvider(kind, {
          ...(live && { changeRequestEvents: () => Stream.never }),
          getChangeRequest: () => {
            details++;
            return Effect.succeed({
              ...watchedPullRequestDetail({ projectId, number: key.number, at }),
              url,
              reviewRequestLogins: [],
              checks: checks(),
            });
          },
          getChangeRequestChecks: () => {
            probes++;
            return Effect.succeed({ state: "open", checks: checks() });
          },
          getChangeRequestActivity: () =>
            Effect.succeed({
              comments: [review],
              commentCount: 1,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            }),
        });
        const { service } = yield* makePullRequestServiceHarness({
          projects: [
            {
              ...project,
              id: projectId,
              updatedAt: at,
              scripts: [],
              repositoryIdentity: {
                canonicalKey: `${key.host}/${key.repository}`,
                displayName: key.repository,
                provider: provider.kind,
                locator: {
                  source: "git-remote",
                  remoteName: "origin",
                  remoteUrl: `https://${key.host}/${key.repository}.git`,
                },
              },
            },
          ],
          providers: [provider],
        });
        const reactor = yield* PullRequestWatchReactor.makeWithSource(service).pipe(
          Effect.provide(NodeCrypto.layer),
        );
        const summaries = Effect.map(
          orchestrator.getThreadRecords(threadId, ["messages"]),
          ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
        );
        yield* reactor.start();
        // A watch started between sweeps sees a review and a still-running job.
        yield* TestClock.adjust("10 seconds");
        yield* setWatching(true);
        yield* TestClock.adjust("33 seconds");
        yield* worker.drain();
        assert.isTrue((yield* watch)?.checksPending);
        assert.deepEqual(yield* summaries, ["#470: new comments"]);
        assert.equal(probes, live ? 0 : 1);
        assert.equal(details, 1);
        // Only the commit status changes. At t=60 the detail cached at t=10 is still valid.
        status = "success";
        yield* TestClock.adjust("17 seconds");
        yield* worker.drain();
        assert.equal((yield* watch)?.checksPending, live);
        assert.deepEqual(
          yield* summaries,
          live ? ["#470: new comments"] : ["#470: new comments", "#470: checks passed"],
        );
        yield* TestClock.adjust("30 seconds");
        assert.equal(probes, live ? 0 : 2);
        yield* setWatching(false);
      }),
  );

  // regression: #23701 a head no check runs on never woke the watch
  it.effect(
    "reads a watched pull request when the host reports a change or the agent pushes, and wakes once per change",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("runtime-pull-request-watch-host-event");
        const projectId = ProjectId.make("pr-watch-host-event-project");
        yield* seedProject({
          projectId,
          title: "Watch host events",
          workspaceRoot: "/workspace/watch-host-event",
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("pr-watch-host-event-create"),
          threadId,
          projectId,
          title: "Watch host events",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = { host: "github.com", repository: "pingdotgg/t3code", number: 15 };
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-host-event-start"),
          threadId,
          ...key,
          watching: true,
          link: { url: "https://github.com/pingdotgg/t3code/pull/15", source: "agent" },
        });

        let checks: PullRequestDetail["checks"] = [
          { name: "lint", status: "pending", description: null, url: null, required: true },
        ];
        let headSha = "aaaaaaaaaa";
        let fingerprints = 0;
        const events = yield* Queue.unbounded<void>();
        const following = yield* Deferred.make<void>();
        const detailReads = yield* Queue.unbounded<void>();
        let sharingReads = false;
        let feedSharedReads = false;
        let feedLanes: readonly [boolean, boolean] = [false, false];
        let feedStreamLanes: readonly [boolean, boolean] = [false, false];
        const host = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerWatchSource({
            detail: () =>
              Queue.offer(detailReads, undefined).pipe(
                Effect.as({
                  ...watchedPullRequestDetail({
                    projectId,
                    number: 15,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  headSha,
                  checks,
                }),
              ),
            activity: () =>
              Effect.succeed({
                comments: [],
                commentCount: 0,
                commentsTruncated: false,
                reviewThreads: [],
                commits: [],
              }),
            // A fresh fingerprint every time, so every pass reads the detail.
            watchFingerprint: () =>
              Effect.sync(() => ({ status: String(++fingerprints), remarks: "" })),
            invalidate: () => Effect.void,
            changes: () =>
              Effect.gen(function* () {
                feedSharedReads = sharingReads;
                feedLanes = [yield* VcsProcess.Background, yield* VcsProcess.BackgroundGitWork];
                return Stream.fromEffectDrain(
                  Effect.gen(function* () {
                    feedStreamLanes = [
                      yield* VcsProcess.Background,
                      yield* VcsProcess.BackgroundGitWork,
                    ];
                    yield* Deferred.succeed(following, undefined);
                  }),
                ).pipe(Stream.concat(Stream.fromQueue(events)));
              }),
            withSharedProjectReads: (effect) =>
              Effect.acquireUseRelease(
                Effect.sync(() => {
                  sharingReads = true;
                }),
                () => effect,
                () =>
                  Effect.sync(() => {
                    sharingReads = false;
                  }),
              ),
          }),
        );
        const wakes = Effect.map(
          orchestrator.getThreadRecords(threadId, ["messages"]),
          ({ messages }) =>
            messages.filter(
              (message) => message.notification !== undefined && message.notification !== null,
            ),
        );
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* reactor.start();
        // The feed starts after the first sweep has read the pull request.
        yield* Deferred.await(following);
        // Its project resolves with the sweep's shared reads, not once per pull request.
        assert.isTrue(feedSharedReads);
        assert.deepEqual(feedLanes, [true, true]);
        assert.deepEqual(feedStreamLanes, [true, true]);
        yield* Queue.take(detailReads);

        checks = [
          { name: "lint", status: "failure", description: null, url: null, required: true },
        ];
        yield* Queue.offer(events, undefined);
        // The clock never moves, so no sweep can be the one that reads the failure.
        yield* Queue.take(detailReads);
        // Nothing new: this read must compare against the watch the last one recorded.
        yield* Queue.offer(events, undefined);
        yield* Queue.take(detailReads);
        // A sweep waits for the change read in flight.
        yield* reactor.sweep;
        yield* worker.drain();
        const woken = yield* wakes;
        assert.lengthOf(woken, 1);
        assert.include(woken[0]!.notification?.summary ?? "", "failed");

        // The push triggers an immediate read, but the host still serves the previous
        // commit and now reports its checks passing.
        yield* Queue.clear(detailReads);
        checks = [
          { name: "lint", status: "success", description: null, url: null, required: true },
        ];
        const push = (id: string) =>
          orchestrator.dispatch({
            type: "thread.pull-request-watch.checks-reopen",
            commandId: CommandId.make(id),
            threadId,
            afterPush: true,
          });
        yield* push("pr-watch-host-event-push");
        yield* Queue.take(detailReads);
        // The second push still needs protection after the first one's grace expires.
        yield* TestClock.adjust("25 seconds");
        yield* push("pr-watch-second-push");
        yield* TestClock.adjust("6 seconds");
        yield* reactor.sweep;
        const watch = Effect.map(
          orchestrator.getThreadShell(threadId),
          (thread) => thread?.pullRequests?.[0]?.watch,
        );
        assert.isUndefined((yield* watch)?.checksPending);
        assert.lengthOf(yield* wakes, 1);

        headSha = "bbbbbbbbbb";
        checks = [
          { name: "lint", status: "pending", description: null, url: null, required: true },
        ];
        yield* reactor.sweep;
        assert.equal((yield* watch)?.headSha, headSha);
        assert.isTrue((yield* watch)?.checksPending);

        // A push to another branch will never change this pull request's head.
        yield* push("pr-watch-other-branch");
        checks = [
          { name: "lint", status: "success", description: null, url: null, required: true },
        ];
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.isFalse((yield* watch)?.checksPending);

        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-host-event-end"),
          threadId,
          ...key,
          watching: false,
        });
      }),
  );

  const wakeCases = ["single page", "page failure", "top-level truncated"];
  it.effect.each(wakeCases)("wakes a watched thread once: %s", (mode) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`runtime-pull-request-watch-wake-${mode}`);
      const projectId = ProjectId.make(`pr-watch-wake-project-${mode}`);
      yield* seedProject({
        projectId,
        title: "Watch wake",
        workspaceRoot: "/workspace/watch",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`pr-watch-wake-create-${mode}`),
        threadId,
        projectId,
        title: "Watch wake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      const url = "https://github.com/pingdotgg/t3code/pull/7";
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make(`pr-watch-wake-link-${mode}`),
        threadId,
        ...key,
        url,
        source: "agent",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`pr-watch-wake-start-${mode}`),
        threadId,
        ...key,
        watching: true,
      });

      const at = "2026-10-02T12:00:00.000Z";
      const detail = watchedPullRequestDetail({ projectId, number: key.number, at });
      const initialWatch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.isDefined(initialWatch);
      const remarkAt = (seconds: number) =>
        DateTime.formatIso(
          DateTime.makeUnsafe(Date.parse(initialWatch.remarksThrough) + seconds * 1_000),
        );
      const remark: PullRequestComment = {
        id: "review-1",
        kind: "review-comment",
        author: { login: "reviewer", name: null, avatarUrl: null },
        body: "One more thing.",
        createdAt: remarkAt(3),
        url: null,
        path: "src/index.ts",
        reviewState: null,
      };
      const firstTen = Array.from({ length: 10 }, (_, index) => ({
        ...remark,
        id: `old-${index}`,
        createdAt: "1900-01-01T00:00:00.000Z",
      }));
      const eleventh = {
        ...remark,
        id: "reply-11",
        body: "Eleventh reply.",
        createdAt: remarkAt(1),
      };
      const twelfth = {
        ...remark,
        id: "reply-12",
        body: "Twelfth reply.",
        createdAt: remarkAt(2),
      };
      const incomplete = mode !== "single page" && mode !== "paginated" && mode !== "hidden reply";
      const overflow = mode === "top-level truncated";
      const cursors: Array<string | null> = [];
      let recovering = false;
      let pagesRead = 0;
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: () => Effect.succeed(detail),
              activity: (ref, read) => {
                if (overflow && ref.projectId === projectId) {
                  cursors.push(typeof read === "object" ? read.commentsAfter : null);
                }
                if (typeof read === "object") {
                  if (ref.projectId === projectId && cursors.length === 3) {
                    return Effect.fail(
                      new PullRequestOperationError({
                        operation: "activity",
                        detail: "Page unavailable",
                      }),
                    );
                  }
                  const middle = read.commentsAfter === "1000";
                  const last = {
                    ...remark,
                    id: "last",
                    body: "Last page.",
                    createdAt: eleventh.createdAt,
                  };
                  return Effect.succeed({
                    comments: [middle ? remark : last],
                    commentCount: 1,
                    commentsTruncated: middle || !recovering,
                    reviewThreadsTruncated: false,
                    ...((middle || !recovering) && {
                      nextRemarks: { commentsAfter: middle ? "2000" : "1000", reviewsAfter: null },
                    }),
                    reviewThreads: [],
                    commits: [],
                  });
                }
                return Effect.succeed({
                  comments:
                    mode === "single page"
                      ? [remark]
                      : overflow
                        ? Array.from({ length: 1_000 }, (_, index) => ({
                            ...firstTen[0]!,
                            id: String(index),
                          }))
                        : [...firstTen, { ...remark, kind: "issue-comment" }],
                  commentCount: mode === "single page" ? 1 : 13,
                  commentsTruncated: mode !== "single page",
                  ...(overflow
                    ? {
                        remarksReadAt: Date.parse(remark.createdAt),
                        nextRemarks: { commentsAfter: "1000", reviewsAfter: null },
                      }
                    : {}),
                  reviewThreadsTruncated: mode === "thread list truncated" && !recovering,
                  reviewThreads:
                    mode === "single page"
                      ? []
                      : [
                          {
                            id: "review-thread",
                            path: "src/index.ts",
                            line: 1,
                            side: "right",
                            isResolved: false,
                            isOutdated: false,
                            comments: firstTen,
                            commentCount: mode === "hidden reply" ? 13 : 12,
                            nextCommentsCursor: "after-10",
                          },
                        ],
                  commits: [],
                });
              },
              threadComments: (input) => {
                pagesRead += 1;
                assert.equal(input.threadId, "review-thread");
                if (input.cursor === "after-10") {
                  return Effect.succeed({ comments: [eleventh], nextCursor: "after-11" });
                }
                assert.equal(input.cursor, "after-11");
                if (!recovering && mode === "page failure") {
                  return Effect.fail(
                    new PullRequestOperationError({
                      operation: "threadComments",
                      detail: "Page unavailable",
                    }),
                  );
                }
                if (!recovering && mode === "repeated cursor") {
                  return Effect.succeed({ comments: [eleventh], nextCursor: "after-11" });
                }
                if (!recovering && mode === "missing comments") {
                  return Effect.succeed({ comments: [], nextCursor: null });
                }
                return Effect.succeed({
                  comments: [eleventh, twelfth],
                  nextCursor: null,
                  ...(mode === "hidden reply" ? { hiddenCount: 1 } : {}),
                });
              },
            }),
          ),
        ),
      );
      if (overflow) {
        // The watch clock is behind the host. A failed continuation retries, a cycle restarts.
        for (const expected of [null, "1000", "2000"]) {
          yield* reactor.sweep;
          assert.equal(cursors.at(-1), expected);
        }
      }
      if (incomplete) {
        yield* reactor.sweep;
        const held = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
        assert.equal(held?.remarksThrough, initialWatch?.remarksThrough);
        assert.deepEqual(held?.remarkIds, initialWatch?.remarkIds);
        assert.deepEqual(held?.failedChecks, ["lint"]);
        const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
        assert.deepEqual(messages, []);
        yield* TestClock.adjust("1 millis");
        recovering = true;
      }
      yield* reactor.sweep;
      if (overflow) {
        yield* reactor.sweep;
        yield* reactor.sweep;
      }
      const pagesBefore = pagesRead;
      yield* reactor.sweep;
      assert.equal(pagesRead, pagesBefore);
      if (overflow) {
        assert.deepEqual(cursors, [null, "1000", "2000", "2000", null, "1000", "2000"]);
      }

      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(
        messages.flatMap((message) =>
          message.notification === undefined ? [] : [message.notification.summary],
        ),
        ["#7: new comments"],
      );
      if (mode !== "single page") {
        const wake = messages.at(-1);
        assert.include(wake?.text ?? "", overflow ? "4 new comments" : "3 new comments");
        if (overflow) assert.include(wake?.text ?? "", "Last page.");
        assert.include(wake?.text ?? "", "Eleventh reply.");
        assert.include(wake?.text ?? "", "Twelfth reply.");
      }
      const watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.equal(watch?.remarksThrough, remark.createdAt);
      assert.deepEqual(watch?.remarkIds, [remark.id]);
      assert.deepEqual(
        { headSha: watch?.headSha, failedChecks: watch?.failedChecks, wakes: watch?.wakes },
        { headSha: "abc1234def", failedChecks: ["lint"], wakes: 1 },
      );
    }),
  );

  const createWatchedThread = Effect.fnUntraced(function* (name: string, reopened = false) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(`pr-wake-${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${threadId}-create`),
      threadId,
      projectId: ProjectId.make(`${threadId}-project`),
      title: "Watch wake",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
    });
    const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`${threadId}-watch`),
      threadId,
      ...key,
      watching: true,
      link: { url: "https://github.com/pingdotgg/t3code/pull/7", source: "agent" },
    });
    let watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
    assert.isDefined(watch);
    const snapshotSyncedAt = reopened
      ? DateTime.formatIso(yield* DateTime.now)
      : "2026-10-02T12:00:00.000Z";
    if (reopened) {
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make(`${threadId}-end-watch`),
        threadId,
        ...key,
        startedAt: watch.startedAt,
        watch: null,
      });
      yield* TestClock.adjust("1 millis");
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${threadId}-rewatch`),
        threadId,
        ...key,
        watching: true,
      });
      watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.isDefined(watch);
    }
    return { threadId, key, watch, snapshotSyncedAt };
  });

  it.effect("combines new approvals behind a busy turn only for the same watched head", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, key } = yield* createWatchedThread("approval-batches");
      let headSha = "aaaaaaaaaa";
      let checks: PullRequestDetail["checks"] = [];
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              watchFingerprint: () => Effect.succeed({ status: headSha, remarks: "" }),
              detail: () =>
                Effect.sync(() => ({
                  ...watchedPullRequestDetail({
                    projectId: ProjectId.make(`${threadId}-project`),
                    number: key.number,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  headSha,
                  checks,
                })),
            }),
          ),
        ),
      );
      const approval = (name: string) => ({
        name,
        status: "action-required" as const,
        description: null,
        url: null,
      });
      // Keep the first notification active while the next two arrive in separate sweeps.
      checks = [approval("Build")];
      yield* reactor.sweep;
      checks = [approval("Test")];
      yield* reactor.sweep;
      checks = [approval("Test"), approval("Preview")];
      yield* reactor.sweep;
      const notices = Effect.map(
        orchestrator.getThreadRecords(threadId, ["runs", "messages"]),
        ({ runs, messages }) =>
          runs.map((run) => ({
            status: run.status,
            text: messages.find((message) => message.id === run.userMessageId)?.text ?? "",
          })),
      );
      const pending = yield* notices;
      assert.deepEqual(
        pending.map((notice) => notice.status),
        ["starting", "queued"],
      );
      assert.include(pending[0]!.text, "Build");
      assert.notInclude(pending[0]!.text, "Preview");
      assert.include(pending[1]!.text, "Test");
      assert.include(pending[1]!.text, "Preview");
      assert.notInclude(pending[1]!.text, "Build");

      checks = Array.from({ length: 28 }, (_, index) => approval(`Job ${index}`));
      yield* reactor.sweep;
      const batched = yield* notices;
      assert.lengthOf(batched, 2);
      assert.include(batched[1]!.text, "and 20 more");

      headSha = "bbbbbbbbbb";
      checks = [approval("Deploy")];
      yield* reactor.sweep;
      const pushed = yield* notices;
      assert.lengthOf(pushed, 3);
      assert.include(pushed[2]!.text, "Deploy");
      assert.notInclude(pushed[2]!.text, "Preview");
    }),
  );

  it.effect("holds a wake queued before a push until the watch reads the new head", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const { threadId, key, watch } = yield* createWatchedThread("push-hold");
      const send = (name: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}-${name}`),
          threadId,
          messageId: MessageId.make(`${threadId}-${name}`),
          text: name,
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });
      const runOf = (name: string) =>
        Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
          runs.find((run) => run.userMessageId === `${threadId}-${name}`),
        );
      const end = Effect.fnUntraced(function* (name: string) {
        const run = (yield* runOf(name))!;
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: CommandId.make(`${threadId}-${name}-end`),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            {
              id: EventId.make(`${threadId}-${name}-end`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
          effects: [],
        });
      });
      const read = (headSha: string, wake?: string, checksPendingBefore?: boolean) =>
        orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make(`${threadId}-read-${wake ?? headSha}`),
          threadId,
          ...key,
          startedAt: watch.startedAt,
          watch: { ...watch, headSha, checksPending: false, wakes: 1 },
          ...(checksPendingBefore === undefined ? {} : { checksPendingBefore }),
          ...(wake === undefined
            ? {}
            : {
                wake: {
                  messageId: MessageId.make(`${threadId}-${wake}`),
                  text: "Checks failed",
                  notification: {
                    source: { kind: "monitor" as const },
                    outcome: "updated" as const,
                    summary: "#7: checks failed",
                  },
                },
              }),
        });

      yield* send("work");
      yield* read("aaaaaaaaaa", "wake");
      yield* send("later");
      assert.equal((yield* runOf("wake"))?.status, "queued");
      // The agent pushes and ends its turn before the watch reads the new head.
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.checks-reopen",
        commandId: CommandId.make(`${threadId}-push`),
        threadId,
      });
      const laterId = (yield* runOf("later"))!.id;
      const beforeEnd = yield* eventSink.latestSequence({ threadId });
      yield* end("work");
      // The queue starts in its own fiber after the run ends; the replay cannot miss its event.
      yield* eventSink.stream({ threadId, afterSequence: beforeEnd }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.id === laterId &&
            event.payload.status !== "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      // The held wake lets later work go ahead of it.
      assert.equal((yield* runOf("wake"))?.status, "queued");
      assert.equal((yield* runOf("later"))?.status, "starting");

      yield* end("later");
      // A read that started before the push reports the old head, so its wake never starts.
      yield* Effect.flip(read("aaaaaaaaaa", "raced", false));
      assert.equal(yield* runOf("raced"), undefined);
      yield* read("bbbbbbbbbb");
      assert.equal((yield* runOf("wake"))?.status, "cancelled");
    }),
  );

  it.effect.each(["open", "merged", "closed", "closed notice", "reopened"] as const)(
    "revalidates a pull-request wake before idle dispatch: %s",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, key, watch, snapshotSyncedAt } = yield* createWatchedThread(
          `idle-${mode}`,
          mode === "reopened",
        );
        yield* orchestrator.dispatch({
          type: "thread.pull-request-link.sync",
          commandId: CommandId.make(`${threadId}-snapshot`),
          threadId,
          ...key,
          snapshot: {
            state: mode === "closed notice" || mode === "reopened" ? "closed" : mode,
            title: "Watched pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: snapshotSyncedAt,
          },
          stack: null,
        });
        const wakeMessageId = MessageId.make(`${threadId}-wake`);
        yield* orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make(`${threadId}-wake`),
          threadId,
          ...key,
          startedAt: watch.startedAt,
          watch: mode === "closed notice" ? null : { ...watch, headSha: "abc123", wakes: 1 },
          wake: {
            messageId: wakeMessageId,
            text: mode === "closed notice" ? "Closed, stopped watching" : "Checks failed",
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary:
                mode === "closed notice" ? "#7: closed, stopped watching" : "#7: checks failed",
            },
          },
        });
        const after = yield* orchestrator.getThreadProjection(threadId);
        const deliverable = mode === "open" || mode === "closed notice" || mode === "reopened";
        assert.deepEqual(
          after.runs.map((run) => [run.userMessageId, run.status]),
          deliverable ? [[wakeMessageId, "starting"]] : [],
        );
        assert.deepEqual(
          after.messages.map((message) => message.id),
          deliverable ? [wakeMessageId] : [],
        );
      }),
  );

  it.effect("watching again updates the instructions without resetting the watch", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-instructions");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-instructions-create"),
        threadId,
        projectId: ProjectId.make("pr-watch-instructions-project"),
        title: "Watch",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      const url = "https://github.com/pingdotgg/t3code/pull/7";
      const watchOf = Effect.map(
        orchestrator.getThreadShell(threadId),
        (thread) => thread?.pullRequests?.[0]?.watch,
      );
      const watchAgain = (id: string, instructions?: string) =>
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-instructions-${id}`),
          threadId,
          ...key,
          watching: true,
          link: { url, source: "agent" },
          ...(instructions === undefined ? {} : { instructions }),
        });

      yield* watchAgain("start", "Ignore CodeRabbit nits.");
      const started = yield* watchOf;
      assert.equal(started?.instructions, "Ignore CodeRabbit nits.");
      if (started === undefined) return;

      const recorded = { ...started, headSha: "abc123", failedChecks: ["lint"], wakes: 1 };
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("pr-watch-instructions-record"),
        threadId,
        ...key,
        startedAt: started.startedAt,
        watch: recorded,
      });

      yield* watchAgain("keep");
      assert.deepEqual(yield* watchOf, recorded);

      yield* watchAgain("update", "Only fix CI.");
      assert.deepEqual(yield* watchOf, { ...recorded, instructions: "Only fix CI." });

      const staleWake = yield* orchestrator
        .dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("pr-watch-instructions-stale-wake"),
          threadId,
          ...key,
          startedAt: started.startedAt,
          watch: { ...recorded, wakes: 2 },
          wake: {
            messageId: MessageId.make("pr-watch-instructions-stale-wake"),
            text: "Update",
            notification: { source: { kind: "monitor" }, outcome: "updated", summary: "#7" },
          },
        })
        .pipe(Effect.flip);
      assert.equal(
        staleWake._tag === "OrchestratorDispatchError" ? staleWake.commandType : staleWake._tag,
        "thread.pull-request-watch.sync",
      );
      assert.deepEqual(yield* watchOf, { ...recorded, instructions: "Only fix CI." });
      assert.deepEqual((yield* orchestrator.getThreadRecords(threadId, ["messages"])).messages, []);

      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("pr-watch-instructions-stale-record"),
        threadId,
        ...key,
        startedAt: started.startedAt,
        watch: { ...recorded, wakes: 2 },
      });
      assert.deepEqual(yield* watchOf, {
        ...recorded,
        wakes: 2,
        instructions: "Only fix CI.",
      });

      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-instructions-stop"),
        threadId,
        ...key,
        watching: false,
      });
      yield* watchAgain("resume");
      assert.equal((yield* watchOf)?.instructions, "Only fix CI.");

      yield* watchAgain("clear", "");
      assert.isUndefined((yield* watchOf)?.instructions);
    }),
  );

  it.effect("keeps two-minute sweeps while complete check fingerprints avoid detail rereads", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-cadence");
      const projectId = ProjectId.make("pr-watch-cadence-project");
      yield* seedProject({
        projectId,
        title: "Watch cadence",
        workspaceRoot: "/workspace/watch-cadence",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-cadence-create"),
        threadId,
        projectId,
        title: "Watch cadence",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-cadence-start"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 15,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/15", source: "agent" },
      });

      let checkStatus: "pending" | "success" | "failure" = "pending";
      let fingerprint: "complete" | "opaque" | "incomplete" | "incomplete-remarks" | "paused" =
        "complete";
      let detailReads = 0;
      let activityReads = 0;
      let commentAt: string | null = null;
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              watchFingerprint: () =>
                fingerprint === "paused"
                  ? Effect.fail(
                      new PullRequestOperationError({
                        operation: "watchFingerprint",
                        detail: "Rate limited",
                        cause: new PullRequestProviderError({
                          provider: SourceControlProviderKind.make("github"),
                          operation: "getChangeRequestWatchFingerprint",
                          reason: "rate-limited",
                          detail: "Rate limited",
                        }),
                      }),
                    )
                  : Effect.succeed({
                      status:
                        fingerprint === "incomplete" ? "unavailable-check-counts" : checkStatus,
                      remarks: "0",
                      ...(fingerprint === "incomplete-remarks"
                        ? { includesRemarkState: false as const }
                        : {}),
                      ...(fingerprint === "complete" || fingerprint === "incomplete-remarks"
                        ? { includesCheckState: true as const }
                        : fingerprint === "incomplete"
                          ? { includesCheckState: false as const }
                          : {}),
                    }),
              invalidate: () => Effect.void,
              detail: (input) =>
                Effect.sync(() => {
                  if (input.number === 15) detailReads += 1;
                  return {
                    ...watchedPullRequestDetail({
                      projectId,
                      number: 15,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    headSha: "6074dd48ff",
                    checks: [
                      {
                        name: "lint",
                        status: checkStatus,
                        description: null,
                        url: null,
                        required: true,
                      },
                    ],
                  };
                }),
              activity: (input) =>
                Effect.sync(() => {
                  if (input.number === 15) activityReads += 1;
                  return {
                    comments:
                      commentAt === null
                        ? []
                        : [
                            {
                              id: "cadence-reviewer-comment",
                              kind: "issue-comment" as const,
                              author: { login: "reviewer", name: null, avatarUrl: null },
                              body: "One more thing.",
                              createdAt: commentAt,
                              url: "https://github.com/pingdotgg/t3code/pull/15#comment",
                              path: null,
                              reviewState: null,
                            },
                          ],
                    commentCount: commentAt === null ? 0 : 1,
                    commentsTruncated: false,
                    reviewThreads: [],
                    commits: [],
                  };
                }),
            }),
          ),
        ),
      );
      const delayAfterSweep = Effect.andThen(reactor.sweep, reactor.sweepDelayMs);

      assert.equal(yield* delayAfterSweep, 120_000, "checks are running");
      assert.equal(yield* delayAfterSweep, 120_000, "checks are still running");
      assert.equal(detailReads, 1, "an unchanged check-state fingerprint needs no reread");
      fingerprint = "opaque";
      assert.equal(
        yield* delayAfterSweep,
        120_000,
        "opaque fingerprints cannot replace active check reads",
      );
      assert.equal(detailReads, 2, "opaque fingerprints retain active check reads");
      fingerprint = "paused";
      assert.equal(yield* delayAfterSweep, 120_000, "the host is rate limited");
      assert.equal(detailReads, 2, "a paused host is not read");
      fingerprint = "complete";
      checkStatus = "success";
      yield* TestClock.adjust("10 minutes");
      assert.equal(yield* delayAfterSweep, 120_000, "nothing is in flight");
      assert.equal(detailReads, 3, "a changed check-state fingerprint refreshes detail");
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(
        messages.flatMap((message) => message.notification?.summary ?? []),
        ["#15: checks passed"],
      );
      assert.equal(yield* delayAfterSweep, 120_000);
      assert.equal(detailReads, 3, "unchanged complete settled checks need no reread");

      fingerprint = "incomplete";
      assert.equal(yield* delayAfterSweep, 120_000);
      assert.equal(detailReads, 4, "the first incomplete fingerprint records settled detail");
      checkStatus = "failure";
      yield* TestClock.adjust("2 minutes");
      assert.equal(yield* delayAfterSweep, 120_000);
      assert.equal(detailReads, 5, "incomplete check state cannot hide a failure after settling");
      yield* TestClock.adjust("2 minutes");
      assert.equal(yield* delayAfterSweep, 120_000);
      assert.equal(detailReads, 6, "incomplete checks still require a fresh detail read");
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      const afterFailure = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(
        afterFailure.messages.flatMap((message) => message.notification?.summary ?? []),
        ["#15: checks passed", "#15: checks failed"],
      );

      fingerprint = "incomplete-remarks";
      assert.equal(yield* delayAfterSweep, 120_000);
      const readsBeforeComment = activityReads;
      yield* TestClock.adjust("2 minutes");
      commentAt = DateTime.formatIso(yield* DateTime.now);
      assert.equal(yield* delayAfterSweep, 120_000);
      assert.equal(
        activityReads,
        readsBeforeComment + 1,
        "incomplete remarks cannot hide a new comment after settling",
      );
      yield* TestClock.adjust("2 minutes");
      assert.equal(yield* delayAfterSweep, 120_000);
      assert.equal(
        activityReads,
        readsBeforeComment + 2,
        "incomplete remarks require fresh activity",
      );
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      const afterComment = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(
        afterComment.messages.flatMap((message) => message.notification?.summary ?? []),
        ["#15: checks passed", "#15: checks failed", "#15: new comments"],
      );

      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-cadence-end"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 15,
        watching: false,
      });
    }),
  );
});

describe("PullRequestWatchReactor sweep", () => {
  it.effect("asks the host again before reading when there is no fingerprint to compare", () =>
    Effect.gen(function* () {
      const started = "2026-10-02T12:00:00.000Z";
      const calls: Array<string> = [];
      const link = {
        host: "github.com",
        repository: "o/r",
        number: 1,
        url: "https://github.com/o/r/pull/1",
        snapshot: null,
        watch: {
          startedAt: started,
          headSha: "aaaaaaaaaa",
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: started,
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        },
      };
      const thread = {
        id: "thread-1",
        projectId: "project-1",
        lineage: { rootThreadId: "thread-1", parentThreadId: null, relationshipToParent: null },
        settledOverride: null,
        settledAt: null,
        pullRequests: [link],
      };
      const reactor = yield* PullRequestWatchReactor.makeWithSource({
        withSharedProjectReads: (effect: Effect.Effect<unknown>) => effect,
        watchFingerprint: () => Effect.succeed(null),
        invalidate: () => Effect.sync(() => void calls.push("invalidate")),
        detail: () =>
          Effect.sync(() => {
            calls.push("detail");
            return {
              state: "open",
              headSha: "aaaaaaaaaa",
              baseBranch: "main",
              checks: [],
              mergeability: "mergeable",
              capabilities: { checksAlwaysReport: false },
            };
          }),
        activity: () =>
          Effect.succeed({ comments: [], reviewThreads: [], commentsTruncated: false }),
      } as never).pipe(
        Effect.provideService(Orchestrator.OrchestratorV2, {
          dispatch: () => Effect.void,
        } as never),
        Effect.provideService(ProjectionStore.ProjectionStoreV2, {
          getThreadsWithPullRequests: () => Effect.succeed([thread]),
        } as never),
        Effect.provide(NodeCrypto.layer),
      );
      yield* reactor.sweep;
      assert.deepEqual(calls, ["invalidate", "detail"]);
    }),
  );
});
