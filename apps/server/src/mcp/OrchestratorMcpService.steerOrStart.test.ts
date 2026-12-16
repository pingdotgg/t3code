import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  MessageId,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2StoredEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const defaultEnvDescriptor: ExecutionEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("environment:steer-or-start-test"),
  label: "Steer Or Start Test",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
    mcpModeLimitHeader: true,
    linkFence: true,
  },
};

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-6.3-astra" };
const projectId = ProjectId.make("project:steer-or-start");

const clientScope = (
  namespace = "external:steer-or-start",
  access: "full-access" | "approval-required" | "read-only" = "full-access",
): McpInvocationScope => ({
  environmentId: defaultEnvDescriptor.environmentId,
  requestNamespace: namespace,
  thread: undefined,
  client: {
    sessionId: namespace,
    label: "test-client",
    access,
    linked: false,
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const makeHarness = (options?: { readonly capabilities?: OrchestrationV2ProviderCapabilities }) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("steer-or-start");
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const steered: Array<ProviderAdapter.ProviderAdapterSteerInput> = [];
    const base = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId,
      driver,
      model: modelSelection.model,
      cwd,
      capabilities: options?.capabilities ?? CodexProviderCapabilities,
      turns,
    });
    const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
      ...base,
      openSession: (input) =>
        base.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            steerTurn: (steerInput) =>
              Effect.sync(() => {
                steered.push(steerInput);
              }),
          })),
        ),
    };
    const layer = OrchestratorMcpService.layer.pipe(
      Layer.provideMerge(
        McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-steer-or-start-",
          name: "steer-or-start",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          environmentDescriptor: defaultEnvDescriptor,
        }),
      ),
    );
    return { cwd, turns, steered, layer };
  });

const completeTurn = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  worker: EffectWorker.OrchestrationEffectWorkerV2["Service"],
  threadId: ThreadId,
  startedTurn: McpToolkitSupport.ScriptedStartedTurn,
  options?: {
    readonly executedModel?: string;
    readonly executedOptions?: ReadonlyArray<{
      readonly id: string;
      readonly value: string | boolean;
    }>;
  },
) =>
  Effect.gen(function* () {
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const providerTurn = projection.providerTurns.find(
      (candidate) => candidate.status === "running",
    )!;
    const settled = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.threadId === threadId &&
          event.type === "run.updated" &&
          event.payload.id === startedTurn.turn.runId &&
          event.payload.status === "completed",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    const now = yield* DateTime.now;
    yield* Effect.forEach(
      [
        {
          type: "provider_turn.updated",
          driver,
          providerTurn: {
            ...providerTurn,
            status: "completed",
            completedAt: now,
            ...(options?.executedModel === undefined ? {} : { model: options.executedModel }),
            ...(options?.executedOptions === undefined
              ? {}
              : { executedOptions: options.executedOptions }),
          },
        },
        {
          type: "turn.terminal",
          driver,
          providerThreadId: providerTurn.providerThreadId,
          providerTurnId: providerTurn.id,
          runOrdinal: startedTurn.turn.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        },
      ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
      (event) => Queue.offer(startedTurn.events, event),
      { discard: true },
    );
    yield* Fiber.join(settled);
    yield* worker.drain();
  });

const watchTurnRunning = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
) =>
  Effect.all(
    [
      orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event: OrchestrationV2StoredEvent["event"]) =>
            event.threadId === threadId &&
            event.type === "run.updated" &&
            event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      ),
      orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event: OrchestrationV2StoredEvent["event"]) =>
            event.threadId === threadId &&
            event.type === "provider-turn.updated" &&
            event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      ),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.map(([runFiber, turnFiber]) =>
      Effect.all([Fiber.join(runFiber), Fiber.join(turnFiber)], { discard: true }),
    ),
  );

