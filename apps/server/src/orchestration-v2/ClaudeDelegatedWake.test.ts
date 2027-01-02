import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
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
    name: "keeps a follow-up's claim when its last Agent ends before that turn starts",
    wake: "claimed",
    expected: "",
  },
])("a delegated Claude child $name", ({ wake, expected }) =>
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
    const modelSelection = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-4-6",
    };
    const reviewer = { ...modelSelection, instanceId: ProviderInstanceId.make("reviewer") };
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
    const reviewerAdapter: typeof claudeReviewer = {
      ...claudeReviewer,
      openSession: (input) =>
        claudeReviewer.openSession(input).pipe(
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
    };
    const adapters = [
      yield* makeClaudeAdapter({
        ...common,
        instanceId: modelSelection.instanceId,
        queryRunner: parent.runner,
      }),
      reviewerAdapter,
    ];
    const runtime = layerWithRegistry({ name: "four-agents" }, layerFromAdapters(adapters), {
      settings: {
        providerInstances: Object.fromEntries(
          adapters.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
        ),
      },
    });
    yield* Effect.gen(function* () {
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
      yield* awaitEvent(Effect.sync(() => parent.controller.offers().length > 0));
      yield* parent.controller.emitInit();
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
      yield* parent.controller.emitResult({ result: "Waiting for the delegate." });
      yield* awaitEvent(Effect.sync(() => sdk.offers().length > 0));
      const childId = (yield* read(tid)).subagents[0]!.childThreadId!;
      const agents = [1, 2, 3, 4].map((i) => ({ taskId: "agent-" + i, toolUseId: "tool-" + i }));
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
        if (claimed) {
          holdTurn = true;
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
          yield* Deferred.await(turnHeld);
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
          yield* Deferred.succeed(releaseTurn, undefined);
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
          // A linked environment waits on the follow-up's own run, which leaves out earlier runs.
          const latest = (yield* read(childId)).runs.at(-1)!;
          waiter = yield* threads
            .waitForThread({
              threadId: childId,
              projectId: ProjectId.make("project"),
              runId: latest.id,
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
    }).pipe(
      Effect.provide(
        runtime.pipe(Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker))),
      ),
    );
  }).pipe(Effect.provide(AdapterHarness.testLayer()), Effect.scoped),
);
