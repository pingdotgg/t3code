import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as ForkNewThreadReactor from "./ForkNewThreadReactor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const NOW = DateTime.makeUnsafe("2026-12-12T12:00:00.000Z");
const TARGET = ThreadId.make("thread:steward");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5" };

const topLevel: OrchestrationV2AppThread = {
  id: ThreadId.make("thread:new"),
  projectId: ProjectId.make("project:one"),
  title: "Plan the launch",
  providerInstanceId: instanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: ThreadId.make("thread:new"),
  },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: NOW,
  updatedAt: NOW,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
};
const child = (lineage: Partial<OrchestrationV2AppThread["lineage"]>) => ({
  lineage: { ...topLevel.lineage, parentThreadId: ThreadId.make("thread:parent"), ...lineage },
});

describe("announcesNewThread", () => {
  it.each<{
    readonly name: string;
    readonly thread?: Partial<OrchestrationV2AppThread>;
    readonly launchedBy?: string;
    readonly announced: boolean;
  }>([
    { name: "a thread the user starts", announced: true },
    {
      name: "a thread an agent launches",
      thread: { createdBy: "agent", creationSource: "mcp" },
      launchedBy: "thread:some-agent",
      announced: true,
    },
    {
      name: "a thread in another project",
      thread: { projectId: ProjectId.make("project:two") },
      announced: true,
    },
    { name: "a bot thread", thread: { botId: "label-manager" }, announced: false },
    { name: "a subagent", thread: child({ relationshipToParent: "subagent" }), announced: false },
    { name: "a fork", thread: child({ relationshipToParent: "fork" }), announced: false },
    {
      name: "a side chat",
      thread: child({ relationshipToParent: "fork", sideChat: true }),
      announced: false,
    },
    {
      name: "a workflow step",
      thread: { lineage: { ...topLevel.lineage, workflowStep: true } },
      announced: false,
    },
    {
      name: "a task delegated from a linked machine",
      thread: { delegatedFrom: {} as NonNullable<OrchestrationV2AppThread["delegatedFrom"]> },
      announced: false,
    },
    { name: "the configured thread itself", thread: { id: TARGET }, announced: false },
    { name: "a thread the configured thread launched", launchedBy: TARGET, announced: false },
    { name: "an archived thread", thread: { archivedAt: NOW }, announced: false },
    { name: "a deleted thread", thread: { deletedAt: NOW }, announced: false },
    {
      name: "a thread moved here from another machine",
      thread: { historyOrigin: "v1_import" },
      announced: false,
    },
  ])("$name: $announced", ({ thread, launchedBy, announced }) => {
    assert.equal(
      ForkNewThreadReactor.announcesNewThread({
        thread: { ...topLevel, ...thread },
        targetThreadId: TARGET,
        launchedByThreadId: launchedBy === undefined ? undefined : ThreadId.make(launchedBy),
      }),
      announced,
    );
  });
});

const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process runs in these tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ServerSettings.layerTest(),
  ProviderReplayHarness.layerWithRegistry(
    { name: "fork-new-thread" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const createThread = Effect.fn("forkNewThreadTest.createThread")(function* (
  threadId: ThreadId,
  input: { readonly title?: string; readonly launchedBy?: ThreadId } = {},
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project:fork-new-thread"),
    title: input.title ?? `Title of ${threadId}`,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: input.launchedBy === undefined ? "user" : "agent",
    creationSource: input.launchedBy === undefined ? "web" : "mcp",
    ...(input.launchedBy === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`first:${threadId}`),
            text: "Do the work",
            attachments: [],
            senderThreadId: input.launchedBy,
          },
        }),
  });
  return threadId;
});

const setTarget = (threadId: string) =>
  ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((settings) =>
      settings.updateSettings({ forkNewThreadNotifyThreadId: threadId }),
    ),
  );

const latestSequence = EventSink.EventSinkV2.pipe(Effect.flatMap((sink) => sink.latestSequence()));

/**
 * One server's life: a reactor is handed every event stored after `afterSequence` and stops
 * once it has dealt with each. The feed ends, so the wait needs no timer: a stream is pulled
 * past its last event only after the reactor has taken that event.
 */
const react = Effect.fn("forkNewThreadTest.react")(function* (afterSequence: number) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const throughSequence = yield* sink.latestSequence();
  const fed = yield* Deferred.make<void>();
  const reactor = yield* ForkNewThreadReactor.make.pipe(
    Effect.provideService(
      Orchestrator.OrchestratorV2,
      Orchestrator.OrchestratorV2.of({
        ...orchestrator,
        streamDomainEvents: sink.stream({ afterSequence, throughSequence }).pipe(
          Stream.map((stored) => stored.event),
          Stream.orDie,
          Stream.concat(Stream.fromEffectDrain(Deferred.succeed(fed, undefined))),
        ),
      }),
    ),
  );
  yield* reactor.start();
  yield* Deferred.await(fed);
  yield* reactor.drain;
}, Effect.scoped);

/** What the thread was sent, in an order that does not depend on how its messages are stored. */
const received = Effect.fn("forkNewThreadTest.received")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { messages, runs } = yield* orchestrator.getThreadRecords(threadId, ["messages", "runs"]);
  return { texts: messages.map((message) => message.text).toSorted(), messages, runs };
});

