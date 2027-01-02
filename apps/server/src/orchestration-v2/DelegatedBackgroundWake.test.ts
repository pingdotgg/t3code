import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import { FakeCopilotRuntime, makeFakeCopilotAdapter } from "@t3tools/provider-copilot/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Continuations from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { layerWithRegistry } from "../../testkit/ProviderReplayHarness.ts";
import { makeClaudeAdapter } from "./Adapters/ClaudeAdapter.ts";
import { ClaudeSdkFrames as F, makeFakeClaudeQueryRunner } from "./Adapters/ClaudeQueryFake.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import { layerFromAdapters } from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const modelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-6",
};
const reviewer = { ...modelSelection, instanceId: ProviderInstanceId.make("reviewer") };
const COPILOT_REVIEWER = { instanceId: ProviderInstanceId.make("copilot-test"), model: "auto" };
const agentFrames = (i: number) => ({ taskId: "agent-" + i, toolUseId: "tool-" + i });

/** A Claude parent, its Claude or Copilot child, and their runtime, with nothing started yet. */
const makeHarness = (copilot?: FakeCopilotRuntime) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped();
    const wakes = yield* Queue.unbounded<Continuations.ProviderContinuationRequest>();
    const quiescence = Quiescence.makeController();
    const common = {
      fileSystem,
      path,
      attachmentsDir: root,
      random: yield* SecureRandom.SecureRandom,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      settings: decodeClaudeSettings({}),
      environment: { CLAUDE_CONFIG_DIR: root },
      resolveSettings: async () => ({ effective: {}, provenance: {}, sources: [] }),
    };
    const parent = yield* makeFakeClaudeQueryRunner({
      manual: true,
      sessionId: "22222222-2222-4222-8222-222222222222",
    });
    const child = yield* makeFakeClaudeQueryRunner({ manual: true });
    const sdk = child.controller;
    const project = path.join(root, "projects", "-workspace");
    yield* fileSystem.makeDirectory(project, { recursive: true });
    yield* fileSystem.writeFileString(
      path.join(project, sdk.sessionId + ".jsonl"),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "review" },
        sessionId: sdk.sessionId,
      }) + "\n",
    );
    const claudeReviewer = yield* makeClaudeAdapter({
      ...common,
      instanceId: reviewer.instanceId,
      queryRunner: child.runner,
      continuationRequests: {
        offer: (request) => Queue.offer(wakes, request).pipe(Effect.asVoid),
      },
    });
    const turnHeld = yield* Deferred.make<void>();
    const releaseTurn = yield* Deferred.make<void>();
    let holdTurn = false;
    const holdingTurns = (adapter: typeof claudeReviewer): typeof claudeReviewer => ({
      ...adapter,
      openSession: (input) =>
        adapter.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            startTurn: (turn) =>
              Effect.suspend(() =>
                holdTurn
                  ? Deferred.succeed(turnHeld, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseTurn)),
                    )
                  : Effect.void,
              ).pipe(Effect.andThen(session.startTurn(turn))),
          })),
        ),
    });
    const holdWake = {
      offer: (request: Continuations.ProviderContinuationRequest) =>
        Queue.offer(wakes, request).pipe(Effect.asVoid),
      take: Effect.never,
    };
    const adapters = [
      yield* makeClaudeAdapter({
        ...common,
        instanceId: modelSelection.instanceId,
        queryRunner: parent.runner,
      }),
      holdingTurns(
        copilot === undefined
          ? claudeReviewer
          : yield* makeFakeCopilotAdapter(copilot).pipe(
              Effect.provideService(Continuations.ProviderContinuationRequests, holdWake),
            ),
      ),
    ];
    const runtime = layerWithRegistry({ name: "four-agents" }, layerFromAdapters(adapters), {
      settings: {
        providerInstances: Object.fromEntries(
          adapters.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
        ),
      },
    });
    return {
      runtime: runtime.pipe(
        Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker)),
      ),
      quiescence,
      wakes,
      parent: parent.controller,
      sdk,
      reviewer: copilot === undefined ? reviewer : COPILOT_REVIEWER,
      childPrompted: () =>
        copilot === undefined
          ? sdk.offers().length > 0
          : copilot.sessions.some(({ calls }) => calls.includes("send:immediate")),
      /** Holds the child's next turn before the adapter sees it, until released. */
      holdNextTurn: () => {
        holdTurn = true;
        return {
          held: Deferred.await(turnHeld),
          release: Deferred.succeed(releaseTurn, undefined).pipe(Effect.asVoid),
        };
      },
    };
  });

