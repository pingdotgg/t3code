import {
  MoorageArtifactNotFoundError,
  MoorageArtifactRejectedError,
  type MoorageArtifactShare,
  type MoorageArtifactShareResult,
  MoorageArtifactsUnavailableError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as SqlError from "effect/sql/SqlError";

import * as PayloadSigner from "../../auth/PayloadSigner.ts";
import { base64UrlEncode, timingSafeEqualBase64Url } from "../../auth/utils.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

const SIGNING_SECRET_NAME = "moorage-artifact-share-key";
const SHARE_ID_BYTES = 16;
/** Truncated as guest invites are: 128 bits is far beyond guessing. */
const SIGNATURE_BYTES = 16;

/**
 * Links that open one version of one artifact for anyone who has them, until their end or until
 * they are switched off. A link is `<share id>.<signature>`: nothing that opens one is stored, and
 * no session, RPC or MCP route accepts it.
 */
export class ArtifactShares extends Context.Service<
  ArtifactShares,
  {
    /** The link that still opens the artifact, if any. */
    readonly of: (number: number) => Effect.Effect<MoorageArtifactShare | null, SqlError.SqlError>;
    /** Opens a link, or gives a link that still works the new end. */
    readonly share: (
      number: number,
      until: number,
    ) => Effect.Effect<
      MoorageArtifactShareResult,
      MoorageArtifactNotFoundError | MoorageArtifactRejectedError | MoorageArtifactsUnavailableError
    >;
    /** How many links stopped working; none when none worked. */
    readonly stop: (number: number) => Effect.Effect<number, MoorageArtifactsUnavailableError>;
    /** The file a link opens now, or null for a link that opens nothing. */
    readonly open: (
      token: string,
    ) => Effect.Effect<ArtifactStore.StoredArtifactFile | null, SqlError.SqlError>;
  }
>()("t3/moorage/artifacts/ArtifactShares") {}

const isoOf = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const unavailable = (operation: "read" | "write") => (cause: SqlError.SqlError) =>
  new MoorageArtifactsUnavailableError({ operation, cause });

const make = Effect.gen(function* () {
  const { sql } = yield* MoorageDatabase.MoorageDatabase;
  const store = yield* ArtifactStore.ArtifactStore;
  const random = yield* SecureRandom.SecureRandom;
  const signer = yield* PayloadSigner.make(SIGNING_SECRET_NAME);

  const signatureOf = (shareId: string) =>
    signer.sign(`artifact-share:${shareId}`).pipe(
      Effect.orDie,
      Effect.map((signature) =>
        base64UrlEncode(Buffer.from(signature, "base64url").subarray(0, SIGNATURE_BYTES)),
      ),
    );

  /** The live share of a version: not switched off, not ended, and the artifact not in the bin. */
  const live = (now: number) =>
    sql`s.stopped_at IS NULL AND s.until > ${now} AND a.removed_at IS NULL`;

  const liveRow = Effect.fnUntraced(function* (number: number) {
    const now = yield* Clock.currentTimeMillis;
    const [row] = yield* sql<{
      readonly share_id: string;
      readonly made_at: number;
      readonly until: number;
    }>`
      SELECT s.share_id, s.made_at, s.until
      FROM artifact_shares s JOIN artifacts a ON a.number = s.number
      WHERE s.number = ${number} AND ${live(now)}
      ORDER BY s.made_at DESC
      LIMIT 1
    `;
    return row ?? null;
  });

  const share: ArtifactShares["Service"]["share"] = Effect.fn("ArtifactShares.share")(
    function* (number, until) {
      const now = yield* Clock.currentTimeMillis;
      if (until <= now) return yield* new MoorageArtifactRejectedError({ reason: "end-passed" });
      const newId = base64UrlEncode(yield* random.randomBytes(SHARE_ID_BYTES));
      const row = yield* store.commitChange(
        Effect.gen(function* () {
          const [artifact] = yield* sql<{
            readonly removed_at: number | null;
            readonly file_name: string | null;
            readonly kind: string;
          }>`SELECT removed_at, file_name, kind FROM artifacts WHERE number = ${number}`;
          if (artifact === undefined) return yield* new MoorageArtifactNotFoundError({ number });
          if (artifact.removed_at !== null) {
            return yield* new MoorageArtifactRejectedError({ reason: "in-bin" });
          }
          // A website's file name is its entry page; a link opens one file, never a whole site.
          if (artifact.file_name === null || artifact.kind === "website") {
            return yield* new MoorageArtifactRejectedError({ reason: "nothing-to-share" });
          }
          const open = yield* liveRow(number);
          if (open !== null) {
            yield* sql`UPDATE artifact_shares SET until = ${until} WHERE share_id = ${open.share_id}`;
            return [number, { ...open, until }] as const;
          }
          const made = { share_id: newId, made_at: now, until };
          yield* sql`INSERT INTO artifact_shares ${sql.insert({ ...made, number })}`;
          return [number, made] as const;
        }),
      );
      return {
        token: `${row.share_id}.${yield* signatureOf(row.share_id)}`,
        share: { madeAt: isoOf(row.made_at), until: isoOf(row.until) },
      };
    },
    Effect.catchTags({ SqlError: (cause) => Effect.fail(unavailable("write")(cause)) }),
  );

  const stop: ArtifactShares["Service"]["stop"] = Effect.fn("ArtifactShares.stop")(
    function* (number) {
      const at = yield* Clock.currentTimeMillis;
      return yield* store.commitChange(
        sql`
          UPDATE artifact_shares SET stopped_at = ${at}
          WHERE number = ${number} AND stopped_at IS NULL AND until > ${at}
          RETURNING share_id
        `.pipe(Effect.map((rows) => [rows.length > 0 ? number : null, rows.length] as const)),
      );
    },
    Effect.mapError(unavailable("write")),
  );

  const open: ArtifactShares["Service"]["open"] = Effect.fn("ArtifactShares.open")(
    function* (token) {
      const [shareId, signature, extra] = token.split(".");
      if (!shareId || !signature || extra !== undefined) return null;
      if (!timingSafeEqualBase64Url(signature, yield* signatureOf(shareId))) return null;
      const now = yield* Clock.currentTimeMillis;
      const [row] = yield* sql<{ readonly number: number }>`
        SELECT s.number
        FROM artifact_shares s JOIN artifacts a ON a.number = s.number
        WHERE s.share_id = ${shareId} AND ${live(now)}
      `;
      return row === undefined ? null : yield* store.fileOf(row.number);
    },
  );

  return ArtifactShares.of({
    of: Effect.fn("ArtifactShares.of")(function* (number) {
      const row = yield* liveRow(number);
      return row === null ? null : { madeAt: isoOf(row.made_at), until: isoOf(row.until) };
    }),
    share,
    stop,
    open,
  });
});

export const layer = Layer.effect(ArtifactShares, make);
