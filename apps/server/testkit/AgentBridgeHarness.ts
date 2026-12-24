import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AgentBridgeHub from "@t3tools/provider-agent-bridge/server/AgentBridgeHub";
import { makeAgentBridgeAdapterV2 } from "@t3tools/provider-agent-bridge/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

export const instanceId = ProviderInstanceId.make("museBot");
export const threadId = ThreadId.make("thread:agent-bridge");

export const firstMessageId = (id: ThreadId) => MessageId.make(`message:first:${id}`);

export const harness = Effect.fn("agentBridgeHarness")(function* (name: string) {
  const cwd = yield* checkpointWorkspace(name);
  const hub = yield* AgentBridgeHub.AgentBridgeHub;
  const registry = ProviderAdapterRegistry.layerFromAdaptersEffect(
    makeAgentBridgeAdapterV2({ instanceId }).pipe(Effect.map((adapter) => [adapter])),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
        Layer.succeed(AgentBridgeHub.AgentBridgeHub, hub),
      ),
    ),
  );
  return {
    hub,
    layer: ProviderReplayHarness.layerWithRegistry({ name }, registry, {
      runEffectWorker: false,
    }),
    start: (id = threadId, text = "Draft the launch post") =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${id}`),
          threadId: id,
          projectId: ProjectId.make("project:agent-bridge"),
          title: "Bridge task",
          modelSelection: { instanceId, model: "default" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const running = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`first:${id}`),
          threadId: id,
          messageId: firstMessageId(id),
          text,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(running);
        return (yield* orchestrator.getThreadProjection(id)).runs[0]!.id;
      }),
  };
});

export const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(predicate),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    ),
  );
