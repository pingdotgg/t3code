import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  type ModelSelection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  PullRequestUnavailableError,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { pullRequestServiceTestLayer } from "../../testkit/PullRequestFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as KeepAwake from "../background/KeepAwake.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CiRunWatchReactor from "./CiRunWatchReactor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const driver = ProviderDriverKind.make("codex");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const adapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by CI run watch tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  ProviderReplayHarness.layerWithRegistry(
    { name: "ci-run-watch-reactor" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings: { providerInstances: { [modelSelection.instanceId]: { driver, enabled: true } } },
    },
  ),
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  layerDatabase,
).pipe(Layer.provideMerge(NodeCrypto.layer));

type ReadCiRun = PullRequestService.PullRequestService["Service"]["ciRun"];

const sweepWith = (ciRun: ReadCiRun) =>
  Effect.gen(function* () {
    const reactor = yield* CiRunWatchReactor.CiRunWatchReactor;
    yield* reactor.sweep();
  }).pipe(
    Effect.provide(
      CiRunWatchReactor.layer.pipe(Layer.provide(pullRequestServiceTestLayer({ ciRun }))),
    ),
  );

const run = { host: "github.com", repository: "acme/app", runId: 51 };

const watchedThread = Effect.fn("watchedThread")(function* (name: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(name);
  yield* orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`${name}-create`),
    threadId,
    projectId: ProjectId.make("ci-run-watch-project"),
    title: name,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  const start = (attempt: number) =>
    orchestrator.dispatch({
      type: "thread.ci-run-watch.start",
      commandId: CommandId.make(`${name}-watch-${attempt}`),
      threadId,
      ...run,
      url: "https://github.com/acme/app/actions/runs/51",
      title: "Deploy",
    });
  yield* start(1);
  return {
    threadId,
    start,
    pending: Effect.map(
      orchestrator.getThreadShell(threadId),
      (shell) => shell?.pendingBackgroundTasks ?? [],
    ),
    wakes: Effect.map(orchestrator.getThreadRecords(threadId, ["messages"]), ({ messages }) =>
      messages.flatMap(({ notification }) =>
        notification ? [[notification.outcome, notification.summary]] : [],
      ),
    ),
  };
});

it.layer(layerTest)("CiRunWatchReactor", (it) => {
  it.effect("holds the thread while the run is going and wakes it once when it ends", () =>
    Effect.gen(function* () {
      const { pending, wakes, start } = yield* watchedThread("ci-run-ends");
      yield* start(2);
      yield* sweepWith(() =>
        Effect.succeed({ title: "Deploy", status: "in_progress", conclusion: null }),
      );
      assert.deepEqual(
        (yield* pending).map(({ kind, awaited }) => [kind, awaited]),
        [["monitor", true]],
      );
      assert.isTrue(yield* KeepAwake.hasActiveWork);
      assert.deepEqual(yield* wakes, []);

      const finished: ReadCiRun = () =>
        Effect.succeed({ title: "Deploy", status: "completed", conclusion: "failure" });
      yield* sweepWith(finished);
      yield* sweepWith(finished);
      assert.deepEqual(yield* pending, []);
      assert.deepEqual(yield* wakes, [["failed", "Deploy: failure"]]);
    }),
  );

  it.effect("settling ends the watch without a wake", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, pending, wakes, start } = yield* watchedThread("ci-run-settled");
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("ci-run-settle"),
        threadId,
      });
      yield* sweepWith(() => Effect.die("an ended watch is not read"));
      assert.deepEqual(yield* pending, []);
      assert.deepEqual(yield* wakes, []);
      assert.equal((yield* Effect.flip(start(2)))._tag, "OrchestratorDispatchError");
    }),
  );

  it.effect("tells the agent when the run stays unreadable", () =>
    Effect.gen(function* () {
      const { pending, wakes } = yield* watchedThread("ci-run-unreadable");
      const reactor = yield* CiRunWatchReactor.CiRunWatchReactor;
      for (let read = 1; read < 8; read += 1) yield* reactor.sweep();
      assert.lengthOf(yield* pending, 1);
      yield* reactor.sweep();
      assert.deepEqual(yield* pending, []);
      assert.deepEqual(yield* wakes, [["failed", "Deploy: stopped watching, could not read it"]]);
    }).pipe(
      Effect.provide(
        CiRunWatchReactor.layer.pipe(
          Layer.provide(
            pullRequestServiceTestLayer({
              ciRun: () =>
                Effect.fail(new PullRequestUnavailableError({ reason: "provider-unsupported" })),
            }),
          ),
        ),
      ),
    ),
  );
});
