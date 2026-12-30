import {
  type CabriCodeConflictError,
  CabriCodeForbiddenError,
  type CabriCodeNotFoundError,
  type CabriCodeRateLimitError,
} from "@t3tools/contracts/cabricodeCloud";
import type {
  CabriCodeMfaBackupCodes,
  CabriCodeMfaDisableInput,
  CabriCodeMfaSetup,
  CabriCodeMfaSetupInput,
  CabriCodeMfaStatus,
  CabriCodeMfaVerifyInput,
} from "@t3tools/contracts/cabricodeSignIn";
import { and, asc, count, eq, isNull, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import type { AccountCaller } from "../account/AccountService.ts";
import { checkCurrentPassword } from "../account/currentPassword.ts";
import {
  type AdminCaller,
  conflict,
  isForbidden,
  lockSuperadmin,
  lockSuperadmins,
  makeTransaction,
  notFound,
  requireSuperadmin,
} from "../admin/guards.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import * as EnvironmentSessions from "../environments/EnvironmentSessions.ts";
import * as IssueStream from "../issues/IssueStream.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import { mfaChallenges, orgSettings, userMfa, userMfaBackupCodes } from "../persistence/schema.ts";
import { enforceRateLimit } from "../rateLimits.ts";
import { recordAudit } from "./audit.ts";
import { deleteCredentials } from "./credentials.ts";
import { lockMfa, mfaCodeLimit, totpSecretOf, spendSecondFactor, spendTotpCode } from "./mfa.ts";
import { hasLinkedProvider } from "./orgAccessPolicy.ts";
import { encryptSecret } from "./secretCrypto.ts";
import { generateBackupCodes, generateTotpSecret, hashBackupCode, otpauthUri } from "./totp.ts";

type ChangeError =
  | CabriCodeForbiddenError
  | CabriCodeConflictError
  | CabriCodeRateLimitError
  | CloudDb.CloudDbError;

/** The authenticator app and backup codes of an account. */
export class MfaService extends Context.Service<
  MfaService,
  {
    readonly status: (
      caller: AccountCaller,
    ) => Effect.Effect<CabriCodeMfaStatus, CloudDb.CloudDbError>;
    /** Replaces a setup that was never finished. */
    readonly setup: (
      caller: AccountCaller,
      input: CabriCodeMfaSetupInput,
    ) => Effect.Effect<CabriCodeMfaSetup, ChangeError>;
    readonly verify: (
      caller: AccountCaller,
      input: CabriCodeMfaVerifyInput,
    ) => Effect.Effect<CabriCodeMfaBackupCodes, ChangeError>;
    readonly disable: (
      caller: AccountCaller,
      input: CabriCodeMfaDisableInput,
    ) => Effect.Effect<void, ChangeError>;
    readonly regenerateBackupCodes: (
      caller: AccountCaller,
      input: CabriCodeMfaVerifyInput,
    ) => Effect.Effect<CabriCodeMfaBackupCodes, ChangeError>;
    /** For someone who lost both. Signs them out everywhere. */
    readonly reset: (
      caller: AdminCaller,
      userId: string,
    ) => Effect.Effect<
      void,
      | CabriCodeForbiddenError
      | CabriCodeNotFoundError
      | CabriCodeConflictError
      | CloudDb.CloudDbError
    >;
  }
>()("@cabricode/cloud/auth/MfaService") {}

const wrongCode = () => new CabriCodeForbiddenError({ detail: "That code is not correct." });
const notEnabled = () => conflict("Two-factor authentication is not set up.");

const selectRequiringOrgs = (db: CloudDb.CloudDatabase, userId: string) =>
  db
    .select({ name: organization.name })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .innerJoin(orgSettings, eq(orgSettings.orgId, organization.id))
    .where(
      and(
        eq(member.userId, userId),
        eq(orgSettings.requireMfaForPasswordUsers, true),
        isNull(organization.suspendedAt),
      ),
    )
    .orderBy(asc(organization.name));

const replaceBackupCodes = async (tx: CloudDb.CloudDatabase, userId: string) => {
  const backupCodes = generateBackupCodes();
  await tx.delete(userMfaBackupCodes).where(eq(userMfaBackupCodes.userId, userId));
  await tx
    .insert(userMfaBackupCodes)
    .values(backupCodes.map((code) => ({ userId, codeHash: hashBackupCode(code) })));
  return { backupCodes };
};

const deleteMfa = async (tx: CloudDb.CloudDatabase, userId: string) => {
  await tx.delete(userMfa).where(eq(userMfa.userId, userId));
  await tx.delete(mfaChallenges).where(eq(mfaChallenges.userId, userId));
  await tx.delete(userMfaBackupCodes).where(eq(userMfaBackupCodes.userId, userId));
};

export const layer = Layer.effect(
  MfaService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const config = yield* CloudConfig.CloudConfig;
    const sessions = yield* EnvironmentSessions.EnvironmentSessions;
    const streams = yield* IssueStream.IssueStream;
    const transaction = makeTransaction(db);

    const audit = (
      tx: CloudDb.CloudDatabase,
      { userId, headers }: AccountCaller,
      action: `mfa.${string}`,
    ) =>
      recordAudit(tx, {
        action,
        actorUserId: userId,
        targetType: "user",
        targetId: userId,
        headers,
      });
    const limitCodes = ({ userId }: AccountCaller) =>
      enforceRateLimit(db, mfaCodeLimit(userId), "Too many codes were tried. Try again later.");

    return MfaService.of({
      status: Effect.fn("MfaService.status")(({ userId }) =>
        db.run("mfa-status", async (tx) => {
          const [held] = await tx
            .select({ enabled: userMfa.enabled, verifiedAt: userMfa.verifiedAt })
            .from(userMfa)
            .where(eq(userMfa.userId, userId));
          const [unused] = await tx
            .select({ total: count() })
            .from(userMfaBackupCodes)
            .where(and(eq(userMfaBackupCodes.userId, userId), isNull(userMfaBackupCodes.usedAt)));
          return {
            enabled: held?.enabled ?? false,
            verifiedAt: held?.verifiedAt?.toISOString() ?? null,
            remainingBackupCodes: unused!.total,
            requiredByOrgs: (await selectRequiringOrgs(tx, userId)).map(({ name }) => name),
          };
        }),
      ),

      setup: Effect.fn("MfaService.setup")(function* (caller, input) {
        const { userId } = caller;
        yield* checkCurrentPassword(db, caller, input.currentPassword);
        const secret = generateTotpSecret();
        const secretEncrypted = encryptSecret(
          config.authSecret,
          totpSecretOf(userId),
          Redacted.make(secret),
        );
        return yield* transaction("mfa-setup", async (tx) => {
          const pending = { secretEncrypted, lastUsedStep: null, updatedAt: sql`now()` };
          const stored = await tx
            .insert(userMfa)
            .values({ userId, ...pending })
            .onConflictDoUpdate({
              target: userMfa.userId,
              set: pending,
              setWhere: eq(userMfa.enabled, false),
            })
            .returning({ userId: userMfa.userId });
          if (stored.length === 0) return conflict("Two-factor authentication is on already.");
          const [person] = await tx
            .select({ email: user.email })
            .from(user)
            .where(eq(user.id, userId));
          return { secret, otpauthUri: otpauthUri(person!.email, secret) };
        });
      }),

      verify: Effect.fn("MfaService.verify")(function* (caller, input) {
        const { userId } = caller;
        yield* limitCodes(caller);
        return yield* transaction("mfa-verify", async (tx) => {
          const held = await lockMfa(tx, userId);
          if (!held) return conflict("Start the setup first.");
          if (held.enabled) return conflict("Two-factor authentication is on already.");
          if ((await spendTotpCode(tx, config, held, Redacted.value(input.code))) === null) {
            return wrongCode();
          }
          await tx
            .update(userMfa)
            .set({ enabled: true, verifiedAt: sql`now()` })
            .where(eq(userMfa.userId, userId));
          await audit(tx, caller, "mfa.enabled");
          return replaceBackupCodes(tx, userId);
        });
      }),

      disable: Effect.fn("MfaService.disable")(function* (caller, input) {
        const { userId } = caller;
        yield* checkCurrentPassword(db, caller, input.currentPassword);
        yield* limitCodes(caller);
        yield* transaction("mfa-disable", async (tx) => {
          const held = await lockMfa(tx, userId);
          if (!held?.enabled) return notEnabled();
          const [requiring] = await selectRequiringOrgs(tx, userId);
          if (requiring) {
            const [exempt] = await tx
              .select({ id: user.id })
              .from(user)
              .where(and(eq(user.id, userId), hasLinkedProvider(tx)));
            if (!exempt) {
              return new CabriCodeForbiddenError({
                detail: `${requiring.name} requires two-factor authentication.`,
              });
            }
          }
          if ((await spendSecondFactor(tx, config, held, Redacted.value(input.code))) === null) {
            return wrongCode();
          }
          await deleteMfa(tx, userId);
          await audit(tx, caller, "mfa.disabled");
          return undefined;
        });
      }),

      regenerateBackupCodes: Effect.fn("MfaService.regenerateBackupCodes")(
        function* (caller, input) {
          yield* limitCodes(caller);
          return yield* transaction("mfa-regenerate-backup-codes", async (tx) => {
            const held = await lockMfa(tx, caller.userId);
            if (!held?.enabled) return notEnabled();
            if ((await spendTotpCode(tx, config, held, Redacted.value(input.code))) === null) {
              return wrongCode();
            }
            await audit(tx, caller, "mfa.backup_codes_regenerated");
            return replaceBackupCodes(tx, caller.userId);
          });
        },
      ),

      reset: Effect.fn("MfaService.reset")(function* (caller, userId) {
        yield* requireSuperadmin(caller);
        if (userId === caller.principal.userId) {
          return yield* conflict(
            "Turn off your own two-factor authentication in your account settings.",
          );
        }
        const queued = yield* transaction("admin-reset-mfa", async (tx) => {
          await lockSuperadmins(tx);
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          const [target] = await tx
            .select({ id: user.id })
            .from(user)
            .where(eq(user.id, userId))
            .for("no key update");
          if (!target) return notFound("User");
          await deleteMfa(tx, userId);
          const ended = await deleteCredentials(tx, userId);
          await recordAudit(tx, {
            action: "user.mfa_reset",
            actorUserId: caller.principal.userId,
            targetType: "user",
            targetId: userId,
            metadata: ended,
            headers: caller.headers,
          });
          return EnvironmentSessions.queueRevocationsEverywhere(tx, {
            actorUserId: userId,
            ownMachines: true,
            reason: "user.mfa_reset",
          });
        });
        yield* streams.closeStreamsOf(userId);
        yield* sessions.deliver({
          queued,
          endedByUserId: caller.principal.userId,
          headers: caller.headers,
        });
      }, EnvironmentSessions.finishAfterHangup),
    });
  }),
);
