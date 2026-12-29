import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import {
  AcpRegistryOrchestratorReplayHarness,
  layerAcpRegistryProviderAdapterRegistryReplay,
} from "../src/orchestration-v2/Adapters/AcpRegistryAdapter.testkit.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import { provideDeterministicTestRuntime } from "../testkit/DeterministicRuntime.ts";
import { materializeFixtureInput, SIMPLE_PROMPT } from "../testkit/fixtures/shared.ts";
import {
  itRunsReplayFixtures,
  readReplayFixtureTranscript,
  runReplayFixture,
} from "../testkit/ProviderReplayFixtures.ts";
import { makeProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import {
  enabledInstanceSettings,
  layerProviderReplay,
  layerWithRegistry,
} from "../testkit/ProviderReplayHarness.ts";
import { materializeReplayTranscriptRuntimeInstructions } from "../testkit/ReplayRuntimeInstructions.ts";

describe("ACP registry replay fixtures", () => {
  it.effect("preserves the ACP model-write open failure through orchestration", () =>
    Effect.gen(function* () {
      const name = "acp_model_write_open";
      const sessionId = "grok-replay-session-1";
      const rejectedModel = "replay-model-b";
      const modelSelection = {
        instanceId: ProviderInstanceId.make("acpRegistry"),
        model: rejectedModel,
      };
      const recorded = yield* readReplayFixtureTranscript(
        new URL("../testkit/fixtures/simple/registry_transcript.ndjson", import.meta.url),
      );
      const sessionIndex = recorded.entries.findIndex(
        (entry) => "label" in entry && entry.label === "session.created",
      );
      assert.isAtLeast(sessionIndex, 0);
      const transcript = {
        ...recorded,
        scenario: name,
        entries: [
          ...recorded.entries.slice(0, sessionIndex),
          {
            type: "emit_inbound",
            label: "session.created",
            frame: {
              kind: "response",
              method: "session/new",
              result: {
                sessionId,
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "replay-model-a",
                    options: [
                      { value: "replay-model-a", name: "Model A" },
                      { value: rejectedModel, name: "Model B" },
                    ],
                  },
                ],
              },
            },
          },
          {
            type: "expect_outbound",
            label: "session.set_model",
            frame: {
              kind: "request",
              method: "session/set_config_option",
              params: { sessionId, configId: "model", value: rejectedModel },
            },
          },
          {
            type: "emit_inbound",
            label: "session.set_model.rejected",
            frame: {
              kind: "response",
              method: "session/set_config_option",
              error: {
                code: -32602,
                message: "Invalid provider",
              },
            },
          },
        ],
      } satisfies ProviderReplayTranscript;
      const materialized = yield* materializeFixtureInput({
        scenario: name,
        fixtureInput: {
          steps: [{ type: "message" as const, text: SIMPLE_PROMPT }],
        },
        driver: ProviderDriverKind.make("acpRegistry"),
        modelSelection,
      });
      const scenario = {
        ...materialized,
        name,
        transcript: yield* AcpRegistryOrchestratorReplayHarness.decodeTranscript(
          materializeReplayTranscriptRuntimeInstructions(transcript, {
            driver: ProviderDriverKind.make("acpRegistry"),
            model: "replay-model-a",
          }),
        ),
        runtimePolicyOverride: { cwd: yield* checkpointWorkspace(name) },
      };
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        for (const command of materialized.commands) {
          yield* orchestrator.dispatch(
            command.type === "message.dispatch" ? { ...command, modelSelection } : command,
          );
        }
        // Failed opens retry on the outbox schedule. Advance to each recorded
        // deadline, draining effects instead of polling the projection.
        for (let attempt = 0; attempt < 10; attempt++) {
          yield* worker.drain();
          const next = yield* worker.nextClaimableAt();
          if (Option.isNone(next)) break;
          const now = yield* DateTime.now;
          yield* TestClock.adjust(
            Math.max(0, DateTime.toEpochMillis(next.value) - DateTime.toEpochMillis(now)),
          );
        }
        const projection = yield* orchestrator.getThreadProjection(
          materialized.projectionThreadIds[0]!,
        );
        assert.deepEqual(
          projection.runs.map((run) => run.status),
          ["failed"],
        );
        const errors = projection.turnItems.filter((item) => item.type === "error");
        assert.lengthOf(errors, 1);
        assert.equal(errors[0]?.failure.class, "provider_error");
        assert.equal(
          errors[0]?.failure.message,
          'The agent did not accept the model "replay-model-b". Choose another model for this provider, then retry.',
        );
      }).pipe(
        Effect.provide(
          layerProviderReplay(scenario, AcpRegistryOrchestratorReplayHarness, {
            runEffectWorker: false,
          }),
        ),
      );
    }).pipe(
      Effect.scoped,
      provideDeterministicTestRuntime,
      Effect.provide(
        IdAllocator.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom)),
        ),
      ),
    ),
  );

  it.effect("stores an empty roster when the agent drops a listed terminal as its turn ends", () =>
    Effect.gen(function* () {
      const name = "acp_background_terminal_fast_exit";
      const sessionId = "background-replay-session-1";
      const update = (sessionUpdate: Record<string, unknown>) => ({
        type: "emit_inbound" as const,
        frame: {
          kind: "notification" as const,
          method: "session/update",
          params: { sessionId, update: sessionUpdate },
        },
      });
      const idle = (background: ReadonlyArray<Record<string, unknown>>) =>
        update({
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "end_turn",
          background,
        });
      const transcript = {
        provider: ProviderDriverKind.make("acpRegistry"),
        protocol: "acp.ndjson-jsonrpc",
        version: "1",
        scenario: name,
        entries: [
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "initialize", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "initialize",
              result: {
                protocolVersion: 2,
                info: { name: "background-replay", version: "1" },
                capabilities: { session: {} },
                authMethods: [],
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/new", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: { kind: "response", method: "session/new", result: { sessionId } },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/prompt", params: "<any>" },
          },
          update({
            sessionUpdate: "user_message",
            messageId: "user-1",
            content: [{ type: "text", text: SIMPLE_PROMPT }],
          }),
          {
            type: "emit_inbound",
            frame: { kind: "response", method: "session/prompt", result: { messageId: "user-1" } },
          },
          update({ sessionUpdate: "state_update", state: "running", background: [] }),
          update({ sessionUpdate: "terminal_update", terminalId: "term-1", command: "sleep 60" }),
          idle([{ type: "terminal", terminalId: "term-1" }]),
          { ...idle([]), label: "cleared" },
        ],
      } satisfies ProviderReplayTranscript;
      const gate = makeProviderReplayGate(["cleared"]);
      const materialized = yield* materializeFixtureInput({
        scenario: name,
        fixtureInput: { steps: [{ type: "message" as const, text: SIMPLE_PROMPT }] },
        driver: ProviderDriverKind.make("acpRegistry"),
        modelSelection: { instanceId: ProviderInstanceId.make("acpRegistry"), model: "default" },
      });
      const scenario = {
        ...materialized,
        name,
        transcript: yield* AcpRegistryOrchestratorReplayHarness.decodeTranscript(transcript),
        runtimePolicyOverride: { cwd: yield* checkpointWorkspace(name) },
      };
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = materialized.projectionThreadIds[0]!;
        for (const command of materialized.commands) yield* orchestrator.dispatch(command);
        // The agent sends its empty list as soon as the closing roster is stored, so it races
        // the run's settlement, which writes that closing roster again.
        let listed = false;
        let settled = false;
        yield* orchestrator.streamStoredEventsFrom({ threadId }).pipe(
          Stream.takeUntil(({ event }) => {
            if (event.type === "run.updated" && event.payload.status === "completed")
              settled = true;
            if (event.type !== "provider-thread.updated") return false;
            const roster = event.payload.pendingBackgroundTasks ?? [];
            if (roster.some((task) => task.taskId === "term-1")) {
              listed = true;
              gate.release("cleared");
            }
            return listed && settled && roster.length === 0;
          }),
          Stream.runDrain,
        );
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          projection.runs.map((run) => run.status),
          ["completed"],
        );
        assert.deepEqual(
          projection.providerThreads.map((thread) => [
            thread.status,
            thread.pendingBackgroundTasks ?? [],
          ]),
          [["idle", []]],
        );
      }).pipe(
        Effect.provide(
          layerWithRegistry(
            scenario,
            layerAcpRegistryProviderAdapterRegistryReplay(scenario.transcript, {
              replayGate: gate,
              continuationRequests: { offer: () => Effect.void },
            }),
          ),
        ),
      );
    }).pipe(
      Effect.scoped,
      provideDeterministicTestRuntime,
      Effect.provide(
        IdAllocator.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom)),
        ),
      ),
    ),
  );

  // regression: #68776 a v2 child announced after the turn ends gets its card live
  it.effect("shows a v2 child the agent announces after its turn ends", () =>
    Effect.gen(function* () {
      const name = "acp_v2_child_announced_while_idle";
      const sessionId = "late-child-replay-session-1";
      const update = (session: string, sessionUpdate: Record<string, unknown>) => ({
        type: "emit_inbound" as const,
        frame: {
          kind: "notification" as const,
          method: "session/update",
          params: { sessionId: session, update: sessionUpdate },
        },
      });
      const announce = (child: string, title: string) => [
        update(sessionId, {
          sessionUpdate: "subagent_update",
          sessionId: child,
          title,
          state: { state: "running" },
        }),
        update(child, {
          sessionUpdate: "session_message",
          messageId: `${child}-work`,
          senderSessionId: sessionId,
          recipientSessionId: child,
          content: [{ type: "text", text: title }],
        }),
      ];
      const read = (status: string) =>
        update("late", {
          sessionUpdate: "tool_call_update",
          toolCallId: "read-late",
          title: "Read package.json",
          kind: "read",
          status,
        });
      const transcript = {
        provider: ProviderDriverKind.make("acpRegistry"),
        protocol: "acp.ndjson-jsonrpc",
        version: "1",
        scenario: name,
        entries: [
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "initialize", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "initialize",
              result: {
                protocolVersion: 2,
                info: { name: "late-child-replay", version: "1" },
                capabilities: { session: {} },
                authMethods: [],
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/new", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: { kind: "response", method: "session/new", result: { sessionId } },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/prompt", params: "<any>" },
          },
          update(sessionId, {
            sessionUpdate: "user_message",
            messageId: "user-1",
            content: [{ type: "text", text: SIMPLE_PROMPT }],
          }),
          {
            type: "emit_inbound",
            frame: { kind: "response", method: "session/prompt", result: { messageId: "user-1" } },
          },
          update(sessionId, { sessionUpdate: "state_update", state: "running" }),
          ...announce("build", "Build"),
          update(sessionId, {
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: "end_turn",
            background: [{ type: "session", sessionId: "build" }],
          }),
          { ...announce("late", "Late")[0]!, label: "late" },
          announce("late", "Late")[1]!,
          read("in_progress"),
          { ...read("completed"), label: "finish" },
        ],
      } satisfies ProviderReplayTranscript;
      const gate = makeProviderReplayGate(["late", "finish"]);
      const materialized = yield* materializeFixtureInput({
        scenario: name,
        fixtureInput: { steps: [{ type: "message" as const, text: SIMPLE_PROMPT }] },
        driver: ProviderDriverKind.make("acpRegistry"),
        modelSelection: { instanceId: ProviderInstanceId.make("acpRegistry"), model: "default" },
      });
      const scenario = {
        ...materialized,
        name,
        transcript: yield* AcpRegistryOrchestratorReplayHarness.decodeTranscript(transcript),
        runtimePolicyOverride: { cwd: yield* checkpointWorkspace(name) },
      };
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = materialized.projectionThreadIds[0]!;
        for (const command of materialized.commands) yield* orchestrator.dispatch(command);
        // The user's run completes, then the late child's continuation run completes with no prompt.
        const runs = new Map<string, string>();
        yield* orchestrator.streamStoredEventsFrom({ threadId }).pipe(
          Stream.takeUntil(({ event }) => {
            if (event.type === "run.updated") runs.set(event.payload.id, event.payload.status);
            const statuses = [...runs.values()];
            if (statuses.length === 1 && statuses[0] === "completed") gate.release("late");
            return statuses.length === 2 && statuses.every((status) => status === "completed");
          }),
          Stream.runDrain,
        );
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(
          projection.messages.filter((message) => message.createdBy === "user"),
          1,
        );
        const cards = projection.turnItems.flatMap((item) =>
          item.type === "subagent" ? [item] : [],
        );
        assert.deepEqual(
          cards.map((card) => card.title),
          ["Build", "Late"],
        );
        const childThreadId = cards[1]?.childThreadId;
        assert.exists(childThreadId);
        const childTool = (status: string) =>
          orchestrator.streamStoredEventsFrom({ threadId: childThreadId }).pipe(
            Stream.takeUntil(
              ({ event }) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "dynamic_tool" &&
                event.payload.status === status,
            ),
            Stream.runDrain,
          );
        yield* childTool("running");
        gate.release("finish");
        yield* childTool("completed");
      }).pipe(
        Effect.provide(
          layerWithRegistry(
            scenario,
            Layer.unwrap(
              Effect.map(
                ProviderContinuationRequests.ProviderContinuationRequests,
                (continuationRequests) =>
                  layerAcpRegistryProviderAdapterRegistryReplay(scenario.transcript, {
                    replayGate: gate,
                    continuationRequests,
                  }),
              ),
            ),
            {
              settings: enabledInstanceSettings({
                driver: ProviderDriverKind.make("acpRegistry"),
                modelSelection: { instanceId: ProviderInstanceId.make("acpRegistry") },
              }),
            },
          ),
        ),
      );
    }).pipe(
      Effect.scoped,
      provideDeterministicTestRuntime,
      Effect.provide(
        IdAllocator.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom)),
        ),
      ),
    ),
  );

  itRunsReplayFixtures("acpRegistry", (input) =>
    runReplayFixture({ ...input, harness: AcpRegistryOrchestratorReplayHarness }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
    ),
  );
});
