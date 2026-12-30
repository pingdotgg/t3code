// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Better Auth callbacks run outside the Effect runtime.
/** The second step of a sign-in with a password, for accounts with an authenticator app. */
import * as NodeCrypto from "node:crypto";

import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { parseUserOutput } from "better-auth/db";
import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import * as Schema from "effect/Schema";

import type * as CloudConfig from "../config.ts";
import type { CloudDatabase } from "../db.ts";
import { mfaChallenges, userMfa, userMfaBackupCodes } from "../persistence/schema.ts";
import { consumeRateLimit } from "../rateLimits.ts";
import { type AuditEvent, recordAudit } from "./audit.ts";
import { decryptSecretWithFallback, type SecretUse } from "./secretCrypto.ts";
import { requiresSso } from "./sso.ts";
import { hashBackupCode, matchTotp } from "./totp.ts";

const CHALLENGE_LIFETIME_MINUTES = 5;
const MAX_ATTEMPTS = 5;

/** Across all challenges, and what the account settings ask for a code: guessing has to stay slow. */
export const mfaCodeLimit = (userId: string) => ({
  bucket: "mfa-code",
  subject: userId,
  max: 10,
  windowSeconds: 15 * 60,
});

export const totpSecretOf = (userId: string): SecretUse => ({
  purpose: "cabricode-user-mfa-totp",
  rowId: userId,
});

export type SecondFactor = "totp" | "backup_code";

/** Whoever holds this row is the only one to use or change the person's second factor. */
export const lockMfa = async (tx: CloudDatabase, userId: string) => {
  const [row] = await tx.select().from(userMfa).where(eq(userMfa.userId, userId)).for("update");
  return row;
};

export const isMfaEnabled = async (db: CloudDatabase, userId: string) =>
  (
    await db
      .select({ userId: userMfa.userId })
      .from(userMfa)
      .where(and(eq(userMfa.userId, userId), eq(userMfa.enabled, true)))
  ).length > 0;

/** Uses up the authenticator's code, or null when it is wrong or used. Hold `lockMfa`. */
export const spendTotpCode = async (
  tx: CloudDatabase,
  { authSecret, previousAuthSecrets }: CloudConfig.AuthSecrets,
  held: typeof userMfa.$inferSelect,
  code: string,
): Promise<SecondFactor | null> => {
  const step = matchTotp({
    secret: decryptSecretWithFallback(
      authSecret,
      previousAuthSecrets,
      totpSecretOf(held.userId),
      held.secretEncrypted,
    ).plaintext,
    code,
    now: Date.now(),
    lastUsedStep: held.lastUsedStep,
  });
  if (step === null) return null;
  await tx
    .update(userMfa)
    .set({ lastUsedStep: step, updatedAt: sql`now()` })
    .where(eq(userMfa.userId, held.userId));
  return "totp";
};

/** The same, also for a backup code. */
export const spendSecondFactor = async (
  tx: CloudDatabase,
  config: CloudConfig.AuthSecrets,
  held: typeof userMfa.$inferSelect,
  code: string,
): Promise<SecondFactor | null> => {
  if (/^\s*\d{3}\s?\d{3}\s*$/.test(code)) return spendTotpCode(tx, config, held, code);
  const used = await tx
    .update(userMfaBackupCodes)
    .set({ usedAt: sql`now()` })
    .where(
      and(
        eq(userMfaBackupCodes.userId, held.userId),
        eq(userMfaBackupCodes.codeHash, hashBackupCode(code)),
        isNull(userMfaBackupCodes.usedAt),
      ),
    )
    .returning({ id: userMfaBackupCodes.id });
  return used.length > 0 ? "backup_code" : null;
};

const hashChallenge = (token: string) =>
  NodeCrypto.createHash("sha256").update(token).digest("hex");

/**
 * Throws the answer to a right password that needs a code as well, before a session exists. It is
 * an `APIError` only because nothing else ends a sign-in from inside a database hook.
 */
export const withholdSession = async (db: CloudDatabase, userId: string) => {
  const challengeToken = NodeCrypto.randomBytes(32).toString("base64url");
  await db.insert(mfaChallenges).values({
    id: hashChallenge(challengeToken),
    userId,
    purpose: "sign_in",
    expiresAt: sql`now() + make_interval(mins => ${CHALLENGE_LIFETIME_MINUTES}::int)`,
  });
  throw new APIError("OK", { mfaRequired: true, challengeToken });
};

