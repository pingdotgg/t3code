import {
  type MoorageArtifactComment,
  MoorageArtifactCommentNotFoundError,
  type MoorageArtifactMaker,
  MoorageArtifactNotFoundError,
  MoorageArtifactRejectedError,
  MoorageArtifactsUnavailableError,
  type MoorageArtifactSpot,
  ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as SqlError from "effect/sql/SqlError";

import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

export interface CommentDraft {
  readonly number: number;
  readonly text: string;
  readonly spot: MoorageArtifactSpot | null;
  /** How wide the page was where the spot was placed. */
  readonly spotWidth: number | null;
  readonly madeBy: MoorageArtifactMaker;
  /** An agent's thread. It may comment only on what was made there. */
  readonly threadId: ThreadId | null;
}

type ChangeError =
  | MoorageArtifactNotFoundError
  | MoorageArtifactRejectedError
  | MoorageArtifactsUnavailableError;

/** What people and agents write on an artifact, or on a spot of it, and whether it was resolved. */
export class ArtifactComments extends Context.Service<
  ArtifactComments,
  {
    /** Oldest first. */
    readonly of: (
      number: number,
    ) => Effect.Effect<ReadonlyArray<MoorageArtifactComment>, SqlError.SqlError>;
    /** Oldest first, each with the artifact it is on. */
    readonly ofEach: (
      numbers: ReadonlyArray<number>,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly number: number; readonly comment: MoorageArtifactComment }>,
      SqlError.SqlError
    >;
    readonly add: (draft: CommentDraft) => Effect.Effect<MoorageArtifactComment, ChangeError>;
    /** `threadId` limits it to comments on what that thread made. */
    readonly resolve: (input: {
      readonly id: number;
      readonly resolved: boolean;
      readonly threadId: ThreadId | null;
    }) => Effect.Effect<
      MoorageArtifactComment,
      | MoorageArtifactCommentNotFoundError
      | MoorageArtifactRejectedError
      | MoorageArtifactsUnavailableError
    >;
  }
>()("t3/moorage/artifacts/ArtifactComments") {}

interface CommentRow {
  readonly id: number;
  readonly text: string;
  readonly spot_x: number | null;
  readonly spot_y: number | null;
  readonly spot_width: number | null;
  readonly made_by: "person" | "agent";
  readonly provider_instance_id: string | null;
  readonly made_at: number;
  readonly resolved_at: number | null;
}

const isoOf = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const commentOf = (row: CommentRow): MoorageArtifactComment => ({
  id: row.id,
  text: row.text,
  spot: row.spot_x === null || row.spot_y === null ? null : { x: row.spot_x, y: row.spot_y },
  ...(row.spot_width === null || row.spot_x === null ? {} : { spotWidth: row.spot_width }),
  madeBy:
    row.made_by === "person"
      ? { type: "person" }
      : {
          type: "agent",
          providerInstanceId:
            row.provider_instance_id === null
              ? null
              : ProviderInstanceId.make(row.provider_instance_id),
        },
  madeAt: isoOf(row.made_at),
  resolvedAt: row.resolved_at === null ? null : isoOf(row.resolved_at),
});

const failed = (cause: SqlError.SqlError) =>
  new MoorageArtifactsUnavailableError({ operation: "write", cause });

const make = Effect.gen(function* () {
  const { sql } = yield* MoorageDatabase.MoorageDatabase;
  const store = yield* ArtifactStore.ArtifactStore;
  const columns = sql.literal(
    "c.id, c.text, c.spot_x, c.spot_y, c.spot_width, c.made_by, c.provider_instance_id, c.made_at, c.resolved_at",
  );

  const add: ArtifactComments["Service"]["add"] = Effect.fn("ArtifactComments.add")(
    function* (draft) {
      const madeAt = yield* Clock.currentTimeMillis;
      return yield* store.commitChange(
        Effect.gen(function* () {
          const [artifact] = yield* sql<{
            readonly removed_at: number | null;
            readonly thread_id: string | null;
          }>`SELECT removed_at, thread_id FROM artifacts WHERE number = ${draft.number}`;
          if (
            artifact === undefined ||
            (draft.threadId !== null && artifact.thread_id !== draft.threadId)
          ) {
            return yield* new MoorageArtifactNotFoundError({ number: draft.number });
          }
          if (artifact.removed_at !== null) {
            return yield* new MoorageArtifactRejectedError({ reason: "in-bin" });
          }
          const [row] = yield* sql<CommentRow>`
            INSERT INTO artifact_comments ${sql.insert({
              number: draft.number,
              text: draft.text,
              spot_x: draft.spot?.x ?? null,
              spot_y: draft.spot?.y ?? null,
              spot_width: draft.spot === null ? null : draft.spotWidth,
              made_by: draft.madeBy.type,
              provider_instance_id:
                draft.madeBy.type === "agent" ? draft.madeBy.providerInstanceId : null,
              thread_id: draft.threadId,
              made_at: madeAt,
            })}
            RETURNING
              id, text, spot_x, spot_y, spot_width, made_by, provider_instance_id, made_at,
              resolved_at
          `;
          return [draft.number, commentOf(row!)] as const;
        }),
      );
    },
    Effect.catchTags({ SqlError: (cause) => Effect.fail(failed(cause)) }),
  );

  const resolve: ArtifactComments["Service"]["resolve"] = Effect.fn("ArtifactComments.resolve")(
    function* ({ id, resolved, threadId }) {
      const at = yield* Clock.currentTimeMillis;
      return yield* store.commitChange(
        Effect.gen(function* () {
          const [row] = yield* sql<
            CommentRow & {
              readonly number: number;
              readonly thread_id: string | null;
              readonly removed_at: number | null;
            }
          >`
            SELECT ${columns}, c.number, a.thread_id, a.removed_at
            FROM artifact_comments c JOIN artifacts a ON a.number = c.number
            WHERE c.id = ${id}
          `;
          if (row === undefined || (threadId !== null && row.thread_id !== threadId)) {
            return yield* new MoorageArtifactCommentNotFoundError({ id });
          }
          if (row.removed_at !== null) {
            return yield* new MoorageArtifactRejectedError({ reason: "in-bin" });
          }
          if ((row.resolved_at !== null) === resolved) return [null, commentOf(row)] as const;
          const resolvedAt = resolved ? at : null;
          yield* sql`UPDATE artifact_comments SET resolved_at = ${resolvedAt} WHERE id = ${id}`;
          return [row.number, commentOf({ ...row, resolved_at: resolvedAt })] as const;
        }),
      );
    },
    Effect.catchTags({ SqlError: (cause) => Effect.fail(failed(cause)) }),
  );

  return ArtifactComments.of({
    of: Effect.fn("ArtifactComments.of")(function* (number) {
      const rows = yield* sql<CommentRow>`
        SELECT ${columns} FROM artifact_comments c WHERE c.number = ${number} ORDER BY c.id
      `;
      return rows.map(commentOf);
    }),
    ofEach: Effect.fn("ArtifactComments.ofEach")(function* (numbers) {
      const rows = yield* sql<CommentRow & { readonly number: number }>`
        SELECT ${columns}, c.number FROM artifact_comments c
        WHERE c.number IN ${sql.in(numbers)} ORDER BY c.id
      `;
      return rows.map((row) => ({ number: row.number, comment: commentOf(row) }));
    }),
    add,
    resolve,
  });
});

export const layer = Layer.effect(ArtifactComments, make);
