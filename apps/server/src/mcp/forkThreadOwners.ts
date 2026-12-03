import { CommandId, OrchestratorMcpFailure, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { loadCaller, unavailable } from "./threadAccess.ts";

/** fork: bots. A thread a bot thread launches is that bot's to follow. */
export const forkOwnLaunchedThreads = Effect.fn("mcp.forkOwnLaunchedThreads")(function* (
  threadIds: ReadonlyArray<ThreadId>,
) {
  const { threads, caller } = yield* loadCaller();
  if (!caller?.botId) return;
  for (const threadId of threadIds) {
    yield* threads
      .dispatch({
        type: "thread.owner.set",
        // Deterministic, so a replayed launch sets the owner once.
        commandId: CommandId.make(`mcp:fork-owner:${threadId}`),
        threadId,
        ownerBotThreadId: caller.id,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("bots: could not record the launching bot as owner", {
            threadId,
            cause,
          }),
        ),
      );
  }
});

/** fork: bots. The owner `set_owner` names, once it is confirmed to be a live bot thread. */
export const forkOwnerToSet = Effect.fn("mcp.forkOwnerToSet")(function* (
  ownerThreadId: ThreadId | undefined,
) {
  if (ownerThreadId === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "set_owner requires ownerThreadId, the id of the bot thread that owns this one.",
    });
  }
  const { threads } = yield* loadCaller();
  const owner = yield* threads.getThreadShell(ownerThreadId).pipe(Effect.mapError(unavailable));
  if (owner === null || owner.deletedAt !== null || owner.archivedAt !== null || !owner.botId) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Thread ${ownerThreadId} is not a live bot thread, so it cannot own threads.`,
    });
  }
  return owner.id;
});

type OwnedRow = { readonly threadId: ThreadId; readonly archived: number };

export interface ForkThreadOwnersShape {
  /** Every thread the bot thread owns, archived ones included. */
  readonly owned: (
    ownerThreadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OwnedRow>, SqlError.SqlError>;
  /** Open threads that have an owner or are bot threads themselves: never "unowned". */
  readonly claimed: Effect.Effect<
    ReadonlyArray<{ readonly threadId: ThreadId }>,
    SqlError.SqlError
  >;
}

/** fork: bots. Which threads a bot owns, and which open threads already have an owner. */
export class ForkThreadOwners extends Context.Reference<ForkThreadOwnersShape>(
  "t3/mcp/ForkThreadOwners",
  { defaultValue: () => ({ owned: () => Effect.succeed([]), claimed: Effect.succeed([]) }) },
) {}

export const layer = Layer.effect(
  ForkThreadOwners,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return ForkThreadOwners.of({
      owned: (ownerThreadId) => sql<OwnedRow>`
        SELECT thread_id AS "threadId", archived_at IS NOT NULL AS archived
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND json_extract(payload_json, '$.ownerBotThreadId') = ${ownerThreadId}
      `,
      claimed: sql<{ readonly threadId: ThreadId }>`
        SELECT thread_id AS "threadId"
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NULL
          AND (
            json_extract(payload_json, '$.ownerBotThreadId') IS NOT NULL
            OR json_extract(payload_json, '$.botId') IS NOT NULL
          )
      `,
    });
  }),
);
