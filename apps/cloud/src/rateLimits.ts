// oxlint-disable effecttsgo/node-builtin-import -- hashes for Better Auth callbacks, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import { CabriCodeRateLimitError } from "@t3tools/contracts/cabricodeCloud";
import { lte, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import { clientNetwork } from "./clientNetwork.ts";
import type * as CloudConfig from "./config.ts";
import type * as CloudDb from "./db.ts";
import { rateLimits } from "./persistence/schema.ts";

interface RateLimit {
  readonly bucket: string;
  /** Who is counted. Hash an address first: the table must not say where requests come from. */
  readonly subject: string;
  readonly max: number;
  readonly windowSeconds: number;
}

/** Counts one request in a single statement, so requests at the same time cannot share a place. */
export const consumeRateLimit = async (
  db: CloudDb.CloudDatabase,
  { bucket, subject, max, windowSeconds }: RateLimit,
) => {
  const { count, resetsAt } = rateLimits;
  const elapsed = sql`${resetsAt} <= now()`;
  const [row] = await db
    .insert(rateLimits)
    .values({
      key: `${bucket}:${subject}`,
      count: 1,
      resetsAt: sql`now() + make_interval(secs => ${windowSeconds})`,
    })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: {
        count: sql`case when ${elapsed} then 1 else least(${count} + 1, ${max}::int + 1) end`,
        resetsAt: sql`case when ${elapsed} then excluded.resets_at else ${resetsAt} end`,
      },
    })
    .returning({
      allowed: sql<boolean>`${count} <= ${max}::int`,
      retryAfterSeconds: sql<number>`greatest(1, ceil(extract(epoch from ${resetsAt} - now())))::int`,
    });
  return row!;
};

/** Call before the work it limits, and outside its transaction: a rollback would forget it. */
export const enforceRateLimit = Effect.fn("RateLimits.enforce")(function* (
  db: CloudDb.CloudDb["Service"],
  limit: RateLimit,
  detail: string,
) {
  const { allowed, retryAfterSeconds } = yield* db.run("consume-rate-limit", (tx) =>
    consumeRateLimit(tx, limit),
  );
  if (!allowed) return yield* new CabriCodeRateLimitError({ detail, retryAfterSeconds });
});

export const hashSubject = (
  { authSecret }: Pick<CloudConfig.CloudConfig["Service"], "authSecret">,
  subject: string,
) =>
  NodeCrypto.createHmac("sha256", Redacted.value(authSecret))
    .update(`cabricode-rate-limit-v1:${subject}`)
    .digest("base64url");

export const networkSubject = (
  config: Pick<CloudConfig.CloudConfig["Service"], "authSecret">,
  clientIp: string | null | undefined,
) => hashSubject(config, clientNetwork(clientIp ?? "unknown"));

export const pruneRateLimits = async (db: CloudDb.CloudDatabase): Promise<void> => {
  await db.delete(rateLimits).where(lte(rateLimits.resetsAt, sql`now()`));
};
