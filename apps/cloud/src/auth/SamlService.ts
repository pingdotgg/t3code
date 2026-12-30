import type {
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeOrgId,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import type { CabriCodeSsoGroupMapping } from "@t3tools/contracts/cabricodeAdmin";
import {
  type CabriCodeAdminSamlProvider,
  type CabriCodeAdminSamlProviderCreateInput,
  type CabriCodeAdminSamlProviderUpdateInput,
  cabricodeSamlAddresses,
} from "@t3tools/contracts/cabricodeSignIn";
import { asc, eq, sql } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  type AdminCaller,
  conflict,
  invalid,
  isForbidden,
  lockSuperadmin,
  makeTransaction,
  notFound,
  requireSuperadmin,
} from "../admin/guards.ts";
import { lockNamedOrgs, MAPPED_TWICE, mapsTwice } from "../admin/SsoAdminService.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { account } from "../persistence/auth-schema.ts";
import { samlGroupMappings, samlProviders, ssoProviders } from "../persistence/schema.ts";
import { recordAudit } from "./audit.ts";
import { buildMetadata, readCertificate, SamlError } from "./saml.ts";
import { samlAccountProvider } from "./sso.ts";

type ReadError = CabriCodeForbiddenError | CloudDb.CloudDbError;
type WriteError =
  | ReadError
  | CabriCodeNotFoundError
  | CabriCodeConflictError
  | CabriCodeValidationError;

/** The instance's SAML 2.0 identity providers. Superadmin only, except for the metadata. */
export class SamlService extends Context.Service<
  SamlService,
  {
    /** What an identity provider reads to know this service. */
    readonly metadata: (
      providerId: string,
    ) => Effect.Effect<string, CabriCodeNotFoundError | CloudDb.CloudDbError>;
    readonly list: (
      caller: AdminCaller,
    ) => Effect.Effect<ReadonlyArray<CabriCodeAdminSamlProvider>, ReadError>;
    readonly create: (
      caller: AdminCaller,
      input: CabriCodeAdminSamlProviderCreateInput,
    ) => Effect.Effect<CabriCodeAdminSamlProvider, WriteError>;
    readonly update: (
      caller: AdminCaller,
      providerId: string,
      input: CabriCodeAdminSamlProviderUpdateInput,
    ) => Effect.Effect<CabriCodeAdminSamlProvider, WriteError>;
    /** Also unlinks it from every account, so a later provider of this id opens none of them. */
    readonly delete: (caller: AdminCaller, providerId: string) => Effect.Effect<void, WriteError>;
  }
>()("@cabricode/cloud/auth/SamlService") {}

