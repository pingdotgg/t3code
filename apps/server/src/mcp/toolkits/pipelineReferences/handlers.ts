import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PipelineKnowledgeInvalid } from "@t3tools/contracts/pipelineKnowledge";
import * as Effect from "effect/Effect";
import type * as SqlError from "effect/sql/SqlError";

import * as Registry from "../../../pipeline/references/registry.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { PipelineReferencesToolkit } from "./tools.ts";

const readReferences = Effect.fn("PipelineReferences.read")(function* <A>(
  use: (
    references: Registry.ReferenceRegistry["Service"],
    scope: Registry.ReferenceScope,
  ) => Effect.Effect<A, SqlError.SqlError | PipelineKnowledgeInvalid>,
) {
  const caller = yield* readCaller();
  const registry = yield* Registry.ReferenceRegistry;
  const thread = caller.caller;
  const privateCatalog =
    caller.scope.client === undefined &&
    callerLinkOrigin(caller) === undefined &&
    caller.limits.runtimeMode === "full-access" &&
    caller.limits.interactionMode === "default";

  return yield* use(registry, {
    ...(thread === undefined ? {} : { threadId: thread.id, projectId: thread.projectId }),
    canReadBws: privateCatalog,
    canReadFiles: privateCatalog,
  }).pipe(
    Effect.catchTags({
      PipelineKnowledgeInvalid: () =>
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Provide a supported Pipeline reference URI.",
        }),
      SqlError: () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Pipeline references could not be read.",
        }),
    }),
  );
});

export const layer = McpToolAccess.toLayer(PipelineReferencesToolkit, {
  pipeline_ref_resolve: McpToolAccess.reads(({ uri, full }) =>
    readReferences((registry, scope) => registry.resolve(uri, full === true, scope)),
  ),
  pipeline_ref_search: McpToolAccess.reads((input) =>
    readReferences((registry, scope) => registry.search(input, scope)),
  ),
  pipeline_ref_backlinks: McpToolAccess.reads(({ uri }) =>
    readReferences((registry) => registry.backlinks(uri)),
  ),
});
