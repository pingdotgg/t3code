import { eq, isNotNull, or } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { lockSuperadmins } from "./admin/guards.ts";
import { webhookSecretUse } from "./admin/WebhookService.ts";
import { providerCredentialUse } from "./auth/AccountProviderCredentials.ts";
import { decryptAuthDataWithFallback, encryptAuthData } from "./auth/authDataCrypto.ts";
import { totpSecretOf } from "./auth/mfa.ts";
import { lockMintKeys } from "./auth/mintKeys.ts";
import { decryptSecretWithFallback, encryptSecret, type SecretUse } from "./auth/secretCrypto.ts";
import { clientSecretUse } from "./auth/ssoCrypto.ts";
import * as CloudConfig from "./config.ts";
import * as CloudDb from "./db.ts";
import { chatOpsSecretUse } from "./issues/ChatOps.ts";
import { account, jwks } from "./persistence/auth-schema.ts";
import {
  accountProviderCredentials,
  chatOpsEndpoints,
  mintKeys,
  orgPolicyKeys,
  sandboxTemplates,
  ssoProviders,
  userMfa,
  webhooks,
} from "./persistence/schema.ts";
import { policyKeyUse } from "./policy/policyKeys.ts";
import { templateSecretUse } from "./sandboxes/SandboxDriver.ts";

/** Names the row and nothing of what is in it. */
class UnreadableSecretError extends Schema.TaggedError<UnreadableSecretError>()(
  "UnreadableSecretError",
  { table: Schema.String, row: Schema.String },
) {
  override get message(): string {
    return `Neither BETTER_AUTH_SECRET nor BETTER_AUTH_PREVIOUS_SECRETS reads row '${this.row}' of ${this.table}.`;
  }
}
const isUnreadable = Schema.is(UnreadableSecretError);

export class ReencryptionError extends Schema.TaggedError<ReencryptionError>()(
  "ReencryptionError",
  { detail: Schema.String },
) {
  override get message(): string {
    return `Nothing was changed. ${this.detail}`;
  }
}

export interface TableCount {
  /** Stored secrets. A linked account may hold two. */
  readonly total: number;
  readonly reencrypted: number;
}

interface Stored {
  readonly row: string;
  readonly encrypted: string;
  readonly write: (encrypted: string) => PromiseLike<unknown>;
}

