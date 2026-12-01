import { OrchestratorMcpFailure, type PluginCollectionError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as PluginCatalog from "../../../plugins/PluginCatalog.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertLiveCaller, readCaller } from "../../threadAccess.ts";
import { PluginCollectionsToolkit } from "./tools.ts";

const toolError = (cause: PluginCollectionError) =>
  new OrchestratorMcpFailure({
    code: cause.reason === "storage" ? "orchestration_error" : "invalid_request",
    message: cause.message,
  });

const caller = Effect.gen(function* () {
  const { scope: invocation } = yield* readCaller().pipe(Effect.tap(assertLiveCaller));
  return yield* McpInvocationContext.requireThreadScope(invocation, "Thread plugin collections");
});

const handlers = {
  t3_thread_collection_read: McpToolAccess.readsAsCaller((target) =>
    Effect.gen(function* () {
      const { thread } = yield* caller;
      const plugins = yield* PluginCatalog.PluginCatalog;
      return yield* plugins
        .collectionRead(
          { ...target, scope: { kind: "thread", threadId: thread.threadId } },
          "",
          true,
        )
        .pipe(Effect.mapError(toolError));
    }),
  ),
  t3_thread_collection_save: McpToolAccess.actsAsCaller(({ entry, ...target }) =>
    Effect.gen(function* () {
      const { thread } = yield* caller;
      const plugins = yield* PluginCatalog.PluginCatalog;
      return yield* plugins
        .collectionMutate(
          {
            ...target,
            scope: { kind: "thread", threadId: thread.threadId },
            command: { ...entry, kind: "save" },
          },
          "",
          true,
        )
        .pipe(Effect.as({}), Effect.mapError(toolError));
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof PluginCollectionsToolkit.tools>;

export const layer = McpToolAccess.toLayer(PluginCollectionsToolkit, handlers);
