import type {
  CabriCodeAdminSsoProvider,
  CabriCodeAdminSsoProviderCreateInput,
  CabriCodeAdminSsoProviderUpdateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import type {
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeOrgId,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { asc, eq, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { recordAudit } from "../auth/audit.ts";
import { discover, DiscoveryError } from "../auth/sso.ts";
import { encryptClientSecret } from "../auth/ssoCrypto.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { account } from "../persistence/auth-schema.ts";
import { ssoProviders } from "../persistence/schema.ts";
import {
  type AdminCaller,
  conflict,
  invalid,
  isForbidden,
  lockActiveOrg,
  lockSuperadmin,
  makeTransaction,
  notFound,
  requireSuperadmin,
} from "./guards.ts";

const DEFAULT_SCOPES = ["openid", "email", "profile"];

type ReadError = CabriCodeForbiddenError | CloudDb.CloudDbError;
type WriteError =
  | ReadError
  | CabriCodeNotFoundError
  | CabriCodeConflictError
  | CabriCodeValidationError;

/** Reads the discovery document of a new provider. Tests replace it to stay off the network. */
export class DiscoveryFetch extends Context.Reference<typeof globalThis.fetch>(
  "@cabricode/cloud/admin/SsoAdminService/DiscoveryFetch",
  { defaultValue: () => globalThis.fetch },
) {}

/** The instance's single sign-on providers. Superadmin only; never returns a client secret. */
export class SsoAdminService extends Context.Service<
  SsoAdminService,
  {
    readonly list: (
      caller: AdminCaller,
    ) => Effect.Effect<ReadonlyArray<CabriCodeAdminSsoProvider>, ReadError>;
    readonly create: (
      caller: AdminCaller,
      input: CabriCodeAdminSsoProviderCreateInput,
    ) => Effect.Effect<CabriCodeAdminSsoProvider, WriteError>;
    readonly update: (
      caller: AdminCaller,
      providerId: string,
      input: CabriCodeAdminSsoProviderUpdateInput,
    ) => Effect.Effect<CabriCodeAdminSsoProvider, WriteError>;
    /** Also unlinks it from every account, so a later provider of this id opens none of them. */
    readonly delete: (caller: AdminCaller, providerId: string) => Effect.Effect<void, WriteError>;
  }
>()("@cabricode/cloud/admin/SsoAdminService") {}

const toProvider = (row: typeof ssoProviders.$inferSelect): CabriCodeAdminSsoProvider => ({
  providerId: row.providerId,
  kind: row.kind,
  displayName: row.displayName,
  issuer: row.issuer,
  clientId: row.clientId,
  hasClientSecret: row.clientSecretEncrypted !== "",
  scopes: row.scopes,
  domains: row.domains,
  trustEmailClaim: row.trustEmailClaim,
  autoProvisionOrgId: row.autoProvisionOrgId as CabriCodeOrgId | null,
  defaultRole: row.defaultRole,
  enabled: row.enabled,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const isDiscoveryError = Schema.is(DiscoveryError);

export const layer = Layer.effect(
  SsoAdminService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const { authSecret } = yield* CloudConfig.CloudConfig;
    const fetch = yield* DiscoveryFetch;
    const transaction = makeTransaction(db);

    const audit = (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      action: "created" | "updated" | "deleted",
      providerId: string,
      metadata: Readonly<Record<string, unknown>> = {},
    ) =>
      recordAudit(tx, {
        action: `sso_provider.${action}`,
        actorUserId: caller.principal.userId,
        targetType: "sso_provider",
        targetId: providerId,
        metadata,
        headers: caller.headers,
      });
    const unlinkAccounts = (tx: CloudDb.CloudDatabase, providerId: string) =>
      tx.delete(account).where(eq(account.providerId, providerId)).returning({ id: account.id });

    return SsoAdminService.of({
      list: Effect.fn("SsoAdminService.list")(function* (caller) {
        yield* requireSuperadmin(caller);
        const rows = yield* db.run("list-sso-providers", (tx) =>
          tx
            .select()
            .from(ssoProviders)
            .orderBy(asc(ssoProviders.displayName), asc(ssoProviders.providerId)),
        );
        return rows.map(toProvider);
      }),

      create: Effect.fn("SsoAdminService.create")(function* (caller, input) {
        yield* requireSuperadmin(caller);
        const { providerId, clientSecret, scopes = DEFAULT_SCOPES, autoProvisionOrgId } = input;
        yield* Effect.tryPromise({
          try: () => discover(input.issuer, fetch),
          catch: (error) =>
            invalid(isDiscoveryError(error) ? error.detail : "The issuer could not be read."),
        });
        return yield* transaction("create-sso-provider", async (tx) => {
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          const refused = autoProvisionOrgId && (await lockActiveOrg(tx, autoProvisionOrgId));
          if (refused) return refused;
          const [created] = await tx
            .insert(ssoProviders)
            .values({
              providerId,
              kind: input.kind ?? "oidc",
              displayName: input.displayName,
              issuer: input.issuer,
              clientId: input.clientId,
              clientSecretEncrypted: encryptClientSecret(authSecret, providerId, clientSecret),
              scopes,
              domains: input.domains,
              trustEmailClaim: input.trustEmailClaim ?? false,
              autoProvisionOrgId: autoProvisionOrgId ?? null,
              defaultRole: input.defaultRole ?? "member",
              enabled: input.enabled ?? false,
              createdByUserId: caller.principal.userId,
            })
            .onConflictDoNothing()
            .returning();
          if (!created) return conflict("A provider with this id exists already.");
          // A sign-in that was under way while an earlier provider was deleted may have left one.
          await unlinkAccounts(tx, providerId);
          await audit(tx, caller, "created", providerId, {
            issuer: input.issuer,
            enabled: created.enabled,
            clientSecretChanged: true,
          });
          return toProvider(created);
        });
      }),

      update: Effect.fn("SsoAdminService.update")(function* (caller, providerId, input) {
        yield* requireSuperadmin(caller);
        const { clientSecret, autoProvisionOrgId, ...settings } = input;
        const changed = Object.entries(input).flatMap(([name, value]) =>
          value === undefined || name === "clientSecret" ? [] : [name],
        );
        if (changed.length === 0 && clientSecret === undefined) {
          return yield* invalid("There is nothing to change.");
        }
        return yield* transaction("update-sso-provider", async (tx) => {
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          const [current] = await tx
            .select({ autoProvisionOrgId: ssoProviders.autoProvisionOrgId })
            .from(ssoProviders)
            .where(eq(ssoProviders.providerId, providerId))
            .for("update");
          if (!current) return notFound("Provider");
          const refused =
            autoProvisionOrgId &&
            // One suspended since must not keep the other settings from being saved.
            autoProvisionOrgId !== current.autoProvisionOrgId &&
            (await lockActiveOrg(tx, autoProvisionOrgId));
          if (refused) return refused;
          const [updated] = await tx
            .update(ssoProviders)
            .set({
              ...settings,
              ...(autoProvisionOrgId !== undefined && { autoProvisionOrgId }),
              ...(clientSecret && {
                clientSecretEncrypted: encryptClientSecret(authSecret, providerId, clientSecret),
              }),
              // Sign-ins notice a change by this, so it must never repeat.
              updatedAt: sql`greatest(now(), ${ssoProviders.updatedAt} + interval '1 millisecond')`,
            })
            .where(eq(ssoProviders.providerId, providerId))
            .returning();
          await audit(tx, caller, "updated", providerId, {
            changed,
            clientSecretChanged: clientSecret !== undefined,
          });
          return toProvider(updated!);
        });
      }),

      delete: Effect.fn("SsoAdminService.delete")(function* (caller, providerId) {
        yield* requireSuperadmin(caller);
        yield* transaction("delete-sso-provider", async (tx) => {
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          const deleted = await tx
            .delete(ssoProviders)
            .where(eq(ssoProviders.providerId, providerId))
            .returning({ providerId: ssoProviders.providerId });
          if (deleted.length === 0) return notFound("Provider");
          const unlinked = await unlinkAccounts(tx, providerId);
          await audit(tx, caller, "deleted", providerId, { unlinkedAccounts: unlinked.length });
          return undefined;
        });
      }),
    });
  }),
);
