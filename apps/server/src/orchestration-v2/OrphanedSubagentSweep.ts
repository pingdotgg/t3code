import { CommandId } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/**
 * Deletes live subagents and side chats whose parent is already deleted. Older versions cascaded a
 * deletion only to side chats and left subagent threads that no UI can reach. Each deletion
 * cascades to the orphan's own descendants, so only the topmost orphans are listed.
 */
export const sweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const random = yield* SecureRandom.SecureRandom;
  const orphanIds = yield* projections.listOrphanedNestedThreadIds();
  yield* Effect.forEach(
    orphanIds,
    (threadId) =>
      random.uuidV4().pipe(
        Effect.flatMap((uuid) =>
          orchestrator.dispatch({
            type: "thread.delete",
            commandId: CommandId.make(`server:orphaned-subagent-delete:${threadId}:${uuid}`),
            threadId,
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to delete an orphaned subagent thread.", { threadId, cause }),
        ),
      ),
    { discard: true },
  );
}).pipe(
  Effect.withSpan("OrphanedSubagentSweep.sweep"),
  Effect.catchCause((cause) =>
    Effect.logWarning("Failed to sweep orphaned subagent threads.", cause),
  ),
);
