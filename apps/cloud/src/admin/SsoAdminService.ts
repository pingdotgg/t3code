import type {
  CabriCodeAdminSsoProvider,
  CabriCodeAdminSsoProviderCreateInput,
  CabriCodeAdminSsoProviderUpdateInput,
  CabriCodeSsoGroupMapping,
} from "@t3tools/contracts/cabricodeAdmin";
import type {
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeOrgId,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { asc, eq, inArray, sql } from "drizzle-orm";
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
import { samlProviders, ssoGroupMappings, ssoProviders } from "../persistence/schema.ts";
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

const toProvider = (
  row: typeof ssoProviders.$inferSelect,
  groupMappings: ReadonlyArray<CabriCodeSsoGroupMapping>,
): CabriCodeAdminSsoProvider => ({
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
  enforceSso: row.enforceSso,
  groupClaim: row.groupClaim,
  groupMappings,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const loadMappings = async (
  tx: CloudDb.CloudDatabase,
  providerIds: ReadonlyArray<string>,
): Promise<(providerId: string) => ReadonlyArray<CabriCodeSsoGroupMapping>> => {
  const rows = await tx
    .select({
      providerId: ssoGroupMappings.providerId,
      groupName: ssoGroupMappings.groupName,
      orgId: ssoGroupMappings.orgId,
      role: ssoGroupMappings.role,
    })
    .from(ssoGroupMappings)
    .where(inArray(ssoGroupMappings.providerId, [...providerIds]))
    .orderBy(asc(ssoGroupMappings.groupName), asc(ssoGroupMappings.orgId));
  const byProvider = Map.groupBy(rows, ({ providerId }) => providerId);
  return (providerId) =>
    (byProvider.get(providerId) ?? []).map(({ groupName, orgId, role }) => ({
      groupName,
      orgId: orgId as CabriCodeOrgId,
      role,
    }));
};

export const mapsTwice = (mappings: ReadonlyArray<CabriCodeSsoGroupMapping>) =>
  new Set(mappings.map(({ orgId, groupName }) => `${orgId} ${groupName}`)).size < mappings.length;
export const MAPPED_TWICE = "A group can be mapped to an organization only once.";

/**
 * Take it first, for the lock order in TRD.md. The answer refuses an org that does not exist or is
 * suspended, unless the provider named it before.
 */
export const lockNamedOrgs = async (
  tx: CloudDb.CloudDatabase,
  orgIds: ReadonlyArray<string | null | undefined>,
) => {
  const refusals: Array<readonly [string, Awaited<ReturnType<typeof lockActiveOrg>>]> = [];
  for (const orgId of [...new Set(orgIds)].filter((id) => id != null).sort()) {
    refusals.push([orgId, await lockActiveOrg(tx, orgId)]);
  }
  // One suspended since must not keep the other settings from being saved.
  return (before: ReadonlyArray<string | null> = []) =>
    refusals.find(([orgId, refused]) => refused && !before.includes(orgId))?.[1];
};

/** Makes these all the mappings the provider has. */
const replaceMappings = async (
  tx: CloudDb.CloudDatabase,
  providerId: string,
  mappings: ReadonlyArray<CabriCodeSsoGroupMapping>,
) => {
  await tx.delete(ssoGroupMappings).where(eq(ssoGroupMappings.providerId, providerId));
  if (mappings.length === 0) return;
  await tx.insert(ssoGroupMappings).values(mappings.map((row) => ({ ...row, providerId })));
};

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
        return yield* db.run("list-sso-providers", async (tx) => {
          const rows = await tx
            .select()
            .from(ssoProviders)
            .orderBy(asc(ssoProviders.displayName), asc(ssoProviders.providerId));
          const mappingsOf = await loadMappings(
            tx,
            rows.map(({ providerId }) => providerId),
          );
          return rows.map((row) => toProvider(row, mappingsOf(row.providerId)));
        });
      }),

      create: Effect.fn("SsoAdminService.create")(function* (caller, input) {
        yield* requireSuperadmin(caller);
        const { providerId, clientSecret, scopes = DEFAULT_SCOPES, autoProvisionOrgId } = input;
        const { groupMappings = [] } = input;
        if (mapsTwice(groupMappings)) return yield* invalid(MAPPED_TWICE);
        yield* Effect.tryPromise({
          try: () => discover(input.issuer, fetch),
          catch: (error) =>
            invalid(isDiscoveryError(error) ? error.detail : "The issuer could not be read."),
        });
        return yield* transaction("create-sso-provider", async (tx) => {
          const refusalOf = await lockNamedOrgs(tx, [
            autoProvisionOrgId,
            ...groupMappings.map(({ orgId }) => orgId),
          ]);
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          const refused = refusalOf();
          if (refused) return refused;
          const taken = await tx
            .select({ providerId: samlProviders.providerId })
            .from(samlProviders)
            .where(eq(samlProviders.providerId, providerId));
          if (taken.length > 0) return conflict("A SAML provider with this id exists already.");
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
              enforceSso: input.enforceSso ?? false,
              groupClaim: input.groupClaim ?? "groups",
              createdByUserId: caller.principal.userId,
            })
            .onConflictDoNothing()
            .returning();
          if (!created) return conflict("A provider with this id exists already.");
          await replaceMappings(tx, providerId, groupMappings);
          // A sign-in that was under way while an earlier provider was deleted may have left one.
          await unlinkAccounts(tx, providerId);
          await audit(tx, caller, "created", providerId, {
            issuer: input.issuer,
            enabled: created.enabled,
            enforceSso: created.enforceSso,
            groupMappings,
            clientSecretChanged: true,
          });
          return toProvider(created, (await loadMappings(tx, [providerId]))(providerId));
        });
      }),

      update: Effect.fn("SsoAdminService.update")(function* (caller, providerId, input) {
        yield* requireSuperadmin(caller);
        const { clientSecret, autoProvisionOrgId, groupMappings, ...settings } = input;
        const changed = Object.entries(input).flatMap(([name, value]) =>
          value === undefined || name === "clientSecret" ? [] : [name],
        );
        if (changed.length === 0 && clientSecret === undefined) {
          return yield* invalid("There is nothing to change.");
        }
        if (groupMappings && mapsTwice(groupMappings)) return yield* invalid(MAPPED_TWICE);
        return yield* transaction("update-sso-provider", async (tx) => {
          const refusalOf = await lockNamedOrgs(tx, [
            autoProvisionOrgId,
            ...(groupMappings ?? []).map(({ orgId }) => orgId),
          ]);
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          const [current] = await tx
            .select({ autoProvisionOrgId: ssoProviders.autoProvisionOrgId })
            .from(ssoProviders)
            .where(eq(ssoProviders.providerId, providerId))
            .for("update");
          if (!current) return notFound("Provider");
          const before = (await loadMappings(tx, [providerId]))(providerId);
          const refused = refusalOf([
            current.autoProvisionOrgId,
            ...before.map(({ orgId }) => orgId),
          ]);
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
          if (groupMappings) await replaceMappings(tx, providerId, groupMappings);
          await audit(tx, caller, "updated", providerId, {
            changed,
            clientSecretChanged: clientSecret !== undefined,
            ...(settings.enforceSso !== undefined && { enforceSso: settings.enforceSso }),
            ...(groupMappings && { groupMappings }),
          });
          return toProvider(updated!, (await loadMappings(tx, [providerId]))(providerId));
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
