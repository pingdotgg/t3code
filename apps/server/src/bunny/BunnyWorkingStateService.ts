import {
  BUNNY_CONSTRAINTS_MAX_BYTES,
  BunnyError,
  BunnySpaceId,
  BunnyWorkingStateEntry,
  BunnyWorkingStateId,
  BunnyWorkingStateKind,
  BunnyWorkingStateStatus,
  type BunnyUpsertWorkingStateInput,
} from "@t3tools/contracts/bunny";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { renderWorkingStateEntries } from "./bunnyPrompts.ts";

const Row = Schema.Struct({
  id: BunnyWorkingStateId,
  kind: BunnyWorkingStateKind,
  spaceId: Schema.NullOr(BunnySpaceId),
  content: Schema.String,
  status: BunnyWorkingStateStatus,
  expiresAt: Schema.NullOr(Schema.String),
  supersededBy: Schema.NullOr(BunnyWorkingStateId),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));
const decodeOneRow = Schema.decodeUnknownEffect(Schema.Tuple([Row]));

const toEntry = (row: typeof Row.Type): BunnyWorkingStateEntry => ({
  id: row.id,
  kind: row.kind,
  spaceId: row.spaceId,
  content: row.content,
  status: row.status,
  expiresAt: row.expiresAt,
  supersededBy: row.supersededBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const fail = (code: BunnyError["code"], message: string, cause?: unknown): BunnyError =>
  new BunnyError({ code, message, ...(cause === undefined ? {} : { cause }) });

export class BunnyWorkingStateService extends Context.Service<
  BunnyWorkingStateService,
  {
    readonly list: () => Effect.Effect<ReadonlyArray<BunnyWorkingStateEntry>, BunnyError>;
    readonly upsert: (
      input: BunnyUpsertWorkingStateInput,
    ) => Effect.Effect<BunnyWorkingStateEntry, BunnyError>;
    readonly resolve: (
      id: BunnyWorkingStateId,
    ) => Effect.Effect<BunnyWorkingStateEntry, BunnyError>;
    readonly renderForInjection: (options?: {
      readonly spaceId?: BunnySpaceId | null | undefined;
      readonly nowIso?: string | undefined;
      readonly maxBytes?: number | undefined;
    }) => Effect.Effect<
      { readonly text: string; readonly tokenEstimate: number; readonly omittedCount: number },
      BunnyError
    >;
  }
>()("t3/bunny/BunnyWorkingStateService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const columns = sql`
    entry_id AS "id",
    kind,
    space_id AS "spaceId",
    content,
    status,
    expires_at AS "expiresAt",
    superseded_by AS "supersededBy",
    created_at AS "createdAt",
    updated_at AS "updatedAt"
  `;

  const list = Effect.fn("BunnyWorkingStateService.list")(function* () {
    const rows = yield* sql`
      SELECT ${columns}
      FROM bunny_working_state
      ORDER BY updated_at DESC, created_at DESC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) =>
        fail("internal_error", "Could not read Bunny working state.", cause),
      ),
    );
    const decoded = yield* decodeRows(rows).pipe(
      Effect.mapError((cause) =>
        fail("internal_error", "Stored Bunny working state is invalid.", cause),
      ),
    );
    return decoded.map(toEntry);
  });

  const upsert = Effect.fn("BunnyWorkingStateService.upsert")(function* (
    input: BunnyUpsertWorkingStateInput,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const write = Effect.gen(function* () {
      if (input.id !== undefined) {
        const updated = yield* sql`
          UPDATE bunny_working_state
          SET kind = ${input.kind},
              space_id = ${input.spaceId ?? null},
              content = ${input.content},
              expires_at = ${input.expiresAt ?? null},
              status = 'active',
              updated_at = ${now}
          WHERE entry_id = ${input.id}
          RETURNING ${columns}
        `;
        if (updated.length === 0) {
          return yield* fail("not_found", `Working state entry ${input.id} was not found.`);
        }
        return updated;
      }

      const id = BunnyWorkingStateId.make(`bws:${yield* random.uuidV4()}`);
      if (input.supersedesId !== undefined) {
        yield* sql`
          UPDATE bunny_working_state
          SET status = 'superseded',
              superseded_by = ${id},
              updated_at = ${now}
          WHERE entry_id = ${input.supersedesId}
        `;
      }
      return yield* sql`
        INSERT INTO bunny_working_state (
          entry_id, kind, space_id, content, status, expires_at, superseded_by, created_at, updated_at
        )
        VALUES (
          ${id},
          ${input.kind},
          ${input.spaceId ?? null},
          ${input.content},
          'active',
          ${input.expiresAt ?? null},
          NULL,
          ${now},
          ${now}
        )
        RETURNING ${columns}
      `;
    });

    return yield* sql.withTransaction(write.pipe(Effect.flatMap(decodeOneRow))).pipe(
      Effect.map(([saved]) => toEntry(saved)),
      Effect.catchIf(
        (error) => error._tag !== "BunnyError",
        (cause) => fail("internal_error", "Could not save Bunny working state entry.", cause),
      ),
    );
  });

  const resolve = Effect.fn("BunnyWorkingStateService.resolve")(function* (
    id: BunnyWorkingStateId,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const rows = yield* sql`
      UPDATE bunny_working_state
      SET status = 'resolved', updated_at = ${now}
      WHERE entry_id = ${id}
      RETURNING ${columns}
    `.pipe(
      Effect.mapError((cause) =>
        fail("internal_error", "Could not resolve working state entry.", cause),
      ),
    );
    if (rows.length === 0) {
      return yield* fail("not_found", `Working state entry ${id} was not found.`);
    }
    const [saved] = yield* decodeOneRow(rows).pipe(
      Effect.mapError((cause) =>
        fail("internal_error", "Resolved entry could not be decoded.", cause),
      ),
    );
    return toEntry(saved);
  });

  const renderForInjection = Effect.fn("BunnyWorkingStateService.renderForInjection")(
    function* (options?: {
      readonly spaceId?: BunnySpaceId | null | undefined;
      readonly nowIso?: string | undefined;
      readonly maxBytes?: number | undefined;
    }) {
      const entries = yield* list();
      const nowIso = options?.nowIso ?? DateTime.formatIso(yield* DateTime.now);
      return renderWorkingStateEntries(entries, {
        spaceId: options?.spaceId ?? null,
        nowIso,
        maxBytes: options?.maxBytes ?? BUNNY_CONSTRAINTS_MAX_BYTES,
      });
    },
  );

  return BunnyWorkingStateService.of({
    list,
    upsert,
    resolve,
    renderForInjection,
  });
});

export const layer = Layer.effect(BunnyWorkingStateService, make);
