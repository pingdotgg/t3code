import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Continuations from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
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

it.live(
  "[#70897] a delegated Claude child reports once when its last background Agent ends in a later run",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const quiescence = Quiescence.makeController();
      const wakes = yield* Queue.unbounded<Continuations.ProviderContinuationRequest>();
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
      const parentPrompts = yield* Queue.unbounded<void>();
      const childPrompts = yield* Queue.unbounded<void>();
      const parent = yield* makeFakeClaudeQueryRunner({
        manual: true,
        sessionId: "22222222-2222-4222-8222-222222222222",
        onOffer: () => Queue.offer(parentPrompts, undefined).pipe(Effect.asVoid),
      });
      const child = yield* makeFakeClaudeQueryRunner({
        manual: true,
        onOffer: () => Queue.offer(childPrompts, undefined).pipe(Effect.asVoid),
      });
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
      const adapters = [
        yield* makeClaudeAdapter({
          ...common,
          instanceId: modelSelection.instanceId,
          queryRunner: parent.runner,
        }),
        yield* makeClaudeAdapter({
          ...common,
          instanceId: reviewer.instanceId,
          queryRunner: child.runner,
          continuationRequests: {
            offer: (request) => Queue.offer(wakes, request).pipe(Effect.asVoid),
          },
        }),
      ];
      const runtime = layerWithRegistry({ name: "delegated-wake" }, layerFromAdapters(adapters), {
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
        // Replays every event, so a state reached before the call still counts.
        const until = <E>(ready: Effect.Effect<boolean, E>) =>
          server.streamDomainEventsFrom(0).pipe(
            Stream.mapEffect(() => ready),
            Stream.filter((reached) => reached),
            Stream.runHead,
          );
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
        yield* Queue.take(parentPrompts);
        yield* parent.controller.emitInit();
        const run = (yield* read(tid)).runs[0]!;
        yield* server.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate"),
          parentThreadId: tid,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId!,
          task: "Get two reviews",
          modelSelection: reviewer,
          completionWake: "always",
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* parent.controller.emitResult({ result: "Waiting for the delegate." });
        const childId = (yield* read(tid)).subagents[0]!.childThreadId!;
        yield* Queue.take(childPrompts);
        const agents = [1, 2].map((i) => ({ taskId: "agent-" + i, toolUseId: "tool-" + i }));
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
          until(read(childId).pipe(Effect.map((p) => p.runs[n - 1]?.status === "completed")));
        yield* reply("Waiting for two reviews.");
        yield* completed(1);
        const interim: string[] = [];
        const final = "Combined both reviews.";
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
          yield* until(
            read(childId).pipe(
              Effect.map(
                (p) => p.subagents.filter((s) => s.status === "completed").length === i + 1,
              ),
            ),
          );
          // The parent's reaction to the ended Agent must finish before the wake's run exists.
          yield* quiescence.awaitIdle;
          yield* requests.offer(wake);
          yield* until(
            read(childId).pipe(
              Effect.map((p) => ["running", "completed"].includes(p.runs[i + 1]?.status ?? "")),
            ),
          );
          const answer = i === 1 ? final : "1 of two reviews received.";
          yield* reply(answer);
          yield* completed(i + 2);
          if (i < 1) {
            interim.push(answer);
          }
        }
        yield* until(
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
        assert.include(p.messages.find((m) => m.delegatedCompletion !== undefined)!.text, final);
        assert.equal(sdk.processCount(), 1);
      }).pipe(
        Effect.provide(runtime),
        Effect.provideService(Quiescence.Quiescence, quiescence.tracker),
      );
    }).pipe(Effect.provide(AdapterHarness.testLayer()), Effect.scoped),
);
