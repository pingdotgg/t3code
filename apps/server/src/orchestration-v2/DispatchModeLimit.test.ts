import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { hasPendingPullRequestWake } from "./pendingGoalWake.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata commands"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "dispatch-mode-limit" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const supervised = { runtimeMode: "approval-required", interactionMode: "default" } as const;

const createThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:dispatch-mode-limit"),
      title: "Before",
      modelSelection: { instanceId, model: "gpt-5" },
      ...supervised,
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

it.layer(layerTest)("DispatchModeLimit", (it) => {
  it.effect("refuses a limited command on a thread its user raised, and records nothing", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:limit-raised");
      yield* createThread(threadId);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise"),
        threadId,
        runtimeMode: "full-access",
      });
      const rename = {
        type: "thread.metadata.update",
        commandId: CommandId.make("rename"),
        threadId,
        title: "After",
      } as const;
      const refused = yield* orchestrator
        .dispatch(rename)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.equal(refused._tag, "OrchestratorThreadAboveModeLimitError");
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "Before");

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower"),
        threadId,
        runtimeMode: "approval-required",
      });
      yield* orchestrator
        .dispatch(rename)
        .pipe(Effect.provideService(DispatchModeLimit, supervised));
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "After");
    }),
  );

  it.effect("refuses to fork a source thread its user raised", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sourceThreadId = ThreadId.make("thread:limit-fork-source");
      const targetThreadId = ThreadId.make("thread:limit-fork-target");
      yield* createThread(sourceThreadId);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise-source"),
        threadId: sourceThreadId,
        runtimeMode: "full-access",
      });
      const fork = {
        type: "thread.fork",
        commandId: CommandId.make("fork"),
        sourceThreadId,
        targetThreadId,
        sourcePoint: { type: "latest_stable" },
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      const refused = yield* orchestrator
        .dispatch(fork)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.ok(refused._tag === "OrchestratorThreadAboveModeLimitError");
      assert.equal(refused.threadId, sourceThreadId);
      assert.isNull(yield* projections.getThreadShell(targetThreadId));

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower-source"),
        threadId: sourceThreadId,
        runtimeMode: "approval-required",
      });
      const retried = yield* orchestrator
        .dispatch(fork)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.equal(retried._tag, "OrchestratorDispatchError");
    }),
  );
});

const layerPolicyDatabase = SqlitePersistence.layerMemory;
const unavailableGoalReads = new Set<ThreadId>();
const layerWithCeiling = Layer.mergeAll(
  layerPolicyDatabase,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerPolicyDatabase),
  ),
  ProviderReplayHarness.layerWithRegistry(
    { name: "runtime-mode-ceiling" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerPolicyDatabase,
      wrapProjectionStore: (store) => ({
        ...store,
        getThreadRecords: (threadId, fields, filter) =>
          unavailableGoalReads.has(threadId) &&
          fields.length === 1 &&
          fields[0] === "providerThreads"
            ? Effect.fail(
                new ProjectionStore.ProjectionStoreReadError({
                  threadId,
                  cause: "transient goal read",
                }),
              )
            : store.getThreadRecords(threadId, fields, filter),
      }),
      runEffectWorker: false,
      managedPolicy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { maxRuntimeMode: "auto-accept-edits" },
      },
    },
  ),
);

const sendMessage = (threadId: ThreadId, id: string) => ({
  type: "message.dispatch" as const,
  commandId: CommandId.make(`send:${id}`),
  threadId,
  messageId: MessageId.make(`message:${id}`),
  text: id,
  attachments: [],
  dispatchMode: { type: "start_immediately" as const },
  createdBy: "user" as const,
  creationSource: "web" as const,
});