/** Delegates to the child and stops once it has been given its first prompt. */
const delegate = Effect.fnUntraced(function* ({
  parent,
  reviewer,
  childPrompted,
}: Effect.Success<ReturnType<typeof makeHarness>>) {
  const server = yield* OrchestratorV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const requests = yield* Continuations.ProviderContinuationRequests;
  const tid = ThreadId.make("parent");
  const read = (id: ThreadId) => server.getThreadProjection(id);
  // Establish the event subscription before dispatching so no transition can slip past a cursor.
  const domainTicks = yield* Queue.unbounded<void>();
  yield* server.streamDomainEvents.pipe(
    Stream.runForEach(() => Queue.offer(domainTicks, undefined).pipe(Effect.asVoid)),
    Effect.forkScoped,
  );
  const awaitEvent = <E>(ready: Effect.Effect<boolean, E>) =>
    Effect.gen(function* () {
      while (!(yield* ready)) {
        yield* Queue.take(domainTicks);
      }
    });
  yield* server.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId: tid,
    projectId: ProjectId.make("project"),
    title: "Parent",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* server.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("send"),
    threadId: tid,
    messageId: MessageId.make("request"),
    text: "Ask for reviews",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  yield* awaitEvent(Effect.sync(() => parent.offers().length > 0));
  yield* parent.emitInit();
  const run = (yield* read(tid)).runs[0]!;
  yield* server.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make("delegate"),
    parentThreadId: tid,
    parentRunId: run.id,
    parentNodeId: run.rootNodeId!,
    task: "Get four reviews",
    modelSelection: reviewer,
    completionWake: "always",
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "agent",
    creationSource: "mcp",
  });
  yield* parent.emitResult({ result: "Waiting for the delegate." });
  yield* awaitEvent(Effect.sync(childPrompted));
  const childId = (yield* read(tid)).subagents[0]!.childThreadId!;
  return { server, threads, requests, tid, childId, read, awaitEvent };
});

