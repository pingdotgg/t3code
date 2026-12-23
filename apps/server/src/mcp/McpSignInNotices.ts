import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";

import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

export class McpSignInNotices extends Context.Service<
  McpSignInNotices,
  {
    /**
     * Shows the thread a Sign in notice for a server T3 holds no usable grant for. The agent's
     * own client never sees the upstream, so only T3 can ask; once per run, and never for a
     * server whose notice the user turned off. `requested` marks the sign-in that finishes a
     * server an agent just added for the user, which always shows.
     */
    readonly announce: (
      threadId: ThreadId,
      server: string,
      requested?: boolean,
    ) => Effect.Effect<void>;
  }
>()("t3/mcp/McpSignInNotices") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const announce = Effect.fn("McpSignInNotices.announce")(
    function* (threadId: ThreadId, server: string, requested?: boolean) {
      if (!requested && (yield* ServerSettings.mcpSignInNoticeDismissed(settings, server))) return;
      const records = yield* projections.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["running", "waiting"],
      });
      const run = records.runs.findLast(
        (candidate) =>
          (candidate.status === "running" || candidate.status === "waiting") &&
          candidate.providerThreadId !== null,
      );
      if (run === undefined) return;
      const now = yield* DateTime.now;
      const kind = requested ? "requested-sign-in" : "sign-in";
      const commandId = CommandId.make(`command:mcp-gateway:${kind}:${run.id}:${server}`);
      yield* eventSink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId, commandId }),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: ids.derive.runSignalTurnItem({
                runId: run.id,
                signal: `mcp-gateway-${kind}:${server}`,
              }),
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              // EventSink allocates the real position.
              ordinal: 0,
              status: "completed",
              title: requested ? `Sign in to ${server}` : `MCP server ${server} needs a sign-in`,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              message: requested
                ? `Sign in to ${server} to finish setting it up.`
                : `Sign in to ${server} in T3 Code for the agent to use it.`,
              mcpSignIn: requested ? { server, requested: true } : { server },
            },
          },
        ],
      });
    },
    (effect, threadId: ThreadId, server: string, _requested?: boolean) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("mcp-gateway.sign-in-notice-failed", {
            threadId,
            server,
            cause: Predicate.hasProperty(cause, "_tag") ? cause._tag : "unknown",
          }),
        ),
      ),
  );
  return McpSignInNotices.of({ announce });
});

export const layer = Layer.effect(McpSignInNotices, make);
