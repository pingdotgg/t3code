import { CabriCodeForbiddenError } from "@t3tools/contracts/cabricodeCloud";
import { verifyPassword } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import { type AuditHeaders, recordAudit } from "../auth/audit.ts";
import { PASSWORD_PROVIDER } from "../auth/credentials.ts";
import type * as CloudDb from "../db.ts";
import { account } from "../persistence/auth-schema.ts";
import { enforceRateLimit } from "../rateLimits.ts";

/**
 * Checks someone's password again before they change how they sign in. Null for an account that has
 * none; the attempts of all these changes count together.
 */
export const checkCurrentPassword = Effect.fn("Account.checkCurrentPassword")(function* (
  db: CloudDb.CloudDb["Service"],
  { userId, headers }: { readonly userId: string; readonly headers: AuditHeaders },
  given: Redacted.Redacted<string> | undefined,
) {
  yield* enforceRateLimit(
    db,
    { bucket: "change-password", subject: userId, max: 5, windowSeconds: 60 },
    "Too many attempts. Try again in a minute.",
  );
  const [stored] = yield* db.run("find-password", (tx) =>
    tx
      .select({ id: account.id, hash: account.password })
      .from(account)
      .where(and(eq(account.userId, userId), eq(account.providerId, PASSWORD_PROVIDER))),
  );
  if (!stored?.hash) return null;
  const { id, hash } = stored;
  // Outside a transaction: hashing takes a while, and must not hold a connection.
  const correct =
    given !== undefined &&
    (yield* Effect.promise(() => verifyPassword({ hash, password: Redacted.value(given) })));
  if (!correct) {
    yield* db.run("audit-rejected-password", (tx) =>
      recordAudit(tx, {
        action: "account.password_rejected",
        actorUserId: userId,
        targetType: "user",
        targetId: userId,
        headers,
      }),
    );
    return yield* new CabriCodeForbiddenError({ detail: "The current password is not correct." });
  }
  return { id, hash };
});