// regression: #70897 the run that launched the last Agent is no longer the child's latest run
it.effect.each([
  {
    name: "reports once, after its last Agent's wake is answered",
    wake: "answered",
    expected: "Combined all four reviews.",
  },
  {
    name: "reports its latest answer when its last Agent's wake is dropped",
    wake: "dropped",
    expected: "3 of four reviews received.",
  },
  {
    name: "keeps a newer run's claim when its last Agent ends before that run's turn starts",
    wake: "claimed",
    expected: "",
  },
])("a delegated Claude child $name", ({ wake, expected }) =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    const { quiescence, wakes, sdk, holdNextTurn } = harness;
    yield* Effect.gen(function* () {
      const { server, threads, requests, tid, childId, read, awaitEvent } =
        yield* delegate(harness);
      const agents = [1, 2, 3, 4].map(agentFrames);
      yield* sdk.emitInit();
      yield* sdk.emitAll(
        agents.map((agent) =>
          F.taskStarted({
            ...agent,
            taskType: "local_agent",
            subagentType: "general-purpose",
            isBackgrounded: true,
          }),
        ),
      );
      // The SDK answers on the process that received the notification, even if T3 replaces it.
      const reply = (text: string) =>
        sdk.emitAll([F.assistantText(text), F.result({ result: text })], 0);
      const completed = (n: number) =>
        awaitEvent(read(childId).pipe(Effect.map((p) => p.runs[n - 1]?.status === "completed")));
      yield* reply("Waiting for four reviews.");
      yield* completed(1);
      let waiter:
        | Fiber.Fiber<
            Effect.Success<ReturnType<typeof threads.waitForThread>>,
            Effect.Error<ReturnType<typeof threads.waitForThread>>
          >
        | undefined;
      for (const [i, agent] of agents.entries()) {
        const claimed = i === 3 && wake === "claimed";
        const turn = claimed ? holdNextTurn() : undefined;
        if (turn) {
          yield* server.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("follow-up"),
            threadId: childId,
            messageId: MessageId.make("follow-up"),
            text: "How far are you?",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* turn.held;
        }
        yield* sdk.emitAll(
          [
            F.taskNotification({ ...agent, summary: agent.taskId + " finished" }),
            F.bgTasksChanged(
              agents
                .slice(i + 1)
                .map(({ taskId }) => ({ task_id: taskId, task_type: "local_agent" })),
            ),
            F.init(),
            F.status("requesting"),
          ],
          0,
        );
        const request = yield* Queue.take(wakes);
        if (claimed) {
          yield* awaitEvent(
            read(childId).pipe(
              Effect.map((p) => p.subagents.every((s) => s.status === "completed")),
            ),
          );
          const [row] = (yield* read(childId)).providerThreads.filter(
            (thread) => thread.ownerNodeId === null,
          );
          assert.deepInclude(row, { lastRunOrdinal: 5, status: "active" });
          assert.deepEqual(
            row?.pendingBackgroundTasks?.map((task) => task.taskId),
            [agent.taskId],
          );
          yield* turn!.release;
          return;
        }
        yield* awaitEvent(
          read(childId).pipe(
            Effect.map((p) => p.subagents.filter((s) => s.status === "completed").length === i + 1),
          ),
        );
        // Let the finished Agent's reactions run before the continuation worker sees the wake.
        yield* quiescence.awaitIdle;
        assert.isNull((yield* read(tid)).subagents[0]!.result);
        if (i === 3) {
          // A linked environment waits on the task's own run, which launched the Agents.
          const launching = (yield* read(childId)).runs[0]!;
          waiter = yield* threads
            .waitForThread({
              threadId: childId,
              projectId: ProjectId.make("project"),
              runId: launching.id,
              timeoutMs: 60_000,
              untilDelegatedWorkSettled: true,
            })
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* quiescence.awaitIdle;
          assert.isUndefined(waiter.pollUnsafe());
        }
        if (i === 3 && wake === "dropped") {
          yield* request.clearIfCurrent!();
          break;
        }
        yield* requests.offer(request);
        yield* awaitEvent(
          read(childId).pipe(
            Effect.map((p) => ["running", "completed"].includes(p.runs[i + 1]?.status ?? "")),
          ),
        );
        const answer = i === 3 ? expected : i + 1 + " of four reviews received.";
        yield* reply(answer);
        yield* completed(i + 2);
      }
      yield* awaitEvent(
        read(tid).pipe(
          Effect.map(
            (p) =>
              p.subagents.every((s) => s.result !== null) &&
              p.messages.some((m) => m.delegatedCompletion !== undefined),
          ),
        ),
      );
      const waited = yield* Fiber.join(waiter!);
      assert.isFalse(waited.timedOut);
      assert.equal(waited.resultRun?.ordinal, wake === "dropped" ? 4 : 5);
      const p = yield* read(tid);
      assert.deepEqual(
        p.subagents.map((s) => s.result),
        [expected],
      );
      const completions = p.messages.filter((m) => m.delegatedCompletion !== undefined);
      assert.equal(completions.length, 1);
      assert.include(completions[0]!.text, expected);
      assert.equal(sdk.processCount(), 1);
    }).pipe(Effect.provide(harness.runtime));
  }).pipe(Effect.provide(AdapterHarness.testLayer()), Effect.scoped),
);