export const pruneMfaChallenges = async (db: CloudDatabase): Promise<void> => {
  await db.delete(mfaChallenges).where(lte(mfaChallenges.expiresAt, sql`now()`));
};

const CompleteRequest = Schema.Struct({
  challengeToken: Schema.NonEmptyString,
  code: Schema.NonEmptyString.check(Schema.isMaxLength(32)),
  /** Lets the OAuth request that sent the browser to the sign-in page go on. */
  oauth_query: Schema.optional(Schema.String),
});

export const mfaSignIn = (
  db: CloudDatabase,
  config: CloudConfig.AuthSecrets,
  onVerified: (factor: SecondFactor) => void,
) =>
  ({
    id: "cabricode-mfa",
    endpoints: {
      /** Served as `/v1/auth/mfa/complete`. */
      mfaComplete: createAuthEndpoint(
        "/mfa/complete",
        { method: "POST", body: Schema.toStandardSchemaV1(CompleteRequest) },
        async (ctx) => {
          const expired = () =>
            new APIError("UNAUTHORIZED", {
              code: "MFA_CHALLENGE_EXPIRED",
              message: "This sign-in took too long or had too many wrong codes. Start it again.",
            });
          const id = hashChallenge(ctx.body.challengeToken);
          const [found] = await db
            .select({ userId: mfaChallenges.userId })
            .from(mfaChallenges)
            .where(eq(mfaChallenges.id, id));
          if (!found) throw expired();
          const { userId } = found;
          const { allowed, retryAfterSeconds } = await consumeRateLimit(db, mfaCodeLimit(userId));
          if (!allowed) {
            throw new APIError(
              "TOO_MANY_REQUESTS",
              {
                code: "MFA_RATE_LIMITED",
                message: "Too many codes were tried. Wait a while, then sign in again.",
              },
              { "x-retry-after": String(retryAfterSeconds) },
            );
          }
          const audit = (event: Pick<AuditEvent, "action" | "metadata">) => (tx: CloudDatabase) =>
            recordAudit(tx, {
              ...event,
              actorUserId: userId,
              targetType: "user",
              targetId: userId,
              headers: ctx.headers,
            });
          const outcome = await db.transaction(async (tx) => {
            const held = await lockMfa(tx, userId);
            const [challenge] = await tx
              .select({ attempts: mfaChallenges.attempts })
              .from(mfaChallenges)
              .where(and(eq(mfaChallenges.id, id), gt(mfaChallenges.expiresAt, sql`now()`)))
              .for("update");
            // One that was reset or turned off meanwhile must not let anyone in without the code.
            if (!challenge || !held?.enabled) return "expired";
            const factor = await spendSecondFactor(tx, config, held, ctx.body.code);
            const attempts = challenge.attempts + 1;
            if (factor !== null || attempts >= MAX_ATTEMPTS) {
              await tx.delete(mfaChallenges).where(eq(mfaChallenges.id, id));
            } else {
              await tx.update(mfaChallenges).set({ attempts }).where(eq(mfaChallenges.id, id));
            }
            if (factor === null) {
              await audit({ action: "mfa.code_rejected", metadata: { attempts } })(tx);
            }
            return factor ?? (attempts >= MAX_ATTEMPTS ? "expired" : "wrong");
          });
          if (outcome === "expired") throw expired();
          if (outcome === "wrong") {
            throw new APIError("UNAUTHORIZED", {
              code: "INVALID_MFA_CODE",
              message: "That code is not correct.",
            });
          }
          const { internalAdapter } = ctx.context;
          const user = await internalAdapter.findUserById(userId);
          if (!user) throw expired();
          // Its domain may have moved to single sign-on since the password was checked.
          if (await requiresSso(db, user.email, { exceptSuperadmins: true })) {
            throw new APIError("FORBIDDEN", {
              code: "SSO_REQUIRED",
              message: "Sign in with single sign-on for this email domain.",
            });
          }
          onVerified(outcome);
          // Refuses someone who is banned.
          const session = await internalAdapter.createSession(user.id);
          await setSessionCookie(ctx, { session, user });
          return ctx.json({
            redirect: false,
            token: session.token,
            user: parseUserOutput(ctx.context.options, user),
          });
        },
      ),
    },
    // Better Auth's own for every address; the one for each account is above.
    rateLimit: [{ pathMatcher: (path) => path === "/mfa/complete", window: 60, max: 10 }],
  }) satisfies BetterAuthPlugin;
