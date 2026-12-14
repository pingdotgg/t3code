// The two callers that stop a Claude turn to recover it, on the real adapter and orchestrator:
// a run whose event ingestion failed, and a later start that finds the turn still running.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ClaudeSettings,
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ClaudeAdapterV2 from "./Adapters/ClaudeAdapterV2.ts";
import {
  ClaudeSdkFrames as F,
  claudeRunnerError,
  type FakeClaudeQueryController,
  makeFakeClaudeQueryRunner,
} from "./Adapters/ClaudeQueryFake.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const settings = Schema.decodeSync(ClaudeSettings)({});
const modelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-6",
};
// What Claude Code 2.1 sends a few milliseconds after an SDK interrupt of a streaming reply.
const interruptResult = F.result({
  subtype: "error_during_execution",
  isError: true,
  result: "",
  terminalReason: "aborted_streaming",
  errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"],
});

type Interrupts = (
  claude: FakeClaudeQueryController,
  call: number,
) => Effect.Effect<void, ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError>;

// Sends messages to one thread and waits on its runs.
const threadDriver = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  worker: EffectWorker.OrchestrationEffectWorkerV2["Service"],
  threadId: ThreadId,
) => {
  let sent = 0;
  const runStatuses = () =>
    orchestrator
      .getThreadProjection(threadId)
      .pipe(Effect.map((projection) => projection.runs.map((run) => run.status)));
  return {
    orchestrator,
    threadId,
    send: (text: string) =>
      orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`send-${++sent}`),
          threadId,
          messageId: MessageId.make(`message-${sent}`),
          text,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.andThen(worker.drain())),
    runStatuses,
    awaitRun: (index: number, statuses: ReadonlyArray<string>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const reached = (all: ReadonlyArray<string>) => statuses.includes(all[index] ?? "");
          const watching = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter((event: OrchestrationV2DomainEvent) => event.type === "run.updated"),
            Stream.mapEffect(() => runStatuses()),
            Stream.filter(reached),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          if (reached(yield* runStatuses())) return yield* Fiber.interrupt(watching);
          yield* Fiber.join(watching);
        }),
      ),
  };
};

type ClaudeThread = ReturnType<typeof threadDriver> & {
  readonly claude: FakeClaudeQueryController;
  readonly armIngestionFailure: () => void;
  readonly nextCall: Effect.Effect<"interrupt" | "close">;
};

const withClaude = <A, E>(
  name: string,
  onInterrupt: Interrupts,
  body: (
    thread: ClaudeThread,
  ) => Effect.Effect<
    A,
    E,
    Orchestrator.OrchestratorV2 | EffectWorker.OrchestrationEffectWorkerV2 | Scope.Scope
  >,
) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(name);
    let interruptCalls = 0;
    // What the adapter asked of the CLI, in order, for a test to wait on.
    const calls = yield* Queue.unbounded<"interrupt" | "close">();
    const fake = yield* makeFakeClaudeQueryRunner({
      manual: true,
      onInterrupt: (claude) =>
        Queue.offer(calls, "interrupt").pipe(
          Effect.andThen(Effect.suspend(() => onInterrupt(claude, ++interruptCalls))),
        ),
      onClose: () => Queue.offer(calls, "close").pipe(Effect.asVoid),
    });
    const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
      instanceId: modelSelection.instanceId,
      settings,
      environment: {},
      attachmentsDir: cwd,
      fileSystem: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
      random: yield* SecureRandom.SecureRandom,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      queryRunner: fake.runner,
    });
    let ingestionFailureArmed = false;
    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make(`thread:${name}`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make(`project:${name}`),
        title: "Stop recovery",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      return yield* body({
        ...threadDriver(orchestrator, worker, threadId),
        claude: fake.controller,
        armIngestionFailure: () => {
          ingestionFailureArmed = true;
        },
        nextCall: Queue.take(calls),
      });
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name },
          ProviderAdapterRegistry.layerSingle(adapter),
          {
            runEffectWorker: false,
            // Fails the ingestor's next node read once it is armed, which fails the run's ingestion.
            wrapProjectionStore: (store) => ({
              ...store,
              isNodeStored: (node) =>
                Effect.suspend(() => {
                  if (!ingestionFailureArmed) return store.isNodeStored(node);
                  ingestionFailureArmed = false;
                  return Effect.fail(
                    new ProjectionStore.ProjectionStoreReadError({ threadId: node.threadId }),
                  );
                }),
            }),
          },
        ),
      ),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

