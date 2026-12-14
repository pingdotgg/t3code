import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderReplayTranscript,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import {
  AcpRegistryOrchestratorReplayHarness,
  layerAcpRegistryProviderAdapterRegistryReplay,
} from "../src/orchestration-v2/Adapters/AcpRegistryAdapterV2.testkit.ts";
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
import { layerProviderReplay, layerWithRegistry } from "../testkit/ProviderReplayHarness.ts";
import { materializeReplayTranscriptRuntimeInstructions } from "../testkit/ReplayRuntimeInstructions.ts";

describe("ACP registry replay fixtures", () => {
  it.effect.each([{ name: "open", firstTurn: false, code: -32602 }])(
    "preserves the ACP model-write $name failure through orchestration",
    (testCase) =>
      Effect.gen(function* () {
        const name = `acp_model_write_${testCase.name}`;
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
            ...(testCase.firstTurn
              ? recorded.entries
                  .slice(sessionIndex + 1)
                  .filter((entry) => entry.type !== "runtime_exit")
              : []),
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
                  code: testCase.code,
                  message:
                    testCase.code === -32602 ? "Invalid provider" : "Authentication required",
                },
              },
            },
          ],
        } satisfies ProviderReplayTranscript;
        const materialized = yield* materializeFixtureInput({
          scenario: name,
          fixtureInput: {
            steps: Array.from({ length: testCase.firstTurn ? 2 : 1 }, () => ({
              type: "message" as const,
              text: SIMPLE_PROMPT,
            })),
          },
          driver: ProviderDriverKind.make("acpRegistry"),
          modelSelection: {
            ...modelSelection,
            model: testCase.firstTurn ? "replay-model-a" : rejectedModel,
          },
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
          if (testCase.firstTurn) yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
          for (const [index, command] of materialized.commands.entries()) {
            const isFirstTurn =
              testCase.firstTurn && command.type === "message.dispatch" && index === 1;
            yield* orchestrator.dispatch(
              command.type === "message.dispatch" && !isFirstTurn
                ? { ...command, modelSelection }
                : command,
            );
            if (isFirstTurn) {
              // Wait for the committed terminal event before switching models.
              yield* orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" && event.payload.status === "completed",
                ),
                Stream.runHead,
              );
            }
          }
          if (testCase.firstTurn) {
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) => event.type === "run.updated" && event.payload.status === "failed",
              ),
              Stream.runHead,
            );
          } else {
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
          }
          const projection = yield* orchestrator.getThreadProjection(
            materialized.projectionThreadIds[0]!,
          );
          assert.deepEqual(
            projection.runs.map((run) => run.status),
            testCase.firstTurn ? ["completed", "failed"] : ["failed"],
          );
          const errors = projection.turnItems.filter((item) => item.type === "error");
          assert.lengthOf(errors, 1);
          assert.equal(errors[0]?.failure.class, "provider_error");
          assert.equal(
            errors[0]?.failure.message,
            testCase.code === -32602
              ? 'The agent did not accept the model "replay-model-b". Choose another model for this provider, then retry.'
              : "The provider needs you to sign in. Sign in from its provider settings or with its own CLI or app, then retry the turn.",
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

  itRunsReplayFixtures("acpRegistry", (input) =>
    runReplayFixture({ ...input, harness: AcpRegistryOrchestratorReplayHarness }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
    ),
  );
});
