import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { Watermark } from "./accountCopy.ts";

const WaitingJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeWaiting = Schema.encodeSync(WaitingJson);
const decodeWaiting = Schema.decodeUnknownSync(WaitingJson);

export const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS watermark (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      proven_at INTEGER NOT NULL,
      waiting TEXT NOT NULL
    )
  `;
});

export const read = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly proven_at: number; readonly waiting: string }>`
    SELECT proven_at, waiting FROM watermark
  `;
  if (row === undefined) return null;
  return { provenAt: row.proven_at, waiting: decodeWaiting(row.waiting) } satisfies Watermark;
});

export const advance = Effect.fn("PermissionWatermarkStore.advance")(function* (
  watermark: Watermark,
) {
  const sql = yield* SqlClient.SqlClient;
  const previous = yield* read;
  if (previous !== null && previous.provenAt >= watermark.provenAt) return previous;
  yield* sql`
    INSERT OR REPLACE INTO watermark (id, proven_at, waiting)
    VALUES (1, ${watermark.provenAt}, ${encodeWaiting(watermark.waiting)})
  `;
  return previous;
});