/** A thread that ran in full access before the policy arrived, as an import or an older build leaves it. */
const raiseBehindPolicy = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    yield* createThread(threadId);
    const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:raise-behind-policy:${threadId}`),
          type: "thread.runtime-mode-updated",
          threadId,
          occurredAt: yield* DateTime.now,
          payload: { ...thread, runtimeMode: "full-access" },
        },
      ],
    });
  });

it.layer(layerWithCeiling)("runtime mode ceiling", (it) => {
  it.effect("refuses the user's own thread and mode changes above the ceiling", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:ceiling-user");
      const create = {
        type: "thread.create",
        commandId: CommandId.make("create:ceiling-user:full"),
        threadId,
        projectId: ProjectId.make("project:dispatch-mode-limit"),
        title: "Full",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      } as const;
      const refusedCreate = yield* orchestrator.dispatch(create).pipe(Effect.flip);
      assert.ok(refusedCreate._tag === "OrchestratorRuntimeModeAboveCeilingError");
      assert.equal(refusedCreate.refused, "mode");
      assert.equal(refusedCreate.message, "Example Corp limits threads to Auto-accept edits.");
      assert.isNull(yield* projections.getThreadShell(threadId));

      yield* createThread(threadId);
      const raise = yield* orchestrator
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("raise:ceiling-user"),
          threadId,
          runtimeMode: "auto",
        })
        .pipe(Effect.flip);
      assert.equal(raise._tag, "OrchestratorRuntimeModeAboveCeilingError");
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise-to-ceiling:ceiling-user"),
        threadId,
        runtimeMode: "auto-accept-edits",
      });
      assert.equal((yield* projections.getThreadShell(threadId))?.runtimeMode, "auto-accept-edits");
    }),
  );

  it.effect("narrows an MCP caller's limit to the ceiling inside the lock", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:ceiling-mcp");
      yield* createThread(threadId);
      const fullAccessCaller = { runtimeMode: "full-access", interactionMode: "default" } as const;
      const raise = yield* orchestrator
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("raise:ceiling-mcp"),
          threadId,
          runtimeMode: "full-access",
        })
        .pipe(Effect.provideService(DispatchModeLimit, fullAccessCaller), Effect.flip);
      assert.equal(raise._tag, "OrchestratorRuntimeModeAboveCeilingError");

      const raisedThreadId = ThreadId.make("thread:ceiling-mcp-raised");
      yield* raiseBehindPolicy(raisedThreadId);
      const rename = yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("rename:ceiling-mcp"),
          threadId: raisedThreadId,
          title: "After",
        })
        .pipe(Effect.provideService(DispatchModeLimit, fullAccessCaller), Effect.flip);
      assert.equal(rename._tag, "OrchestratorThreadAboveModeLimitError");
      assert.equal((yield* projections.getThreadShell(raisedThreadId))?.title, "Before");
    }),
  );

  const releaseScenarios = [
    "policy",
    "reopened",
    "cleared",
    "own-merge",
    "queued-unwatch",
    "queued-stop",
    "retry-read",
    "reopened-pr",
    "merged-notice",
    "policy-ended",
    "sibling-deferred",
    "sibling-queued",
    "sibling-settled",
    "sibling-unlinked",
    "unwatch",
    "stop-ended",
  ] as const;
  it.effect.each(releaseScenarios)(
    "retains only an eligible quiet PR release across policy and watch changes (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const engine = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`quiet-release-${scenario}`);
        yield* createThread(threadId);
        yield* engine.dispatch(sendMessage(threadId, `${threadId}:goal`));
        const cancel = scenario === "unwatch" || scenario === "stop-ended";
        const blocked =
          scenario === "policy" ||
          scenario === "policy-ended" ||
          scenario === "sibling-deferred" ||
          cancel;
        const ended =
          scenario === "own-merge" ||
          scenario === "policy-ended" ||
          scenario === "stop-ended" ||
          scenario === "queued-unwatch" ||
          scenario === "queued-stop" ||
          scenario === "merged-notice";
        const key = { threadId, host: "github.com", repository: "test/repo", number: 1 };
        yield* engine.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`${threadId}:watch`),
          ...key,
          watching: true,
          checksPending: true,
          link: { source: "agent", url: "https://github.com/test/repo/pull/1" },
        });
        const { thread, runs, providerThreads } = yield* engine.getThreadRecords(threadId, [
          "runs",
          "providerThreads",
        ]);
        const root = runs[0]!;
        const watch = thread.pullRequests![0]!.watch!;
        const now = yield* DateTime.now;
        const updateRun = (status: "running" | "completed") =>
          sink.write({
            events: [
              {
                id: EventId.make(`${threadId}:run:${status}`),
                type: "run.updated",
                threadId,
                runId: root.id,
                occurredAt: now,
                payload: {
                  ...root,
                  status,
                  startedAt: now,
                  completedAt: status === "completed" ? now : null,
                },
              },
            ],
          });
        yield* updateRun(blocked ? "completed" : "running");
        yield* sink.write({
          events: [
            {
              id: EventId.make(`${threadId}:goal-state`),
              type: "provider-thread.updated",
              threadId,
              occurredAt: now,
              payload: {
                ...providerThreads[0]!,
                goal: { objective: "Wait for checks", status: "paused", resumeOnWake: true },
                updatedAt: now,
              },
            },
            ...(blocked
              ? [
                  {
                    id: EventId.make(`${threadId}:old-mode`),
                    type: "thread.runtime-mode-updated" as const,
                    threadId,
                    occurredAt: now,
                    payload: { ...thread, runtimeMode: "full-access" as const },
                  },
                ]
              : []),
          ],
        });
        const sync = (id: string, checksPending: boolean) =>
          engine.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make(`${threadId}:${id}`),
            ...key,
            startedAt: watch.startedAt,
            watch: { ...watch, headSha: "same-head", checksPending },
          });
        if (scenario === "reopened-pr") {
          const close = DateTime.add(now, { seconds: 1 });
          yield* engine.dispatch({
            type: "thread.pull-request-link.sync",
            commandId: CommandId.make(`${threadId}:close`),
            ...key,
            snapshot: {
              state: "closed",
              title: "PR",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: null,
              syncedAt: DateTime.formatIso(DateTime.subtract(now, { seconds: 1 })),
              closedObservedAt: DateTime.formatIso(close),
            },
            stack: null,
          });
          const answer = (id: string, openObservedAt: string) =>
            engine.dispatch({
              type: "thread.pull-request-watch.sync",
              commandId: CommandId.make(`${threadId}:${id}`),
              ...key,
              startedAt: watch.startedAt,
              watch: { ...watch, headSha: "same-head", checksPending: false, openObservedAt },
            });
          yield* answer("older-open", DateTime.formatIso(now)).pipe(Effect.flip);
          assert.isTrue(
            (yield* engine.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.checksPending,
          );
          yield* answer("newer-open", DateTime.formatIso(DateTime.add(close, { seconds: 1 })));
        } else if (ended) {
          yield* engine.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make(`${threadId}:own-end`),
            ...key,
            startedAt: watch.startedAt,
            watch: null,
            ...(scenario === "merged-notice" && {
              wake: {
                text: "The PR was merged.",
                messageId: MessageId.make("message:pr-watch:merged"),
                notification: {
                  source: { kind: "monitor" as const },
                  outcome: "completed" as const,
                  summary: "PR merged",
                },
              },
            }),
          });
        } else yield* sync("release", false);
        const shell = yield* engine.getThreadShell(threadId);
        const link = shell?.pullRequests?.[0];
        if (ended) assert.isUndefined(link?.watch);
        else assert.equal(link?.watch?.checksPending, false);
        const marker = (link?.watch ?? link?.endedWatch)?.pendingGoalReleaseId;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const pending = store
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.flatMap((records) => hasPendingPullRequestWake(records, store)));
        assert.isTrue(yield* pending, "the queued or deferred notice must keep the goal resumable");

        const sibling = { ...key, number: 2 };
        const toggleSibling = (watching: boolean) =>
          engine.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`${threadId}:sibling:${watching}`),
            ...sibling,
            watching,
            checksPending: true,
            link: { source: "agent", url: "https://github.com/test/repo/pull/2" },
          });
        if (scenario === "sibling-deferred" || scenario === "sibling-queued")
          yield* toggleSibling(true);
        const releaseRuns = engine
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.map(({ runs }) => runs.filter((run) => run.id !== root.id)));
        if (scenario === "sibling-settled" || scenario === "sibling-unlinked") {
          yield* toggleSibling(true);
          const second = (yield* engine.getThreadShell(threadId))!.pullRequests!.find(
            (p) => p.number === 2,
          )!.watch!;
          yield* engine.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make(`${threadId}:end-sibling`),
            ...sibling,
            startedAt: second.startedAt,
            watch: null,
          });
          if (scenario === "sibling-unlinked")
            yield* engine.dispatch({
              type: "thread.pull-request.unlink",
              commandId: CommandId.make(`${threadId}:unlink`),
              ...key,
            });
          yield* updateRun("completed");
          yield* engine.resumeQueuedRuns;
          const delivered = (yield* releaseRuns).filter((r) => r.status === "starting");
          assert.lengthOf(delivered, 1);
          assert.isFalse((yield* releaseRuns).some((r) => r.status === "queued"));
          const notice = (yield* store.getMessagesById(threadId, [
            delivered[0]!.userMessageId,
          ])).get(delivered[0]!.userMessageId)?.notification?.source;
          assert.equal(
            notice?.kind === "monitor" && notice.pullRequest?.number,
            scenario === "sibling-unlinked" ? 2 : 1,
          );
          assert.isFalse(yield* pending);
          return;
        }
        if (blocked) {
          assert.lengthOf(yield* releaseRuns, 0);
          assert.isDefined(marker);
          assert.isTrue(
            shell?.pendingBackgroundTasks?.some((task) => task.kind === "monitor" && task.awaited),
            "the thread stays unsettled until its deferred wake is handled",
          );
          if (!ended) yield* sync("repeat-blocked", false);
          if (cancel) {
            yield* engine.dispatch(
              scenario === "unwatch"
                ? {
                    type: "thread.pull-request.watch",
                    commandId: CommandId.make(`${threadId}:unwatch`),
                    ...key,
                    watching: false,
                  }
                : { type: "thread.stop", commandId: CommandId.make(`${threadId}:stop`), threadId },
            );
            const ended = (yield* engine.getThreadShell(threadId))?.pullRequests?.[0]?.endedWatch;
            assert.equal(ended?.startedAt, watch.startedAt);
            assert.isUndefined(ended?.pendingGoalReleaseId);
            assert.isFalse(yield* pending);
          }
          yield* engine.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(`${threadId}:lower`),
            threadId,
            runtimeMode: "approval-required",
          });
          const retry = (id: string) =>
            engine.dispatch({
              type: "thread.pull-request-watch.sync",
              commandId: CommandId.make(`${threadId}:${id}`),
              ...key,
              startedAt: watch.startedAt,
              watch: null,
              retryGoalRelease: true,
            });
          yield* retry("mode-change");
          if (scenario === "sibling-deferred") {
            assert.equal(
              (yield* engine.getThreadShell(threadId))?.pullRequests?.[0]?.watch
                ?.pendingGoalReleaseId,
              marker,
            );
            assert.lengthOf(yield* releaseRuns, 0);
            yield* toggleSibling(false);
          }
          yield* retry("recovery");
          assert.isFalse(yield* pending, "a started release cannot wait for itself");
          assert.deepEqual(
            (yield* releaseRuns).map((r) => [r.status, r.userMessageId]),
            cancel ? [] : [["starting", marker]],
          );
        } else {
          assert.deepEqual(
            (yield* releaseRuns).map((r) => r.status),
            ["queued"],
          );
          if (scenario === "queued-stop") {
            yield* engine.dispatch({
              type: "thread.stop",
              threadId,
              commandId: CommandId.make(`${threadId}:stop`),
            });
            assert.deepEqual(
              (yield* releaseRuns).map((r) => r.status),
              ["cancelled"],
            );
            assert.equal(
              (yield* engine.getThreadShell(threadId))?.pullRequests?.[0]?.endedWatch?.startedAt,
              watch.startedAt,
            );
            assert.isFalse(yield* pending);
            return;
          }
          if (scenario === "queued-unwatch") {
            yield* engine.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make(`${threadId}:unwatch`),
              ...key,
              watching: false,
            });
            assert.isFalse(yield* pending);
          }
          if (scenario === "reopened") yield* sync("reopen", true);
          if (scenario === "cleared")
            yield* sink.write({
              events: [
                {
                  id: EventId.make(`${threadId}:clear`),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: now,
                  payload: { ...providerThreads[0]!, goal: null, updatedAt: now },
                },
              ],
            });
          if (scenario === "retry-read") unavailableGoalReads.add(threadId);
          yield* updateRun("completed");
          yield* engine.resumeQueuedRuns;
          if (scenario === "sibling-queued") {
            assert.deepEqual(
              (yield* releaseRuns).map((r) => r.status),
              ["queued"],
            );
            yield* toggleSibling(false);
            yield* TestClock.adjust("1 second");
          }
          if (scenario === "retry-read") {
            assert.deepEqual(
              (yield* releaseRuns).map((r) => r.status),
              ["queued"],
            );
            unavailableGoalReads.delete(threadId);
            yield* TestClock.adjust("1 second");
          }
          assert.deepEqual(
            (yield* releaseRuns).map((r) => r.status),
            [
              [
                "own-merge",
                "merged-notice",
                "retry-read",
                "reopened-pr",
                "sibling-queued",
              ].includes(scenario)
                ? "starting"
                : "cancelled",
            ],
          );
          assert.equal(yield* pending, scenario === "reopened");
        }
      }),
  );

  it.effect("refuses turns on a thread above the ceiling until its mode is lowered", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:ceiling-raised");
      yield* raiseBehindPolicy(threadId);

      const refused = yield* orchestrator
        .dispatch(sendMessage(threadId, "first"))
        .pipe(Effect.flip);
      assert.ok(refused._tag === "OrchestratorRuntimeModeAboveCeilingError");
      assert.equal(refused.refused, "turn");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      assert.lengthOf((yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs, 0);

      // The user's own housekeeping and the way back down stay open.
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rename:ceiling-raised"),
        threadId,
        title: "After",
      });
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower:ceiling-raised"),
        threadId,
        runtimeMode: "approval-required",
      });
      // Refusals record no receipt, so the same command goes through once the mode is lowered.
      yield* orchestrator.dispatch(sendMessage(threadId, "first"));
      assert.lengthOf((yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs, 1);
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "After");
    }),
  );
});
