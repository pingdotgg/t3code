import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type ModelSelection,
  type OrchestrationV2ProviderThread,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as AcpErrors from "effect-acp/errors";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import { makeTurnInput } from "./AcpAdapterV2.testkit.ts";
import { makeAntigravityAdapterV2 } from "./AntigravityAdapterV2.ts";

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

const promptBlocksText = (
  prompt: Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"]>[0]["prompt"],
) => prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

const runTurnInFreshSession = Effect.fn("runTurnInFreshSession")(function* (input: {
  readonly adapter: Effect.Success<ReturnType<typeof makeAntigravityAdapterV2>>;
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly providerThread?: OrchestrationV2ProviderThread;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly modelSelection: ModelSelection;
  readonly ordinal: number;
  readonly messageText: string;
  readonly appContext?: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"];
  readonly expectedStatus?: "completed" | "failed";
}) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const session = yield* input.adapter.openSession({
        threadId: input.threadId,
        providerSessionId: ProviderSessionId.make(`provider-session-resume-${input.ordinal}`),
        modelSelection: input.modelSelection,
        runtimePolicy: input.runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread =
        input.providerThread === undefined
          ? yield* session.ensureThread({
              threadId: input.threadId,
              modelSelection: input.modelSelection,
              runtimePolicy: input.runtimePolicy,
            })
          : yield* session.resumeThread({
              providerThread: input.providerThread,
              modelSelection: input.modelSelection,
              runtimePolicy: input.runtimePolicy,
            });
      yield* session.startTurn({
        ...makeTurnInput({
          threadId: input.threadId,
          providerThread,
          instanceId: input.instanceId,
          runtimePolicy: input.runtimePolicy,
          modelSelection: input.modelSelection,
          now: yield* DateTime.now,
          ordinal: input.ordinal,
          messageText: input.messageText,
        }),
        ...(input.appContext === undefined ? {} : { appContext: input.appContext }),
      });
      const turnEvents = Array.from(
        yield* Stream.fromQueue(events).pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const terminal = turnEvents.find((event) => event.type === "turn.terminal");
      assert.equal(terminal?.status, input.expectedStatus ?? "completed");
      const latestThread = turnEvents
        .filter((event) => event.type === "provider_thread.updated")
        .at(-1)?.providerThread;
      assert.isDefined(latestThread);
      return latestThread;
    }),
  );
});