// Claude echoes the prompt it took, then replies.
const reply = (claude: FakeClaudeQueryController, text: string) =>
  claude.emitAndWait(
    F.assistantText(text, { userMessageUuids: [claude.promptUuid(claude.offers().length - 1)] }),
  );

it.effect("an ingestion failure on a live CLI starts the next run on that CLI", () =>
  withClaude(
    "claude-stop-after-ingestion-failure",
    (claude) => claude.emit(interruptResult),
    ({ claude, send, armIngestionFailure, awaitRun, runStatuses, orchestrator, threadId }) =>
      Effect.gen(function* () {
        yield* send("Think it over.");
        armIngestionFailure();
        yield* reply(claude, "Thinking it over.");
        yield* awaitRun(0, ["failed", "interrupted"]);
        assert.equal(claude.interrupts(), 1);
        assert.equal(claude.closeCount(), 0);

        yield* send("Do this instead.");
        yield* reply(claude, "Doing it instead.");
        yield* claude.emitAndWait(F.result({ result: "Doing it instead." }));
        yield* awaitRun(1, ["completed"]);
        assert.equal(claude.closeCount(), 0);
        assert.equal(claude.openedInputs().length, 1);
        assert.equal(claude.offers().length, 2);
        assert.equal((yield* runStatuses())[1], "completed");
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const secondRun = projection.runs[1]!.id;
        assert.isTrue(
          projection.turnItems.some(
            (item) =>
              item.runId === secondRun &&
              item.type === "assistant_message" &&
              item.text === "Doing it instead.",
          ),
        );
      }),
  ),
);

// A failed first interrupt leaves the stored turn running, so the next start recovers it with
// its own Stop. Claude either ignores that Stop or answers it with the turn's result.
it.effect.each(["ignores", "answers"] as const)(
  "a start that recovers a running turn whose CLI %s the Stop",
  (recovery) =>
    withClaude(
      `claude-stop-recovery-${recovery}`,
      (claude, call) =>
        call === 1
          ? Effect.fail(claudeRunnerError("interrupt", "control request failed"))
          : recovery === "answers"
            ? claude.emit(interruptResult)
            : Effect.void,
      ({ claude, send, armIngestionFailure, nextCall, awaitRun, orchestrator, threadId }) =>
        Effect.gen(function* () {
          yield* send("Think it over.");
          armIngestionFailure();
          yield* reply(claude, "Thinking it over.");
          assert.equal(yield* nextCall, "interrupt");
          // The run settles after its failed interrupt once the clock ticks.
          const settled = yield* awaitRun(0, ["failed"]).pipe(Effect.forkScoped);
          yield* TestClock.adjust("1 millis");
          yield* Fiber.join(settled);
          const abandoned = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            abandoned.providerTurns.map((turn) => turn.status),
            ["running"],
          );

          const next = yield* send("Do this instead.").pipe(Effect.forkScoped);
          assert.equal(yield* nextCall, "interrupt");
          if (recovery === "ignores") {
            yield* TestClock.adjust("1999 millis");
            assert.equal(claude.closeCount(), 0);
            yield* TestClock.adjust("1 millis");
            assert.equal(yield* nextCall, "close");
          }
          yield* Fiber.join(next);

          yield* reply(claude, "Doing it instead.");
          yield* claude.emitAndWait(F.result({ result: "Doing it instead." }));
          yield* awaitRun(1, ["completed"]);
          assert.equal(claude.closeCount(), recovery === "ignores" ? 1 : 0);
          assert.equal(claude.openedInputs().length, recovery === "ignores" ? 2 : 1);
        }),
    ),
);
