// oxlint-disable effecttsgo/node-builtin-import -- makes ids inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import type {
  CabriCodeAccountProviderCredential,
  CabriCodeAccountProviderCredentialUpsertInput,
  CabriCodeNotFoundError,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, eq, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import type { AccountCaller } from "../account/AccountService.ts";
import { conflict, invalid, makeTransaction, notFound } from "../admin/guards.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { user } from "../persistence/auth-schema.ts";
import { accountProviderCredentials } from "../persistence/schema.ts";
import { recordAudit } from "./audit.ts";
import { decryptSecretWithFallback, encryptSecret } from "./secretCrypto.ts";

const MAX_CREDENTIALS = 32;

/** Names that change how a shell, linker, runtime, or sandbox runs rather than naming an API key. */
const REFUSED_ENV_VAR =
  /^(?:PATH|HOME|USER|SHELL|ENV|IFS|BASH_ENV|BASH_FUNC.*|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|PS4|LD_.*|DYLD_.*|GCONV_PATH|DOCKER_.*|NODE_(?:OPTIONS|PATH|EXTRA_CA_CERTS|TLS_REJECT_UNAUTHORIZED)|PYTHON(?:PATH|HOME|STARTUP)|PERL5?(?:OPT|LIB)|RUBY(?:OPT|LIB)|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|GIT_(?:SSH|SSH_COMMAND|ASKPASS|EXEC_PATH|EXTERNAL_DIFF|CONFIG.*)|CABRICODE_SANDBOX_.*|BETTER_AUTH_.*)$/;

/** Bound to its row: a secret copied to another person's row does not decrypt. */
export const providerCredentialUse = (id: string) => ({
  purpose: "cabricode-account-provider-credential",
  rowId: id,
});

/** Keys of AI providers that people keep in their account. No answer ever holds one. */
export class AccountProviderCredentials extends Context.Service<
  AccountProviderCredentials,
  {
    readonly list: (
      caller: AccountCaller,
    ) => Effect.Effect<ReadonlyArray<CabriCodeAccountProviderCredential>, CloudDb.CloudDbError>;
    /** Replaces the caller's credential of the same environment variable. */
    readonly save: (
      caller: AccountCaller,
      input: CabriCodeAccountProviderCredentialUpsertInput,
    ) => Effect.Effect<
      CabriCodeAccountProviderCredential,
      CabriCodeValidationError | CloudDb.CloudDbError
    >;
    /** Someone else's is not found. */
    readonly delete: (
      caller: AccountCaller,
      credentialId: string,
    ) => Effect.Effect<void, CabriCodeNotFoundError | CloudDb.CloudDbError>;
  }
>()("@cabricode/cloud/auth/AccountProviderCredentials") {}

type Row = typeof accountProviderCredentials.$inferSelect;

const toCredential = (row: Row): CabriCodeAccountProviderCredential => ({
  id: row.id,
  provider: row.provider,
  label: row.label,
  envVarName: row.envVarName,
  secretHint: row.secretHint,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const hintOf = (secret: Redacted.Redacted<string>) => {
  const characters = Array.from(Redacted.value(secret));
  return characters.length < 8 ? "••••" : `…${characters.slice(-4).join("")}`;
};

/**
 * The person's own keys in plain text, by environment variable, for the provisioner of a sandbox
 * that they launch. Undefined when there are none.
 */
export const readProviderEnv = async (
  tx: CloudDb.CloudDatabase,
  { authSecret, previousAuthSecrets }: CloudConfig.AuthSecrets,
  userId: string,
) => {
  const rows = await tx
    .select()
    .from(accountProviderCredentials)
    .where(eq(accountProviderCredentials.userId, userId));
  const env: Record<string, string> = {};
  for (const { id, envVarName, secretEncrypted } of rows) {
    try {
      env[envVarName] = decryptSecretWithFallback(
        authSecret,
        previousAuthSecrets,
        providerCredentialUse(id),
        secretEncrypted,
      ).plaintext;
    } catch {
      return conflict(`Your provider credential ${envVarName} cannot be read. Save it again.`);
    }
  }
  return rows.length === 0 ? undefined : env;
};

export const layer = Layer.effect(
  AccountProviderCredentials,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const { authSecret } = yield* CloudConfig.CloudConfig;
    const transaction = makeTransaction(db);

    const audit = (
      tx: CloudDb.CloudDatabase,
      { userId, headers }: AccountCaller,
      action: "saved" | "deleted",
      { id, provider, envVarName }: Row,
    ) =>
      recordAudit(tx, {
        action: `account.provider_credential_${action}`,
        actorUserId: userId,
        targetType: "account_provider_credential",
        targetId: id,
        metadata: { provider, envVarName },
        headers,
      });

    return AccountProviderCredentials.of({
      list: Effect.fn("AccountProviderCredentials.list")(function* ({ userId }) {
        const rows = yield* db.run("list-provider-credentials", (tx) =>
          tx
            .select()
            .from(accountProviderCredentials)
            .where(eq(accountProviderCredentials.userId, userId))
            .orderBy(asc(accountProviderCredentials.envVarName)),
        );
        return rows.map(toCredential);
      }),

      save: Effect.fn("AccountProviderCredentials.save")(function* (caller, input) {
        const { provider, label, envVarName, secret } = input;
        if (REFUSED_ENV_VAR.test(envVarName)) {
          return yield* invalid(`${envVarName} is reserved and cannot be used for a provider key.`);
        }
        if (/[\r\n\0]/.test(Redacted.value(secret))) {
          return yield* invalid("Provider secrets must be a single line.");
        }
        return yield* transaction("save-provider-credential", async (tx) => {
          // One at a time for each person, or two could both take the last free place.
          await tx
            .select({ id: user.id })
            .from(user)
            .where(eq(user.id, caller.userId))
            .for("no key update");
          const held = await tx
            .select({
              id: accountProviderCredentials.id,
              envVarName: accountProviderCredentials.envVarName,
            })
            .from(accountProviderCredentials)
            .where(eq(accountProviderCredentials.userId, caller.userId));
          const existing = held.find((credential) => credential.envVarName === envVarName);
          if (!existing && held.length >= MAX_CREDENTIALS) {
            return invalid(
              `An account holds at most ${MAX_CREDENTIALS} provider credentials. Delete one first.`,
            );
          }
          const id = existing?.id ?? NodeCrypto.randomUUID();
          const values = {
            provider,
            label,
            secretEncrypted: encryptSecret(authSecret, providerCredentialUse(id), secret),
            secretHint: hintOf(secret),
          };
          const [row] = await tx
            .insert(accountProviderCredentials)
            .values({ id, userId: caller.userId, envVarName, ...values })
            .onConflictDoUpdate({
              target: accountProviderCredentials.id,
              set: { ...values, updatedAt: sql`now()` },
            })
            .returning();
          await audit(tx, caller, "saved", row!);
          return toCredential(row!);
        });
      }),

      delete: Effect.fn("AccountProviderCredentials.delete")(function* (caller, credentialId) {
        yield* transaction("delete-provider-credential", async (tx) => {
          const [row] = await tx
            .delete(accountProviderCredentials)
            .where(
              and(
                eq(accountProviderCredentials.id, credentialId),
                eq(accountProviderCredentials.userId, caller.userId),
              ),
            )
            .returning();
          if (!row) return notFound("Provider credential");
          await audit(tx, caller, "deleted", row);
          return undefined;
        });
      }),
    });
  }),
);