describe("AntigravityAdapterV2 persisted prompt delivery across session resume", () => {
  it.effect(
    "skips unchanged instructions, runtime info, and appContext after reopening a session and resends only changes or after compaction",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const sentPrompts: Array<string> = [];
        let failNextPrompt = false;
        let onSessionUpdate:
          | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0]
          | undefined;
        const instanceId = ProviderInstanceId.make("antigravity-prompt-delivery-test");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_AVAILABLE_COMMANDS: "compact",
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): AcpSessionRuntime.AcpSessionRuntime["Service"] => ({
                ...runtime,
                prompt: (request) =>
                  Effect.suspend(() => {
                    sentPrompts.push(promptBlocksText(request.prompt));
                    if (!failNextPrompt) return runtime.prompt(request);
                    failNextPrompt = false;
                    return Effect.fail(AcpErrors.AcpRequestError.internalError("turn failed"));
                  }),
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    onSessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });

        const threadId = ThreadId.make("thread-antigravity-prompt-delivery");
        const defaultModel = { instanceId, model: "gemini-test-low" } as const;
        const alternateModel = { instanceId, model: "gemini-test-high" } as const;
        const defaultPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const planPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "plan",
          cwd: process.cwd(),
        });
        const appContextV1 = [{ key: "notes", text: "context v1" }] as const;
        const appContextV2 = [{ key: "notes", text: "context v2" }] as const;

        const afterTurn1 = yield* runTurnInFreshSession({
          adapter,
          threadId,
          instanceId,
          runtimePolicy: defaultPolicy,
          modelSelection: defaultModel,
          ordinal: 1,
          messageText: "first turn",
          appContext: appContextV1,
        });
        const turn1Prompt = sentPrompts.at(0) ?? "";
        assert.include(turn1Prompt, "<t3_code_instructions>");
        assert.include(turn1Prompt, "<runtime_info>");
        assert.include(turn1Prompt, "<external_notes>context v1</external_notes>");
        assert.isDefined(afterTurn1.nativeMetadata?.acpDeliveredPromptContext);

        const afterTurn2 = yield* runTurnInFreshSession({
          adapter,
          threadId,
          instanceId,
          providerThread: afterTurn1,
          runtimePolicy: defaultPolicy,
          modelSelection: defaultModel,
          ordinal: 2,
          messageText: "unchanged resumed turn",
          appContext: appContextV1,
        });
        const turn2Prompt = sentPrompts.at(1) ?? "";
        assert.notInclude(turn2Prompt, "<t3_code_instructions>");
        assert.notInclude(turn2Prompt, "<runtime_info>");
        assert.notInclude(turn2Prompt, "<external_notes>");
        assert.include(turn2Prompt, "unchanged resumed turn");

        const afterPlanTurn = yield* runTurnInFreshSession({
          adapter,
          threadId,
          instanceId,
          providerThread: afterTurn2,
          runtimePolicy: planPolicy,
          modelSelection: defaultModel,
          ordinal: 3,
          messageText: "switch to plan",
          appContext: appContextV1,
        });
        const planPrompt = sentPrompts.at(2) ?? "";
        assert.include(planPrompt, "AgentVela interaction mode: Plan");
        assert.notInclude(planPrompt, "<runtime_info>");
        assert.notInclude(planPrompt, "<external_notes>");

        const afterModelChange = yield* runTurnInFreshSession({
          adapter,
          threadId,
          instanceId,
          providerThread: afterPlanTurn,
          runtimePolicy: planPolicy,
          modelSelection: alternateModel,
          ordinal: 4,
          messageText: "switch model and context",
          appContext: appContextV2,
        });
        const modelChangePrompt = sentPrompts.at(3) ?? "";
        assert.notInclude(modelChangePrompt, "<t3_code_instructions>");
        assert.include(modelChangePrompt, "<runtime_info>");
        assert.include(modelChangePrompt, "gemini-test-high");
        assert.include(modelChangePrompt, "<external_notes>context v2</external_notes>");

        // A compaction before the reopened session's first prompt must survive the next reopen too.
        const compactedIdle = yield* Effect.scoped(
          Effect.gen(function* () {
            const session = yield* adapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("provider-session-resume-idle"),
              modelSelection: alternateModel,
              runtimePolicy: planPolicy,
            });
            const { nativeThreadRef } = yield* session.resumeThread({
              providerThread: afterModelChange,
              modelSelection: alternateModel,
              runtimePolicy: planPolicy,
            });
            yield* onSessionUpdate!({
              sessionId: nativeThreadRef!.nativeId!,
              update: {
                sessionUpdate: "compaction_update",
                compactionId: "compact-idle",
                status: "completed",
              },
            });
            return yield* session.events.pipe(
              Stream.filter((event) => event.type === "provider_thread.updated"),
              Stream.runHead,
              Effect.flatMap(Effect.fromOption),
            );
          }),
        );
        assert.isTrue(compactedIdle.sessionScoped);
        assert.equal(compactedIdle.providerThread.id, afterModelChange.id);
        assert.isUndefined(compactedIdle.providerThread.nativeMetadata?.acpDeliveredPromptContext);

        const afterCompact = yield* runTurnInFreshSession({
          adapter,
          threadId,
          instanceId,
          providerThread: afterModelChange,
          runtimePolicy: planPolicy,
          modelSelection: alternateModel,
          ordinal: 5,
          messageText: "/compact",
          appContext: appContextV2,
        });
        assert.isUndefined(afterCompact.nativeMetadata?.acpDeliveredPromptContext);

        const afterPostCompact = yield* runTurnInFreshSession({
          adapter,
          threadId,
          instanceId,
          providerThread: afterCompact,
          runtimePolicy: planPolicy,
          modelSelection: alternateModel,
          ordinal: 6,
          messageText: "after compact",
          appContext: appContextV2,
        });
        const postCompactPrompt = sentPrompts.at(5) ?? "";
        assert.include(postCompactPrompt, "<t3_code_instructions>");
        assert.include(postCompactPrompt, "<runtime_info>");
        assert.include(postCompactPrompt, "<external_notes>context v2</external_notes>");

        // The agent may have read the failed turn's notes, so the ones they replaced are sent again.
        failNextPrompt = true;
        const afterFailedTurn = yield* runTurnInFreshSession({
          adapter,
          threadId,
          instanceId,
          providerThread: afterPostCompact,
          runtimePolicy: defaultPolicy,
          modelSelection: defaultModel,
          ordinal: 7,
          messageText: "fails in default mode",
          appContext: appContextV1,
          expectedStatus: "failed",
        });
        yield* runTurnInFreshSession({
          adapter,
          threadId,
          instanceId,
          providerThread: afterFailedTurn,
          runtimePolicy: planPolicy,
          modelSelection: alternateModel,
          ordinal: 8,
          messageText: "back to plan",
          appContext: appContextV2,
        });
        const afterFailurePrompt = sentPrompts.at(7) ?? "";
        assert.include(afterFailurePrompt, "AgentVela interaction mode: Plan");
        assert.include(afterFailurePrompt, "gemini-test-high");
        assert.include(afterFailurePrompt, "<external_notes>context v2</external_notes>");
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});
