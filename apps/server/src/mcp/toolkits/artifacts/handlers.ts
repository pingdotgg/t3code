import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";

import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadArtifactService from "../../../orchestration-v2/ThreadArtifactService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  ArtifactRemoveFailedError,
  ArtifactsToolkit,
  ArtifactThreadNotFoundError,
  ArtifactThreadRequiredError,
} from "./tools.ts";

const removeFailure = <E>(cause: Cause.Cause<E>) =>
  Cause.hasInterruptsOnly(cause)
    ? Effect.failCause(cause as Cause.Cause<never>)
    : Effect.fail(new ArtifactRemoveFailedError({ cause }));

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const artifacts = yield* ThreadArtifactService.ThreadArtifactService;

  return {
    remove_thread_artifact: McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.requireMcpCapability("orchestration");
          const threadId = input.threadId ?? scope.thread?.threadId;
          if (threadId === undefined) return yield* new ArtifactThreadRequiredError();
          const thread = yield* engine
            .getThreadShell(threadId)
            .pipe(Effect.catchCause(removeFailure));
          if (thread === null || thread.deletedAt !== null) {
            return yield* new ArtifactThreadNotFoundError({ threadId });
          }
          return yield* artifacts
            .remove({ threadId, artifactId: input.artifactId })
            .pipe(Effect.catchCause(removeFailure));
        }),
    ),
  } satisfies McpToolAccess.Handlers<typeof ArtifactsToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(ArtifactsToolkit, make);