it.effect("a follow-up to a delegated Claude child waits for the Agent it launched", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    const { quiescence, wakes, sdk } = harness;
    yield* Effect.gen(function* () {
      const { server, requests, tid, childId, read, awaitEvent } = yield* delegate(harness);
      const reply = (text: string) =>
        sdk.emitAll([F.assistantText(text), F.result({ result: text })]);
      const results = read(tid).pipe(Effect.map((p) => p.subagents.map((s) => s.result)));
      yield* sdk.emitInit();
      yield* reply("First answer.");
      yield* awaitEvent(results.pipe(Effect.map(([first]) => first === "First answer.")));
      yield* server.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("follow-up"),
        threadId: childId,
        messageId: MessageId.make("follow-up"),
        text: "Now get a review",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        senderThreadId: tid,
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* awaitEvent(Effect.sync(() => sdk.offers().length > 1));
      const agent = agentFrames(1);
      yield* sdk.emitInit();
      yield* sdk.emitAll([
        F.taskStarted({
          ...agent,
          taskType: "local_agent",
          subagentType: "general-purpose",
          isBackgrounded: true,
        }),
      ]);
      yield* reply("Waiting for the review.");
      yield* awaitEvent(read(childId).pipe(Effect.map((p) => p.runs[1]?.status === "completed")));
      yield* sdk.emitAll([
        F.taskNotification({ ...agent, summary: "review finished" }),
        F.bgTasksChanged([]),
        F.init(),
        F.status("requesting"),
      ]);
      const request = yield* Queue.take(wakes);
      yield* awaitEvent(
        read(childId).pipe(Effect.map((p) => p.subagents.every((s) => s.status === "completed"))),
      );
      yield* quiescence.awaitIdle;
      const child = yield* read(childId);
      // The idle session stores this roster itself, so only the entry can name the follow-up's run.
      assert.deepEqual(
        child.providerThreads.flatMap((thread) =>
          (thread.pendingBackgroundTasks ?? []).map(({ taskId, runId }) => ({ taskId, runId })),
        ),
        [{ taskId: agent.taskId, runId: child.runs[1]!.id }],
      );
      assert.deepEqual(yield* results, ["First answer.", null]);
      yield* requests.offer(request);
      yield* awaitEvent(
        read(childId).pipe(
          Effect.map((p) => ["running", "completed"].includes(p.runs[2]?.status ?? "")),
        ),
      );
      yield* reply("Final review.");
      yield* awaitEvent(results.pipe(Effect.map((all) => all.every((result) => result !== null))));
      assert.deepEqual(yield* results, ["First answer.", "Final review."]);
    }).pipe(Effect.provide(harness.runtime));
  }).pipe(Effect.provide(AdapterHarness.testLayer()), Effect.scoped),
);

/** A Copilot child whose first turn launches background agents, says "Launched" and ends. */
const copilotLaunching = (agents: number) => {
  const copilot = new FakeCopilotRuntime();
  copilot.onSend = (session, message) => {
    session.readPrompt(message);
    for (let i = 1; i <= agents; i++) {
      const toolCallId = "task-" + i;
      session.emit("tool.execution_start", {
        toolCallId,
        toolName: "task",
        arguments: { name: "lister", prompt: "List the files", mode: "background" },
      });
      session.emit(
        "subagent.started",
        { toolCallId, agentName: "explore", agentDisplayName: "lister" },
        { agentId: "agent-" + i },
      );
      session.emit("tool.execution_complete", {
        toolCallId,
        success: true,
        result: { content: "Agent started in background" },
      });
    }
    session.say("Launched");
    session.idle();
  };
  return copilot;
};

const copilotAgentEnds = (copilot: FakeCopilotRuntime, i: number) =>
  copilot.session.emit(
    "subagent.completed",
    { toolCallId: "task-" + i, agentName: "explore" },
    { agentId: "agent-" + i },
  );

/** Copilot's own turn answering an agent that ended while the thread was idle. */
const copilotAnswers = (copilot: FakeCopilotRuntime, i: number, answer: string) => {
  const { session } = copilot;
  copilotAgentEnds(copilot, i);
  session.emit("system.notification", { content: "done", kind: { type: "agent_idle" } });
  session.emit("assistant.turn_start", { turnId: "0" });
  session.say(answer);
  session.idle();
};