const announcement = (threadId: string, title = `Title of ${threadId}`) =>
  `New thread: ${threadId} · ${title}`;

it.layer(layerTest)("ForkNewThreadReactor", (it) => {
  it.effect("queues one message, as an agent's, for each new thread with its title then", () =>
    Effect.gen(function* () {
      const target = yield* createThread(ThreadId.make("thread:target-once"));
      yield* setTarget(target);
      const start = yield* latestSequence;
      yield* createThread(ThreadId.make("thread:once-a"), { title: "Plan the launch" });
      // A thread with no message yet has only its starting title, and is still announced.
      yield* createThread(ThreadId.make("thread:once-b"), { title: "New thread" });
      yield* react(start);

      const { texts, messages, runs } = yield* received(target);
      assert.deepStrictEqual(texts, [
        "New thread: thread:once-a · Plan the launch",
        "New thread: thread:once-b · New thread",
      ]);
      assert.deepStrictEqual(
        messages.map((message) => [message.role, message.createdBy, message.creationSource]),
        messages.map(() => ["user", "agent", "mcp"]),
      );
      // Queue mode: the first starts a run on the idle thread, and the second waits behind it
      // as a run of its own instead of steering it.
      assert.deepStrictEqual(
        runs
          .toSorted((left, right) => left.ordinal - right.ordinal)
          .map((run) => [run.status === "queued", run.explicitQueue === true]),
        [
          [false, false],
          [true, true],
        ],
      );
    }),
  );

  it.effect("sends nothing more when the event log is replayed or the thread changes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const start = yield* latestSequence;
      const target = yield* createThread(ThreadId.make("thread:target-replay"));
      yield* setTarget(target);
      const thread = yield* createThread(ThreadId.make("thread:replay-a"), { title: "Before" });
      yield* react(start);
      assert.deepStrictEqual((yield* received(target)).texts, [announcement(thread, "Before")]);

      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("replay-rename"),
        threadId: thread,
        title: "After",
      });
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("replay-archive"),
        threadId: thread,
      });
      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("replay-unarchive"),
        threadId: thread,
      });
      const later = yield* createThread(ThreadId.make("thread:replay-b"));
      // A restart on the same stored state that is handed every event of this test again.
      yield* react(start);

      assert.deepStrictEqual((yield* received(target)).texts, [
        announcement(thread, "Before"),
        announcement(later),
      ]);
    }),
  );

  it.effect("sends nothing while the setting is empty, and starts once it is set", () =>
    Effect.gen(function* () {
      const target = yield* createThread(ThreadId.make("thread:target-off"));
      yield* setTarget("");
      const start = yield* latestSequence;
      yield* createThread(ThreadId.make("thread:off-a"));
      yield* react(start);
      assert.deepStrictEqual((yield* received(target)).texts, []);

      // The setting is read for each thread, so a running server needs no restart.
      yield* setTarget(target);
      const switchedOn = yield* latestSequence;
      const later = yield* createThread(ThreadId.make("thread:off-b"));
      yield* react(switchedOn);
      assert.deepStrictEqual((yield* received(target)).texts, [announcement(later)]);
    }),
  );

  it.effect(
    "sends nothing, and does not fail, when the configured thread is missing or archived",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const archived = yield* createThread(ThreadId.make("thread:target-archived"));
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("missing-archive"),
          threadId: archived,
        });
        const start = yield* latestSequence;
        const thread = yield* createThread(ThreadId.make("thread:missing-a"));

        yield* setTarget("thread:on-another-machine");
        yield* react(start);
        yield* setTarget(archived);
        yield* react(start);
        assert.deepStrictEqual((yield* received(archived)).texts, []);

        // Nothing was recorded for the thread, so it is not counted as announced.
        const live = yield* createThread(ThreadId.make("thread:target-live"));
        yield* setTarget(live);
        yield* react(start);
        assert.deepStrictEqual((yield* received(live)).texts, [announcement(thread)]);
      }),
  );

  it.effect("skips a thread already given its bot, and one the configured thread launched", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const target = yield* createThread(ThreadId.make("thread:target-bot"));
      yield* setTarget(target);
      const start = yield* latestSequence;
      const setBot = (threadId: ThreadId) =>
        orchestrator.dispatch({
          type: "thread.bot.set",
          commandId: CommandId.make(`set-bot:${threadId}`),
          threadId,
          botId: "label-manager",
        });
      // Its bot is set before the server reads the thread.
      yield* setBot(yield* createThread(ThreadId.make("thread:bot-at-birth")));
      yield* createThread(ThreadId.make("thread:launched-by-target"), { launchedBy: target });
      const launched = yield* createThread(ThreadId.make("thread:launched-by-other"), {
        launchedBy: ThreadId.make("thread:other-agent"),
      });
      const later = yield* createThread(ThreadId.make("thread:bot-later"));
      yield* react(start);
      const announced = [announcement(later), announcement(launched)];
      assert.deepStrictEqual((yield* received(target)).texts, announced);

      // A thread made a bot after it was announced is not announced again.
      yield* setBot(later);
      yield* react(start);
      assert.deepStrictEqual((yield* received(target)).texts, announced);
    }),
  );
});
