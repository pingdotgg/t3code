// oxlint-disable-next-line effecttsgo/node-builtin-import -- Keys need a deterministic digest, not random bytes.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** How long a sender may retry a request that did not run. It covers the relay's 24-hour hold. */
const WEBHOOK_RETRY_MS = 24 * 60 * 60 * 1000;

/** The body is all a signature covers, so it is all that can tell two requests apart. */
export const webhookBodyHash = (body: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(body).digest("hex");

/**
 * Records the first time a signed body arrives. The record is kept for good, because a signature
 * without a timestamp stays valid for as long as its secret does.
 */
export const rememberWebhookBody = Effect.fn("webhookReplay.rememberWebhookBody")(
  function* (input: {
    readonly scope: string;
    readonly bodyHash: string;
    readonly now: number;
    readonly acceptedBy: string | null;
  }) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO mncode_webhook_bodies (scope, body_hash, first_seen_at, accepted_by)
      VALUES (${input.scope}, ${input.bodyHash}, ${input.now}, ${input.acceptedBy})
      ON CONFLICT (scope, body_hash) DO NOTHING
    `;
    const [row] = yield* sql<{ first_seen_at: number; accepted_by: string | null }>`
      SELECT first_seen_at, accepted_by FROM mncode_webhook_bodies
      WHERE scope = ${input.scope} AND body_hash = ${input.bodyHash}
    `;
    return {
      acceptedBy: row?.accepted_by ?? null,
      stale: input.now - (row?.first_seen_at ?? input.now) > WEBHOOK_RETRY_MS,
    };
  },
);

export const isWebhookBodyAccepted = Effect.fn("webhookReplay.isWebhookBodyAccepted")(function* (
  scope: string,
  bodyHash: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT 1 FROM mncode_webhook_bodies
    WHERE scope = ${scope} AND body_hash = ${bodyHash} AND accepted_by IS NOT NULL
  `;
  return rows.length > 0;
});

/**
 * Uses a body up. A body dropped by a filter or a duplicate key is used up too: both can read
 * headers, which the signature does not cover, so sending it again with others must not run it.
 */
export const acceptWebhookBody = Effect.fn("webhookReplay.acceptWebhookBody")(function* (
  scope: string,
  bodyHash: string,
  acceptedBy: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE mncode_webhook_bodies SET accepted_by = ${acceptedBy}
    WHERE scope = ${scope} AND body_hash = ${bodyHash} AND accepted_by IS NULL
  `;
});

/** Lets a sender retry a body whose run never started. */
export const releaseWebhookBody = Effect.fn("webhookReplay.releaseWebhookBody")(function* (
  acceptedBy: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE mncode_webhook_bodies SET accepted_by = NULL WHERE accepted_by = ${acceptedBy}
  `;
});
