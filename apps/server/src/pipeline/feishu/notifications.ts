import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PipelineFeishuNotify } from "@t3tools/contracts/pipelineFeishu";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Bridge from "./bridge.ts";

export const notifyProjectOwner = Effect.fn("FeishuNotifications.projectOwner")(function* (
  bridge: Bridge.FeishuBridge["Service"],
  projectId: ProjectId,
  input: PipelineFeishuNotify,
) {
  const config = yield* bridge.config();
  if (config.projectId !== projectId || (input.kind === "needs-you" && !config.notifyOnNeedsYou))
    return;
  if ((yield* bridge.status()).state !== "connected") return;
  yield* bridge.notifyOwner(input).pipe(
    Effect.catchTags({
      PipelineFeishuUnavailable: ({ code }) =>
        Effect.logDebug("Feishu notification unavailable", { code }),
    }),
  );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const bridge = yield* Bridge.FeishuBridge;
    const orchestration = yield* Orchestrator.OrchestratorV2;
    yield* orchestration.streamReactorEvents("withTurnItems").pipe(
      Stream.runForEach(
        Effect.fnUntraced(function* (event) {
          if (
            event.type !== "runtime-request.updated" ||
            event.payload.status !== "pending" ||
            event.payload.kind === "auth_refresh" ||
            event.payload.kind === "dynamic_tool_call"
          )
            return;
          const config = yield* bridge.config();
          if (!config.notifyOnNeedsYou || !config.projectId) return;
          const thread = yield* orchestration.getThreadShell(event.threadId);
          if (!thread) return;
          yield* notifyProjectOwner(bridge, thread.projectId, {
            kind: "needs-you",
            text: `需要你处理：${thread.title}。请打开 Pipeline 查看。\npipeline://thread/${event.threadId}`,
            dedupeKey: `needs-you:${event.payload.id}`.slice(0, 200),
          });
        }),
      ),
      Effect.catchCause(() => Effect.logWarning("Feishu request alerts stopped")),
      Effect.forkScoped,
    );
  }),
);