describe("OrchestratorMcpService mode:'steer_or_start' and executedOptions", () => {
  it.effect(
    "advertises atomicSteerOrStart, steers running turns, starts idle turns, handles completion race, rejects replacement runs, and reconciles same-clientRequestId retries without queueing or restarting",
    () =>
      Effect.gen(function* () {
        const { cwd, turns, steered, layer } = yield* makeHarness();
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const scope = clientScope();

          // Capability negotiation advertises atomicSteerOrStart: true.
          const capabilities = yield* service.capabilities(scope);
          assert.equal(capabilities.features.atomicSteerOrStart, true);

          const threadId = ThreadId.make("thread:steer-or-start-main");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-main"),
            threadId,
            projectId,
            title: "Main thread",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          // 1. Idle thread -> starts once.
          const r1Running = yield* watchTurnRunning(orchestrator, threadId);
          const started1 = yield* service.sendToThread(scope, {
            threadId,
            message: "Start run 1",
            mode: "steer_or_start",
            clientRequestId: "start-r1",
          });
          yield* worker.drain();
          yield* r1Running;
          assert.equal(started1.delivery, "started");

          // Lost response + same-clientRequestId retry while R1 is now running reconciles cleanly.
          const started1Retry = yield* service.sendToThread(scope, {
            threadId,
            message: "Start run 1",
            mode: "steer_or_start",
            clientRequestId: "start-r1",
          });
          assert.equal(started1Retry.delivery, "started");
          assert.equal(started1Retry.runId, started1.runId);
          assert.equal(started1Retry.messageId, started1.messageId);

          // 2. Steerable active turn -> steers R1 with expectedRunId matching R1.
          const steeredResult = yield* service.sendToThread(scope, {
            threadId,
            message: "Steer run 1",
            mode: "steer_or_start",
            expectedRunId: started1.runId,
            clientRequestId: "steer-r1",
          });
          yield* worker.drain();
          assert.equal(steeredResult.delivery, "steered");
          assert.equal(steeredResult.runId, started1.runId);
          assert.equal(steered.length, 1);

          // 3. Turn completion racing with send: R1 completes with verified executedOptions,
          // then steer_or_start with expectedRunId = R1 atomically starts R2.
          yield* completeTurn(orchestrator, worker, threadId, turns[0]!, {
            executedModel: "gpt-6.3-astra",
            executedOptions: [
              { id: "reasoningEffort", value: "high" },
              { id: "serviceTier", value: "priority" },
            ],
          });

          // Verify t3_thread_read surfaces executedModel + executedOptions on recentRuns.
          const readAfterR1 = yield* service.readThread(scope, { threadId, runLimit: 5 });
          assert.equal(readAfterR1.recentRuns[0]?.executedModel, "gpt-6.3-astra");
          assert.deepEqual(readAfterR1.recentRuns[0]?.executedOptions, [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "priority" },
          ]);

          // Same-ID retry of steer after R1 completed still replays the original steer receipt.
          const steeredRetry = yield* service.sendToThread(scope, {
            threadId,
            message: "Steer run 1",
            mode: "steer_or_start",
            expectedRunId: started1.runId,
            clientRequestId: "steer-r1",
          });
          assert.equal(steeredRetry.delivery, "steered");
          assert.equal(steeredRetry.runId, started1.runId);
          assert.equal(steeredRetry.messageId, steeredResult.messageId);
          assert.equal(steered.length, 1);

          const r2Running = yield* watchTurnRunning(orchestrator, threadId);
          const started2 = yield* service.sendToThread(scope, {
            threadId,
            message: "Start run 2 after R1 completion",
            mode: "steer_or_start",
            expectedRunId: started1.runId,
            clientRequestId: "start-r2",
          });
          yield* worker.drain();
          yield* r2Running;
          assert.equal(started2.delivery, "started");
          assert.notEqual(started2.runId, started1.runId);

          // 4. Replacement run: expectedRunId = R1 while R2 is active -> typed conflict, zero side effects.
          const staleActive = yield* service
            .sendToThread(scope, {
              threadId,
              message: "Stale send expecting R1 while R2 runs",
              mode: "steer_or_start",
              expectedRunId: started1.runId,
              clientRequestId: "stale-active",
            })
            .pipe(Effect.flip);
          assert.equal(staleActive.code, "send_conflict");
          assert.deepEqual(staleActive.conflict, {
            reason: "stale_expected_run",
            activeRunId: started2.runId,
            latestRunId: started2.runId,
            expectedRunId: started1.runId,
          });

          // Complete R2 without executedOptions -> omitted (never fabricated).
          yield* completeTurn(orchestrator, worker, threadId, turns[1]!);
          const readAfterR2 = yield* service.readThread(scope, { threadId, runLimit: 5 });
          assert.equal("executedOptions" in readAfterR2.recentRuns[0]!, false);

          // Replacement run (idle): expectedRunId = R1 when latest is R2 -> typed conflict, zero side effects.
          const staleIdle = yield* service
            .sendToThread(scope, {
              threadId,
              message: "Stale send expecting R1 after R2 finished",
              mode: "steer_or_start",
              expectedRunId: started1.runId,
              clientRequestId: "stale-idle",
            })
            .pipe(Effect.flip);
          assert.equal(staleIdle.code, "send_conflict");
          assert.deepEqual(staleIdle.conflict, {
            reason: "stale_expected_run",
            activeRunId: null,
            latestRunId: started2.runId,
            expectedRunId: started1.runId,
          });

          // Verify zero queued runs and zero restarts occurred.
          const finalProjection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(finalProjection.runs.filter((run) => run.status === "queued").length, 0);
          assert.equal(finalProjection.runs.length, 2);
          assert.equal(finalProjection.attempts.length, 2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "serializes simultaneous steer_or_start sends under the thread lock so only one starts and zero queue",
    () =>
      Effect.gen(function* () {
        const { cwd, layer } = yield* makeHarness();
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const scope = clientScope();
          const threadId = ThreadId.make("thread:steer-or-start-simultaneous");

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-simultaneous"),
            threadId,
            projectId,
            title: "Simultaneous sends",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          // Two concurrent sends on an idle thread: one starts (status "starting"),
          // the second sees an unsteerable "starting" active run and conflicts with zero queueing.
          const [first, second] = yield* Effect.all(
            [
              service
                .sendToThread(scope, {
                  threadId,
                  message: "Concurrent A",
                  mode: "steer_or_start",
                  clientRequestId: "concurrent-a",
                })
                .pipe(Effect.result),
              service
                .sendToThread(scope, {
                  threadId,
                  message: "Concurrent B",
                  mode: "steer_or_start",
                  clientRequestId: "concurrent-b",
                })
                .pipe(Effect.result),
            ],
            { concurrency: "unbounded" },
          );
          yield* worker.drain();

          const successes = [first, second].filter(Result.isSuccess);
          const failures = [first, second].filter(Result.isFailure);
          assert.equal(successes.length, 1);
          assert.equal(failures.length, 1);
          assert.equal(successes[0]!.success.delivery, "started");
          assert.equal(failures[0]!.failure.code, "send_conflict");
          assert.equal(failures[0]!.failure.conflict?.reason, "unsteerable_active_run");

          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(projection.runs.length, 1);
          assert.equal(projection.runs.filter((run) => run.status === "queued").length, 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "rejects queued, blocked, incompatible, unsteerable (stale capabilities), unauthorized, and finished-child states with zero side effects",
    () =>
      Effect.gen(function* () {
        // Provider that does NOT support active steering (only interrupt-restart + queue).
        const nonSteerableCapabilities: OrchestrationV2ProviderCapabilities = {
          ...CodexProviderCapabilities,
          turns: {
            ...CodexProviderCapabilities.turns,
            supportsActiveSteering: false,
            supportsSteeringByInterruptRestart: true,
            supportsQueuedMessages: true,
          },
        };
        const { cwd, turns, layer } = yield* makeHarness({
          capabilities: nonSteerableCapabilities,
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const scope = clientScope();
          const threadId = ThreadId.make("thread:steer-or-start-conflicts");

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-conflicts"),
            threadId,
            projectId,
            title: "Conflicts thread",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          // Incompatible options: freshContext and outputSchema must reject with send_conflict.
          const freshErr = yield* service
            .sendToThread(scope, {
              threadId,
              message: "Fresh context",
              mode: "steer_or_start",
              freshContext: true,
            })
            .pipe(Effect.flip);
          assert.equal(freshErr.code, "send_conflict");
          assert.equal(freshErr.conflict?.reason, "incompatible_options");

          const schemaErr = yield* service
            .sendToThread(scope, {
              threadId,
              message: "Structured output",
              mode: "steer_or_start",
              outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
            })
            .pipe(Effect.flip);
          assert.equal(schemaErr.code, "send_conflict");
          assert.equal(schemaErr.conflict?.reason, "incompatible_options");

          // Guardrail: expectedRunId / allowStartOnFinishedChild rejected on legacy modes.
          const legacyArgErr = yield* service
            .sendToThread(scope, {
              threadId,
              message: "Legacy mode with steer_or_start option",
              mode: "auto",
              allowStartOnFinishedChild: true,
            })
            .pipe(Effect.flip);
          assert.equal(legacyArgErr.code, "invalid_request");

          // Unauthorized (narrower client mode than thread's full-access).
          const unauthErr = yield* service
            .sendToThread(clientScope("narrow-client", "approval-required"), {
              threadId,
              message: "Unauthorized",
              mode: "steer_or_start",
            })
            .pipe(Effect.flip);
          assert.equal(unauthErr.code, "runtime_mode_escalation_denied");

          // Start a turn on the non-steerable provider.
          const r1Running = yield* watchTurnRunning(orchestrator, threadId);
          const started = yield* service.sendToThread(scope, {
            threadId,
            message: "Run on non-steerable provider",
            mode: "steer_or_start",
          });
          yield* worker.drain();
          yield* r1Running;

          // Stale capabilities: provider does NOT support active steering -> MUST NOT restart or queue!
          const unsteerableErr = yield* service
            .sendToThread(scope, {
              threadId,
              message: "Try steering non-steerable turn",
              mode: "steer_or_start",
            })
            .pipe(Effect.flip);
          assert.equal(unsteerableErr.code, "send_conflict");
          assert.equal(unsteerableErr.conflict?.reason, "unsteerable_active_run");
          assert.equal(unsteerableErr.conflict?.activeRunId, started.runId);

          // Pending question blocks steer_or_start with pendingQuestionRequestIds.
          const questionId = RuntimeRequestId.make("req:question-1");
          const currentProjection = yield* orchestrator.getThreadProjection(threadId);
          const runningTurn = currentProjection.providerTurns[0]!;
          const now = yield* DateTime.now;
          const beforeQuestionSeq = yield* orchestrator.getThreadEventSequence(threadId);
          yield* Queue.offer(turns[0]!.events, {
            type: "runtime_request.updated",
            driver,
            threadId,
            runtimeRequest: {
              id: questionId,
              nodeId: runningTurn.nodeId,
              providerTurnId: runningTurn.id,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: currentProjection.providerThreads[0]!.providerSessionId!,
              },
              createdAt: now,
              resolvedAt: null,
            },
          });
          yield* orchestrator.streamDomainEventsFrom(beforeQuestionSeq).pipe(
            Stream.filter(
              (event) =>
                event.threadId === threadId &&
                event.type === "runtime-request.updated" &&
                event.payload.id === questionId,
            ),
            Stream.take(1),
            Stream.runDrain,
          );

          const blockedErr = yield* service
            .sendToThread(scope, {
              threadId,
              message: "Send while blocked on question",
              mode: "steer_or_start",
            })
            .pipe(Effect.flip);
          assert.equal(blockedErr.code, "send_conflict");
          assert.equal(blockedErr.conflict?.reason, "blocked_by_pending_request");
          assert.deepEqual(blockedErr.conflict?.pendingQuestionRequestIds, [questionId]);

          // Queued run present -> rejects with queued_runs_present.
          yield* service.sendToThread(scope, {
            threadId,
            message: "Explicitly queued turn",
            mode: "queue",
          });
          yield* worker.drain();

          const queuedErr = yield* service
            .sendToThread(scope, {
              threadId,
              message: "Send while queue non-empty",
              mode: "steer_or_start",
            })
            .pipe(Effect.flip);
          assert.equal(queuedErr.code, "send_conflict");
          assert.equal(queuedErr.conflict?.reason, "queued_runs_present");

          // Verify zero extra runs or restarts from any rejected steer_or_start call.
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(after.runs.length, 2); // R1 + the 1 explicit queue call
          assert.equal(
            after.attempts.filter((attempt) => attempt.runId === started.runId).length,
            1,
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "requires explicit allowStartOnFinishedChild permission on finished local and remote delegated children, and surfaces executedOptions on task_status",
    () =>
      Effect.gen(function* () {
        const { cwd, turns, layer } = yield* makeHarness();
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

          const parentThreadId = ThreadId.make("thread:steer-or-start-parent");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-parent"),
            threadId: parentThreadId,
            projectId,
            title: "Parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRunning = yield* watchTurnRunning(orchestrator, parentThreadId);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate work",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* parentRunning;
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;

          const parentScope: McpInvocationScope = {
            environmentId: defaultEnvDescriptor.environmentId,
            requestNamespace: `provider-session:${parentThreadId}`,
            thread: {
              threadId: parentThreadId,
              providerSessionId: `provider-session:${parentThreadId}`,
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          // Delegate a local child task.
          const childRunning = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.threadId !== parentThreadId &&
                event.type === "provider-turn.updated" &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const childRunRunning = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.threadId !== parentThreadId &&
                event.type === "run.updated" &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate-child"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Finish initial task",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          yield* Fiber.join(childRunRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const childTurn = turns.find((entry) => entry.turn.threadId === childThreadId)!;

          // While child is running & steerable, steer_or_start steers it WITHOUT allowStartOnFinishedChild.
          const steeredChild = yield* service.sendToThread(parentScope, {
            threadId: childThreadId,
            message: "Steer active child",
            mode: "steer_or_start",
            clientRequestId: "steer-active-child",
          });
          yield* worker.drain();
          assert.equal(steeredChild.delivery, "steered");

          // Complete child with executedOptions so the original task finishes.
          yield* completeTurn(orchestrator, worker, childThreadId, childTurn, {
            executedModel: "gpt-6.3-astra",
            executedOptions: [{ id: "reasoningEffort", value: "high" }],
          });
          const status = yield* service.taskStatus(parentScope, task.id);
          assert.equal(status.executedModel, "gpt-6.3-astra");
          assert.deepEqual(status.executedOptions, [{ id: "reasoningEffort", value: "high" }]);

          // Finished local child WITHOUT allowStartOnFinishedChild -> conflict, zero side effects!
          const deniedFinished = yield* service
            .sendToThread(parentScope, {
              threadId: childThreadId,
              message: "Accidental follow-up on finished child",
              mode: "steer_or_start",
              clientRequestId: "denied-finished-child",
            })
            .pipe(Effect.flip);
          assert.equal(deniedFinished.code, "send_conflict");
          assert.equal(deniedFinished.conflict?.reason, "finished_child_requires_permission");
          assert.equal((yield* orchestrator.getThreadProjection(childThreadId)).runs.length, 1);

          // Finished local child WITH allowStartOnFinishedChild: true -> starts once and returns new taskId.
          const allowedFinished = yield* service.sendToThread(parentScope, {
            threadId: childThreadId,
            message: "Explicit follow-up on finished child",
            mode: "steer_or_start",
            allowStartOnFinishedChild: true,
            clientRequestId: "allowed-finished-child",
          });
          yield* worker.drain();
          assert.equal(allowedFinished.delivery, "started");
          assert.isDefined(allowedFinished.taskId);

          // Remote delegated child (delegatedFrom set) also requires allowStartOnFinishedChild once finished.
          const remoteChildId = ThreadId.make("thread:remote-delegated-child");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-remote-child"),
            threadId: remoteChildId,
            projectId,
            title: "Remote child",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            linkOrigin: {
              sessionId: "link-session-remote",
              label: "Remote parent environment",
            },
            delegatedFrom: {
              environmentId: EnvironmentId.make("environment:remote-parent"),
              threadId: ThreadId.make("thread:remote-parent"),
              title: "Remote parent",
            },
            createdBy: "agent",
            creationSource: "mcp",
          });
          const remoteRunning = yield* watchTurnRunning(orchestrator, remoteChildId);
          yield* service.sendToThread(clientScope(), {
            threadId: remoteChildId,
            message: "Initial remote task",
            mode: "steer_or_start",
          });
          yield* worker.drain();
          yield* remoteRunning;
          const remoteStartedTurn = turns.find((entry) => entry.turn.threadId === remoteChildId)!;
          yield* completeTurn(orchestrator, worker, remoteChildId, remoteStartedTurn);

          const deniedRemote = yield* service
            .sendToThread(clientScope(), {
              threadId: remoteChildId,
              message: "Follow-up without permission",
              mode: "steer_or_start",
            })
            .pipe(Effect.flip);
          assert.equal(deniedRemote.code, "send_conflict");
          assert.equal(deniedRemote.conflict?.reason, "finished_child_requires_permission");

          const allowedRemote = yield* service.sendToThread(clientScope(), {
            threadId: remoteChildId,
            message: "Follow-up with permission",
            mode: "steer_or_start",
            allowStartOnFinishedChild: true,
          });
          assert.equal(allowedRemote.delivery, "started");
        }).pipe(Effect.provide(layer));
      }),
  );
});
