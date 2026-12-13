// A thread's usage across a link (Bots v2, V1). A bot's task on another machine keeps its turns there, so this server
// asks that machine with `t3_thread_usage`, priced there by its own rates. Only a machine that advertises
// `linkThreadUsage` is asked; any other answers as before: unpriced, which the bot's day cap counts as reached.
import { type EnvironmentId, OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { readThread } from "../mcp/threadAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as WorkflowThreads from "../workflows/WorkflowThreads.ts";
import * as BotMemory from "./botMemory.ts";
import * as BotSeen from "./botSeen.ts";
import * as PlacementMachines from "./placementMachines.ts";

export const THREAD_USAGE_TOOL = "t3_thread_usage";

const ThreadUsageTool = Tool.make(THREAD_USAGE_TOOL, {
  description:
    "The tokens a thread here has used and what they cost by this server's rates. For a linked environment's workflow.",
  parameters: Schema.Struct({ threadId: ThreadId }),
  success: WorkflowThreads.ThreadUsage,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    UsageService.UsageService,
  ],
})
  .annotate(Tool.Title, "Read a thread's usage")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  // A linked environment's workflow calls this; no agent is offered it.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const ThreadUsageToolkit = Toolkit.make(ThreadUsageTool);

export const layerHandlers = McpToolAccess.toLayer(ThreadUsageToolkit, {
  t3_thread_usage: McpToolAccess.reads(({ threadId }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (scope.client?.linked !== true)
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only a linked environment reads a thread's usage with this tool.",
        });
      const { projection } = yield* readThread(threadId, ["providerTurns"]);
      const usage = yield* UsageService.UsageService;
      return yield* WorkflowThreads.sumUsage(projection.providerTurns, (model, totals) =>
        usage.priceTokens({ model, totals }),
      );
    }),
  ),
});

// A read: the narrowest modes, which the peer holds the call to as well as the link's own access.
const READ_LIMITS = { runtimeMode: "approval-required", interactionMode: "default" } as const;

/** `peerUsage` for the threads service: the usage of a thread on a linked machine that reports it. */
export const makePeerUsage = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  return Effect.fn("peerThreadUsage.usage")(function* (environment: string, threadId: string) {
    const environmentId = environment as EnvironmentId;
    const peer = yield* links.resolve(environmentId).pipe(
      Effect.mapError(
        (error) =>
          new WorkflowThreads.WorkflowThreadError({
            reason: `The linked environment ${environment} can't be reached for its thread's usage: ${error.message}`,
          }),
      ),
    );
    if (peer.capabilities.linkThreadUsage !== true)
      return yield* new WorkflowThreads.WorkflowThreadError({
        reason: `The linked environment ${environment} keeps its thread's usage there and doesn't report it to this server.`,
      });
    return yield* peers
      .call({
        environmentId,
        tool: THREAD_USAGE_TOOL,
        arguments: { threadId },
        limits: READ_LIMITS,
        success: WorkflowThreads.ThreadUsage,
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new WorkflowThreads.WorkflowThreadError({
              reason: `The linked environment ${environment} refused its thread's usage: ${error.message}`,
            }),
        ),
      );
  });
});

/** The threads service a workflow's steps get, which also reads a linked machine's threads. */
export const layerWorkflowThreads = Layer.effect(
  WorkflowThreads.WorkflowThreads,
  Effect.gen(function* () {
    const local = yield* WorkflowThreads.make;
    return WorkflowThreads.WorkflowThreads.of({
      ...local,
      peerUsage: yield* makePeerUsage,
      // A bot's placement reads its machines (apps/server/src/fork/placementMachines.ts).
      machines: yield* PlacementMachines.make,
      // A bot's run records into and recalls from the owner's memory (apps/server/src/fork/botMemory.ts), recording
      // what its task saw through MCP servers too (apps/server/src/fork/botSeen.ts).
      memory: yield* Effect.map(
        Effect.all([BotMemory.forWorkflows, BotSeen.makeReader]),
        ([memory, read]) => ({ ...memory, record: BotSeen.withSeen(memory.record, read) }),
      ),
    });
  }),
);