const reencryptAll = async (tx: CloudDb.CloudDatabase, secrets: CloudConfig.AuthSecrets) => {
  const { authSecret, previousAuthSecrets } = secrets;
  const move = async (
    table: string,
    stored: ReadonlyArray<Stored>,
    reencrypt: (entry: Stored) => Promise<string | null>,
  ): Promise<TableCount> => {
    let reencrypted = 0;
    for (const entry of stored) {
      const next = await reencrypt(entry).catch(() => {
        throw new UnreadableSecretError({ table, row: entry.row });
      });
      if (next === null) continue;
      await entry.write(next);
      reencrypted += 1;
    }
    return { total: stored.length, reencrypted };
  };
  const ours = (useOf: (row: string) => SecretUse) => async (entry: Stored) => {
    const use = useOf(entry.row);
    const { plaintext, usedFallback } = decryptSecretWithFallback(
      authSecret,
      previousAuthSecrets,
      use,
      entry.encrypted,
    );
    return usedFallback ? encryptSecret(authSecret, use, Redacted.make(plaintext)) : null;
  };
  const betterAuths = async ({ encrypted }: Stored) => {
    const { plaintext, usedFallback } = await decryptAuthDataWithFallback(
      authSecret,
      previousAuthSecrets,
      encrypted,
    );
    return usedFallback ? encryptAuthData(authSecret, Redacted.make(plaintext)) : null;
  };

  // Deleting an account takes the first too, and would lock some of these rows in another order.
  await lockSuperadmins(tx);
  await lockMintKeys(tx);
  // Weaker than an update of the key, or whoever queues a delivery for a webhook would wait.
  const LOCK = "no key update";
  const providers = await tx
    .select({ row: ssoProviders.providerId, encrypted: ssoProviders.clientSecretEncrypted })
    .from(ssoProviders)
    .orderBy(ssoProviders.providerId)
    .for(LOCK);
  const accounts = await tx
    .select({
      row: account.id,
      accessToken: account.accessToken,
      refreshToken: account.refreshToken,
      updatedAt: account.updatedAt,
    })
    .from(account)
    .where(or(isNotNull(account.accessToken), isNotNull(account.refreshToken)))
    .orderBy(account.id)
    .for(LOCK);
  const factors = await tx
    .select({ row: userMfa.userId, encrypted: userMfa.secretEncrypted })
    .from(userMfa)
    .orderBy(userMfa.userId)
    .for(LOCK);
  const providerCredentials = await tx
    .select({
      row: accountProviderCredentials.id,
      encrypted: accountProviderCredentials.secretEncrypted,
    })
    .from(accountProviderCredentials)
    .orderBy(accountProviderCredentials.id)
    .for(LOCK);
  const signingKeys = await tx
    .select({ row: jwks.id, privateKey: jwks.privateKey })
    .from(jwks)
    .orderBy(jwks.id)
    .for(LOCK);
  const minting = await tx
    .select({ row: mintKeys.keyId, encrypted: mintKeys.privateKeyEncrypted })
    .from(mintKeys)
    .orderBy(mintKeys.keyId)
    .for(LOCK);
  const policyKeys = await tx
    .select({ row: orgPolicyKeys.id, encrypted: orgPolicyKeys.privateKeyEncrypted })
    .from(orgPolicyKeys)
    .orderBy(orgPolicyKeys.id)
    .for(LOCK);
  const templates = await tx
    .select({ row: sandboxTemplates.id, encrypted: sandboxTemplates.secretEncrypted })
    .from(sandboxTemplates)
    .orderBy(sandboxTemplates.id)
    .for(LOCK);
  const endpoints = await tx
    .select({ row: chatOpsEndpoints.id, encrypted: chatOpsEndpoints.secretEncrypted })
    .from(chatOpsEndpoints)
    .orderBy(chatOpsEndpoints.id)
    .for(LOCK);
  const hooks = await tx
    .select({ row: webhooks.id, encrypted: webhooks.secretEncrypted })
    .from(webhooks)
    .orderBy(webhooks.id)
    .for(LOCK);

  return {
    cabricode_sso_providers: await move(
      "cabricode_sso_providers",
      providers.map((stored) => ({
        ...stored,
        write: (clientSecretEncrypted) =>
          tx
            .update(ssoProviders)
            .set({ clientSecretEncrypted })
            .where(eq(ssoProviders.providerId, stored.row)),
      })),
      ours(clientSecretUse),
    ),
    account: await move(
      "account",
      accounts.flatMap(({ row, updatedAt, ...tokens }) =>
        (["accessToken", "refreshToken"] as const).flatMap((column) => {
          const encrypted = tokens[column];
          if (!encrypted) return [];
          return [
            {
              row,
              encrypted,
              write: (next: string) =>
                tx
                  .update(account)
                  .set({ [column]: next, updatedAt })
                  .where(eq(account.id, row)),
            },
          ];
        }),
      ),
      betterAuths,
    ),
    cabricode_user_mfa: await move(
      "cabricode_user_mfa",
      factors.map((stored) => ({
        ...stored,
        write: (secretEncrypted) =>
          tx.update(userMfa).set({ secretEncrypted }).where(eq(userMfa.userId, stored.row)),
      })),
      ours(totpSecretOf),
    ),
    cabricode_account_provider_credentials: await move(
      "cabricode_account_provider_credentials",
      providerCredentials.map((stored) => ({
        ...stored,
        write: (secretEncrypted) =>
          tx
            .update(accountProviderCredentials)
            .set({ secretEncrypted })
            .where(eq(accountProviderCredentials.id, stored.row)),
      })),
      ours(providerCredentialUse),
    ),
    // Better Auth keeps these as JSON strings.
    jwks: await move(
      "jwks",
      signingKeys.map(({ row, privateKey }) => ({
        row,
        encrypted: privateKey,
        write: (next) => tx.update(jwks).set({ privateKey: next }).where(eq(jwks.id, row)),
      })),
      async (entry) => {
        const next = await betterAuths({ ...entry, encrypted: JSON.parse(entry.encrypted) });
        return next === null ? null : JSON.stringify(next);
      },
    ),
    cabricode_mint_keys: await move(
      "cabricode_mint_keys",
      minting.map((stored) => ({
        ...stored,
        write: (privateKeyEncrypted) =>
          tx.update(mintKeys).set({ privateKeyEncrypted }).where(eq(mintKeys.keyId, stored.row)),
      })),
      betterAuths,
    ),
    cabricode_org_policy_keys: await move(
      "cabricode_org_policy_keys",
      policyKeys.map((stored) => ({
        ...stored,
        write: (privateKeyEncrypted) =>
          tx
            .update(orgPolicyKeys)
            .set({ privateKeyEncrypted })
            .where(eq(orgPolicyKeys.id, stored.row)),
      })),
      ours(policyKeyUse),
    ),
    cabricode_sandbox_templates: await move(
      "cabricode_sandbox_templates",
      templates.map((stored) => ({
        ...stored,
        write: (secretEncrypted) =>
          tx
            .update(sandboxTemplates)
            .set({ secretEncrypted })
            .where(eq(sandboxTemplates.id, stored.row)),
      })),
      ours(templateSecretUse),
    ),
    cabricode_chatops_endpoints: await move(
      "cabricode_chatops_endpoints",
      endpoints.map((stored) => ({
        ...stored,
        write: (secretEncrypted) =>
          tx
            .update(chatOpsEndpoints)
            .set({ secretEncrypted })
            .where(eq(chatOpsEndpoints.id, stored.row)),
      })),
      ours(chatOpsSecretUse),
    ),
    cabricode_webhooks: await move(
      "cabricode_webhooks",
      hooks.map((stored) => ({
        ...stored,
        write: (secretEncrypted) =>
          tx.update(webhooks).set({ secretEncrypted }).where(eq(webhooks.id, stored.row)),
      })),
      ours(webhookSecretUse),
    ),
  };
};

/**
 * Moves every stored secret to the current `BETTER_AUTH_SECRET`, all or none. What it reads already
 * stays as it is, so running this again changes nothing. Says how many there are, by table.
 */
export const reencryptSecrets = Effect.gen(function* () {
  const db = yield* CloudDb.CloudDb;
  const config = yield* CloudConfig.CloudConfig;
  return yield* db
    .transaction("reencrypt-secrets", (tx) => reencryptAll(tx, config))
    .pipe(
      // The driver's own error quotes what the query was sent, so it goes nowhere.
      Effect.mapError(
        ({ cause }) =>
          new ReencryptionError({
            detail: isUnreadable(cause) ? cause.message : "The database refused a query.",
          }),
      ),
    );
});