const toProvider = (
  row: typeof samlProviders.$inferSelect,
  groupMappings: ReadonlyArray<CabriCodeSsoGroupMapping>,
): CabriCodeAdminSamlProvider => ({
  providerId: row.providerId,
  displayName: row.displayName,
  entityId: row.entityId,
  ssoUrl: row.ssoUrl,
  certificatePem: row.certificatePem,
  certificateExpiresAt: readCertificate(row.certificatePem).validToDate.toISOString(),
  domains: row.domains,
  groupAttribute: row.groupAttribute,
  autoProvisionOrgId: row.autoProvisionOrgId as CabriCodeOrgId | null,
  defaultRole: row.defaultRole,
  enforceSso: row.enforceSso,
  enabled: row.enabled,
  groupMappings,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const loadMappings = async (tx: CloudDb.CloudDatabase, providerId?: string) => {
  const rows = await tx
    .select({
      providerId: samlGroupMappings.providerId,
      groupName: samlGroupMappings.groupName,
      orgId: samlGroupMappings.orgId,
      role: samlGroupMappings.role,
    })
    .from(samlGroupMappings)
    .where(providerId === undefined ? undefined : eq(samlGroupMappings.providerId, providerId))
    .orderBy(asc(samlGroupMappings.groupName), asc(samlGroupMappings.orgId));
  const byProvider = Map.groupBy(rows, (row) => row.providerId);
  return (id: string): ReadonlyArray<CabriCodeSsoGroupMapping> =>
    (byProvider.get(id) ?? []).map(({ groupName, orgId, role }) => ({
      groupName,
      orgId: orgId as CabriCodeOrgId,
      role,
    }));
};

const replaceMappings = async (
  tx: CloudDb.CloudDatabase,
  providerId: string,
  mappings: ReadonlyArray<CabriCodeSsoGroupMapping>,
) => {
  await tx.delete(samlGroupMappings).where(eq(samlGroupMappings.providerId, providerId));
  if (mappings.length === 0) return;
  await tx.insert(samlGroupMappings).values(mappings.map((row) => ({ ...row, providerId })));
};

const isSamlError = Schema.is(SamlError);

/**
 * The certificate in the one form it is stored in. An expired one is refused only here: it is pinned,
 * so its date says nothing about who signed, and sign-ins must not end by themselves one night.
 */
const checkCertificate = Effect.fnUntraced(function* (pem: string) {
  const certificate = yield* Effect.try({
    try: () => readCertificate(pem),
    catch: (error) =>
      invalid(isSamlError(error) ? error.detail : "The certificate could not be read."),
  });
  if (certificate.validToDate.getTime() <= (yield* Clock.currentTimeMillis)) {
    return yield* invalid("The certificate has expired.");
  }
  return certificate.toString();
});

export const layer = Layer.effect(
  SamlService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const { publicOrigin } = yield* CloudConfig.CloudConfig;
    const transaction = makeTransaction(db);

    const audit = (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      action: "created" | "updated" | "deleted",
      providerId: string,
      metadata: Readonly<Record<string, unknown>>,
    ) =>
      recordAudit(tx, {
        action: `saml_provider.${action}`,
        actorUserId: caller.principal.userId,
        targetType: "saml_provider",
        targetId: providerId,
        metadata,
        headers: caller.headers,
      });
    const unlinkAccounts = (tx: CloudDb.CloudDatabase, providerId: string) =>
      tx
        .delete(account)
        .where(eq(account.providerId, samlAccountProvider(providerId)))
        .returning({ id: account.id });

    return SamlService.of({
      metadata: Effect.fn("SamlService.metadata")(function* (providerId) {
        const rows = yield* db.run("find-saml-provider", (tx) =>
          tx
            .select({ providerId: samlProviders.providerId })
            .from(samlProviders)
            .where(eq(samlProviders.providerId, providerId)),
        );
        if (rows.length === 0) return yield* notFound("Provider");
        return buildMetadata(cabricodeSamlAddresses(publicOrigin, providerId));
      }),

      list: Effect.fn("SamlService.list")(function* (caller) {
        yield* requireSuperadmin(caller);
        return yield* db.run("list-saml-providers", async (tx) => {
          const rows = await tx
            .select()
            .from(samlProviders)
            .orderBy(asc(samlProviders.displayName), asc(samlProviders.providerId));
          const mappingsOf = await loadMappings(tx);
          return rows.map((row) => toProvider(row, mappingsOf(row.providerId)));
        });
      }),

      create: Effect.fn("SamlService.create")(function* (caller, input) {
        yield* requireSuperadmin(caller);
        const { providerId, entityId, autoProvisionOrgId, groupMappings = [] } = input;
        if (mapsTwice(groupMappings)) return yield* invalid(MAPPED_TWICE);
        const certificatePem = yield* checkCertificate(input.certificatePem);
        return yield* transaction("create-saml-provider", async (tx) => {
          const refusalOf = await lockNamedOrgs(tx, [
            autoProvisionOrgId,
            ...groupMappings.map(({ orgId }) => orgId),
          ]);
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          const refused = refusalOf();
          if (refused) return refused;
          const taken = await tx
            .select({ providerId: ssoProviders.providerId })
            .from(ssoProviders)
            .where(eq(ssoProviders.providerId, providerId));
          if (taken.length > 0) {
            return conflict("An OpenID Connect provider with this id exists already.");
          }
          const [created] = await tx
            .insert(samlProviders)
            .values({
              providerId,
              entityId,
              displayName: input.displayName,
              ssoUrl: input.ssoUrl,
              certificatePem,
              domains: input.domains,
              groupAttribute: input.groupAttribute ?? null,
              autoProvisionOrgId: autoProvisionOrgId ?? null,
              defaultRole: input.defaultRole ?? "member",
              enforceSso: input.enforceSso ?? false,
              enabled: input.enabled ?? false,
              createdByUserId: caller.principal.userId,
            })
            .onConflictDoNothing()
            .returning();
          if (!created) return conflict("A provider with this id exists already.");
          await replaceMappings(tx, providerId, groupMappings);
          // A sign-in that was under way while an earlier provider was deleted may have left one.
          await unlinkAccounts(tx, providerId);
          await audit(tx, caller, "created", providerId, {
            entityId,
            enabled: created.enabled,
            enforceSso: created.enforceSso,
            groupMappings,
          });
          return toProvider(created, (await loadMappings(tx, providerId))(providerId));
        });
      }),

      update: Effect.fn("SamlService.update")(function* (caller, providerId, input) {
        yield* requireSuperadmin(caller);
        const { groupMappings, ...settings } = input;
        const changed = Object.entries(input).flatMap(([name, value]) =>
          value === undefined ? [] : [name],
        );
        if (changed.length === 0) return yield* invalid("There is nothing to change.");
        if (groupMappings && mapsTwice(groupMappings)) return yield* invalid(MAPPED_TWICE);
        const certificatePem =
          input.certificatePem === undefined
            ? undefined
            : yield* checkCertificate(input.certificatePem);
        return yield* transaction("update-saml-provider", async (tx) => {
          const refusalOf = await lockNamedOrgs(tx, [
            input.autoProvisionOrgId,
            ...(groupMappings ?? []).map(({ orgId }) => orgId),
          ]);
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          const [current] = await tx
            .select({ autoProvisionOrgId: samlProviders.autoProvisionOrgId })
            .from(samlProviders)
            .where(eq(samlProviders.providerId, providerId))
            .for("update");
          if (!current) return notFound("Provider");
          const before = (await loadMappings(tx, providerId))(providerId);
          const refused = refusalOf([
            current.autoProvisionOrgId,
            ...before.map(({ orgId }) => orgId),
          ]);
          if (refused) return refused;
          const [updated] = await tx
            .update(samlProviders)
            .set({
              ...settings,
              ...(certificatePem !== undefined && { certificatePem }),
              updatedAt: sql`now()`,
            })
            .where(eq(samlProviders.providerId, providerId))
            .returning();
          if (groupMappings) await replaceMappings(tx, providerId, groupMappings);
          await audit(tx, caller, "updated", providerId, {
            changed,
            ...(settings.enforceSso !== undefined && { enforceSso: settings.enforceSso }),
            ...(groupMappings && { groupMappings }),
          });
          return toProvider(updated!, (await loadMappings(tx, providerId))(providerId));
        });
      }),

      delete: Effect.fn("SamlService.delete")(function* (caller, providerId) {
        yield* requireSuperadmin(caller);
        yield* transaction("delete-saml-provider", async (tx) => {
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          const deleted = await tx
            .delete(samlProviders)
            .where(eq(samlProviders.providerId, providerId))
            .returning({ providerId: samlProviders.providerId });
          if (deleted.length === 0) return notFound("Provider");
          const unlinked = await unlinkAccounts(tx, providerId);
          await audit(tx, caller, "deleted", providerId, { unlinkedAccounts: unlinked.length });
          return undefined;
        });
      }),
    });
  }),
);