it.effect.each([
  { wake: "answered", expected: "The agent found two files" },
  { wake: "dropped", expected: "Launched" },
])(
  "a delegated Copilot child reports once when its idle background agent's answer is $wake",
  ({ wake, expected }) =>
    Effect.gen(function* () {
      const copilot = copilotLaunching(1);
      const harness = yield* makeHarness(copilot);
      const { quiescence, wakes } = harness;
      yield* Effect.gen(function* () {
        const { requests, tid, childId, read, awaitEvent } = yield* delegate(harness);
        yield* awaitEvent(read(childId).pipe(Effect.map((p) => p.runs[0]?.status === "completed")));
        copilotAnswers(copilot, 1, "The agent found two files");
        const request = yield* Queue.take(wakes);
        yield* awaitEvent(
          read(childId).pipe(Effect.map((p) => p.subagents.every((s) => s.status === "completed"))),
        );
        // Let the finished agent's reactions run before the continuation worker sees the wake.
        yield* quiescence.awaitIdle;
        assert.isNull((yield* read(tid)).subagents[0]!.result);
        yield* wake === "dropped" ? request.clearIfCurrent!() : requests.offer(request);
        yield* awaitEvent(
          read(tid).pipe(
            Effect.map(
              (p) =>
                p.subagents[0]!.result !== null &&
                p.messages.some((m) => m.delegatedCompletion !== undefined),
            ),
          ),
        );
        const p = yield* read(tid);
        assert.equal(p.subagents[0]!.result, expected);
        assert.lengthOf(
          p.messages.filter((m) => m.delegatedCompletion !== undefined),
          1,
        );
      }).pipe(Effect.provide(harness.runtime));
    }).pipe(Effect.provide(AdapterHarness.testLayer()), Effect.scoped),
);

it.effect("a delegated Copilot child waits for the second of two buffered answers", () =>
  Effect.gen(function* () {
    const copilot = copilotLaunching(2);
    const harness = yield* makeHarness(copilot);
    const { quiescence, wakes } = harness;
    yield* Effect.gen(function* () {
      const { requests, tid, childId, read, awaitEvent } = yield* delegate(harness);
      yield* awaitEvent(read(childId).pipe(Effect.map((p) => p.runs[0]?.status === "completed")));
      copilotAnswers(copilot, 1, "Answer one");
      copilotAnswers(copilot, 2, "Answer two");
      yield* requests.offer(yield* Queue.take(wakes));
      // Adopting the first answer replays the second, which asks for a turn of its own.
      const second = yield* Queue.take(wakes);
      yield* awaitEvent(read(childId).pipe(Effect.map((p) => p.runs[1]?.status === "completed")));
      yield* quiescence.awaitIdle;
      assert.isNull((yield* read(tid)).subagents[0]!.result);
      yield* requests.offer(second);
      yield* awaitEvent(
        read(tid).pipe(
          Effect.map(
            (p) =>
              p.subagents[0]!.result !== null &&
              p.messages.some((m) => m.delegatedCompletion !== undefined),
          ),
        ),
      );
      const p = yield* read(tid);
      assert.equal(p.subagents[0]!.result, "Answer two");
      assert.lengthOf(
        p.messages.filter((m) => m.delegatedCompletion !== undefined),
        1,
      );
    }).pipe(Effect.provide(harness.runtime));
  }).pipe(Effect.provide(AdapterHarness.testLayer()), Effect.scoped),
);

it.effect("a delegated Copilot child keeps a newer run's claim when its agent ends first", () =>
  Effect.gen(function* () {
    const copilot = copilotLaunching(1);
    const harness = yield* makeHarness(copilot);
    yield* Effect.gen(function* () {
      const { server, childId, read, awaitEvent } = yield* delegate(harness);
      yield* awaitEvent(read(childId).pipe(Effect.map((p) => p.runs[0]?.status === "completed")));
      const turn = harness.holdNextTurn();
      yield* server.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("follow-up"),
        threadId: childId,
        messageId: MessageId.make("follow-up"),
        text: "How far are you?",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* turn.held;
      copilotAgentEnds(copilot, 1);
      yield* awaitEvent(
        read(childId).pipe(Effect.map((p) => p.subagents.every((s) => s.status === "completed"))),
      );
      const [row] = (yield* read(childId)).providerThreads.filter(
        (thread) => thread.ownerNodeId === null,
      );
      assert.deepInclude(row, { lastRunOrdinal: 2, status: "active" });
      assert.deepEqual(
        row?.pendingBackgroundTasks?.map((task) => task.taskId),
        ["agent-1"],
      );
      yield* turn.release;
    }).pipe(Effect.provide(harness.runtime));
  }).pipe(Effect.provide(AdapterHarness.testLayer()), Effect.scoped),
);
