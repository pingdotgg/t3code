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

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

// regression: #70897 delegated Claude child keeps its live session until the final background Agent wake replies
it.effect.each([
  { name: "keeps a delegated Claude session until the fourth native Agent gets its answer" },
  {
    name: "reports a delegated Claude result when a wait check sees the dropped wake first",
    dropWake: true,
  },
])("$name", ({ dropWake }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped();
    const wakes = yield* Queue.unbounded<Continuations.ProviderContinuationRequest>();
    const wakeChecked = yield* Queue.unbounded<boolean>();
    const quiescence = Quiescence.makeController();
    let wakeDropped = false;
    let beforeWakeRead: Effect.Effect<void> = Effect.void;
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
    const rawReviewerAdapter = yield* makeClaudeAdapter({
      ...common,
      instanceId: reviewer.instanceId,
      queryRunner: child.runner,
      continuationRequests: {
        offer: (request) => Queue.offer(wakes, request).pipe(Effect.asVoid),
      },
    });
    const reviewerAdapter = {
      ...rawReviewerAdapter,
      openSession: (input: Parameters<typeof rawReviewerAdapter.openSession>[0]) =>
        rawReviewerAdapter.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            ...(session.owesBackgroundWake === undefined
              ? {}
              : {
                  owesBackgroundWake: (
                    providerThread: Parameters<NonNullable<typeof session.owesBackgroundWake>>[0],
                  ) =>
                    Effect.suspend(() => beforeWakeRead).pipe(
                      Effect.andThen(session.owesBackgroundWake!(providerThread)),
                      Effect.map((owes) => owes && !wakeDropped),
                      Effect.tap((owes) => Queue.offer(wakeChecked, owes)),
                    ),
                }),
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
      if (dropWake) {
        // An unawaited command does not hold completion, so only its owed wake holds the task.
        const command = { taskId: "command", toolUseId: "tool-command" };
        const dropped = yield* Deferred.make<Continuations.ProviderContinuationRequest>();
        // The command ends after the turn, just before its completion checks for an owed wake.
        beforeWakeRead = Effect.suspend(() => {
          beforeWakeRead = Effect.void;
          return sdk
            .emitAll(
              [
                F.taskNotification({ ...command, summary: "command finished" }),
                F.bgTasksChanged([]),
                F.init(),
                F.status("requesting"),
              ],
              0,
            )
            .pipe(
              Effect.andThen(Queue.take(wakes)),
              Effect.flatMap((wake) => Deferred.succeed(dropped, wake)),
              Effect.asVoid,
            );
        });
        yield* sdk.emitInit();
        yield* sdk.emitAll([
          F.taskStarted({ ...command, taskType: "local_bash", isBackgrounded: true }),
          F.bgTasksChanged([{ task_id: command.taskId, task_type: "local_bash" }]),
          F.assistantText("Reviewed."),
          F.result({ result: "Reviewed." }),
        ]);
        assert.isTrue(yield* Queue.take(wakeChecked));
        const wake = yield* Deferred.await(dropped);
        yield* awaitEvent(
          read(childId).pipe(
            Effect.map(
              (p) => p.runs[0]?.checkpointId !== null && p.runs[0]?.status === "completed",
            ),
          ),
        );
        // Settlement must finish with earlier roster events first, since they recheck the hold.
        yield* quiescence.awaitIdle;
        // The adapter clears the wake before its roster event; a wait can check in between.
        wakeDropped = true;
        assert.isFalse(yield* server.delegatedTaskResultPending(childId));
        yield* wake.clearIfCurrent!();
        yield* awaitEvent(read(tid).pipe(Effect.map((p) => p.subagents[0]!.result !== null)));
        assert.equal((yield* read(tid)).subagents[0]!.result, "Reviewed.");
        return;
      }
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
      const interim: string[] = [];
      const final = "Combined all four reviews.";
      for (const [i, agent] of agents.entries()) {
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
        const wake = yield* Queue.take(wakes);
        yield* awaitEvent(
          read(childId).pipe(
            Effect.map((p) => p.subagents.filter((s) => s.status === "completed").length === i + 1),
          ),
        );
        // Once the fourth subagent completes, confirm the completion reaction checked the owed wake
        // and held the delegated task open before the continuation worker dispatches the wake.
        if (i === 3) {
          assert.isTrue(yield* Queue.take(wakeChecked));
        }
        yield* requests.offer(wake);
        yield* awaitEvent(
          read(childId).pipe(
            Effect.map((p) => ["running", "completed"].includes(p.runs[i + 1]?.status ?? "")),
          ),
        );
        const answer = i === 3 ? final : i + 1 + " of four reviews received.";
        yield* reply(answer);
        yield* completed(i + 2);
        if (i < 3) {
          interim.push(answer);
        }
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
      const childMessages = (yield* read(childId)).messages;
      for (const text of interim)
        assert.isTrue(childMessages.some((m) => m.role === "assistant" && m.text === text));
      const p = yield* read(tid);
      assert.deepEqual(
        p.subagents.map((s) => s.result),
        [final],
      );
      const completions = p.messages.filter((m) => m.delegatedCompletion !== undefined);
      assert.equal(completions.length, 1);
      assert.include(completions[0]!.text, final);
      assert.equal(sdk.processCount(), 1);
    }).pipe(
      Effect.provide(
        runtime.pipe(Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker))),
      ),
    );
  }).pipe(Effect.provide(AdapterHarness.testLayer()), Effect.scoped),
);
