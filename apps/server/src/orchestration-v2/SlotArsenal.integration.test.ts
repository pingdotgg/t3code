import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for slot admission"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "slot-arsenal" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      agentSlots: { enabled: true, scope: "all", slots: 1, queueLength: 2, staleRunMinutes: 30 },
    },
  ),
);

const createThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:slot-arsenal"),
      title: threadId,
      modelSelection: { instanceId, model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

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

it.layer(layerTest)("environment slot arsenal", (it) => {
  it.effect("queues across threads, refuses a full queue, and fills the slot when it frees", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const [a, b, c, d] = ["a", "b", "c", "d"].map((id) => ThreadId.make(`thread:slot-${id}`));
      for (const threadId of [a!, b!, c!, d!]) yield* createThread(threadId);
      const runStatuses = (threadId: ThreadId) =>
        projections
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.map(({ runs }) => runs.map((run) => run.status)));

      yield* orchestrator.dispatch(sendMessage(a!, "a"));
      yield* orchestrator.dispatch(sendMessage(b!, "b"));
      yield* orchestrator.dispatch(sendMessage(c!, "c"));
      assert.deepEqual(yield* runStatuses(a!), ["starting"]);
      assert.deepEqual(yield* runStatuses(b!), ["queued"]);
      assert.deepEqual(yield* runStatuses(c!), ["queued"]);

      // The queue holds two, so the next run is refused rather than stored.
      const refused = yield* orchestrator.dispatch(sendMessage(d!, "d")).pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorDispatchError");
      assert.deepEqual(yield* runStatuses(d!), []);

      // End a's run the way a provider would; the environment starts b by itself.
      const started = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event: OrchestrationV2DomainEvent) =>
            event.type === "run.updated" &&
            event.threadId === b &&
            event.payload.status === "starting",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const aRun = (yield* projections.getThreadRecords(a!, ["runs"])).runs[0]!;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:slot-end-a"),
            type: "run.updated",
            threadId: a!,
            runId: aRun.id,
            occurredAt: now,
            payload: { ...aRun, status: "completed", completedAt: now },
          },
        ],
      });
      yield* Fiber.join(started);
      assert.deepEqual(yield* runStatuses(b!), ["starting"]);
      assert.deepEqual(yield* runStatuses(c!), ["queued"]);
    }),
  );
});
