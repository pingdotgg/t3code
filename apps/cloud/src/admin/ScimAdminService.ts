// oxlint-disable effecttsgo/node-builtin-import -- makes secrets inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import {
  CABRICODE_SCIM_TOKEN_PREFIX,
  type CabriCodeScimToken,
  type CabriCodeScimTokenCreated,
  type CabriCodeScimTokenCreateInput,
  type CabriCodeScimTokenList,
} from "@t3tools/contracts/cabricodeAdmin";
import type {
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeOrgId,
} from "@t3tools/contracts/cabricodeCloud";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { recordAudit } from "../auth/audit.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { Uuid } from "../persistence/paging.ts";
import { scimTokens } from "../persistence/schema.ts";
import { scimBaseUrl } from "../scim/protocol.ts";
import { hashAdminToken, isSuperadmin } from "./AdminAuth.ts";
import {
  type AdminCaller,
  conflict,
  isRefusal,
  lockActiveHolder,
  lockHolder,
  makeRequireOrg,
  makeResolveScope,
  makeTransaction,
  managesHolder,
  managesOwners,
  notFound,
  ownersOnly,
  requireSuperadmin,
  within,
} from "./guards.ts";

type ReadError = CabriCodeForbiddenError | CabriCodeNotFoundError | CloudDb.CloudDbError;
type WriteError = ReadError | CabriCodeConflictError;

/**
 * What identity providers sign in to `/v1/scim/v2` with, for one org or the whole instance. An org's
 * token decides who is in the org, so its admins, who may not manage owners, get none.
 */
export class ScimAdminService extends Context.Service<
  ScimAdminService,
  {
    readonly list: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId | undefined,
    ) => Effect.Effect<CabriCodeScimTokenList, ReadError>;
    /** The only time that the token itself is shown. */
    readonly create: (
      caller: AdminCaller,
      input: CabriCodeScimTokenCreateInput,
    ) => Effect.Effect<CabriCodeScimTokenCreated, WriteError>;
    /** Also works while the org is suspended. */
    readonly revoke: (
      caller: AdminCaller,
      tokenId: string,
    ) => Effect.Effect<CabriCodeScimToken, WriteError>;
  }
>()("@cabricode/cloud/admin/ScimAdminService") {}

const isUuid = Schema.is(Uuid);

const ownsHolder = (orgId: string | null) => (orgId === null ? isSuperadmin : managesOwners(orgId));

type TokenRow = typeof scimTokens.$inferSelect;
const toScimToken = (row: TokenRow): CabriCodeScimToken => ({
  id: row.id,
  orgId: row.orgId as CabriCodeOrgId | null,
  name: row.name,
  tokenPrefix: row.tokenPrefix,
  lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  revokedAt: row.revokedAt?.toISOString() ?? null,
  createdByUserId: row.createdByUserId,
  createdAt: row.createdAt.toISOString(),
});

export const layer = Layer.effect(
  ScimAdminService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const { publicOrigin } = yield* CloudConfig.CloudConfig;
    const transaction = makeTransaction(db);
    const requireOrg = makeRequireOrg(db);
    const resolveScope = makeResolveScope(db);
    const baseUrl = scimBaseUrl(publicOrigin);

    const audit = (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      action: "created" | "revoked",
      row: TokenRow,
    ) =>
      recordAudit(tx, {
        action: `scim_token.${action}`,
        orgId: row.orgId,
        actorUserId: caller.principal.userId,
        targetType: "scim_token",
        targetId: row.id,
        metadata: { name: row.name, tokenPrefix: row.tokenPrefix },
        headers: caller.headers,
      });

    return ScimAdminService.of({
      list: Effect.fn("ScimAdminService.list")(function* (caller, orgId) {
        const managed = yield* resolveScope(caller, orgId);
        const scope = managed?.filter((id) => managesOwners(id)(caller.principal)) ?? null;
        if (scope?.length === 0) return yield* ownersOnly();
        const rows = yield* db.run("list-scim-tokens", (tx) =>
          tx
            .select()
            .from(scimTokens)
            .where(within(scimTokens.orgId, scope))
            .orderBy(desc(scimTokens.createdAt), desc(scimTokens.id)),
        );
        return { tokens: rows.map(toScimToken), scimBaseUrl: baseUrl };
      }),

      create: Effect.fn("ScimAdminService.create")(function* (caller, { orgId = null, name }) {
        yield* orgId === null ? requireSuperadmin(caller) : requireOrg(caller, orgId);
        if (!ownsHolder(orgId)(caller.principal)) return yield* ownersOnly();
        return yield* transaction("create-scim-token", async (tx) => {
          const current = await lockActiveHolder(tx, caller, orgId);
          if (isRefusal(current)) return current;
          if (!ownsHolder(orgId)(current.principal)) return ownersOnly();
          const secret = `${CABRICODE_SCIM_TOKEN_PREFIX}${NodeCrypto.randomBytes(32).toString("hex")}`;
          const [created] = await tx
            .insert(scimTokens)
            .values({
              orgId,
              name,
              tokenPrefix: secret.slice(0, CABRICODE_SCIM_TOKEN_PREFIX.length + 8),
              tokenHash: hashAdminToken(secret),
              createdByUserId: caller.principal.userId,
            })
            .returning();
          await audit(tx, caller, "created", created!);
          return { token: toScimToken(created!), secret, scimBaseUrl: baseUrl };
        });
      }),

      revoke: Effect.fn("ScimAdminService.revoke")(function* (caller, tokenId) {
        return yield* transaction("revoke-scim-token", async (tx) => {
          const [found] = isUuid(tokenId)
            ? await tx
                .select({ orgId: scimTokens.orgId })
                .from(scimTokens)
                .where(eq(scimTokens.id, tokenId))
            : [];
          if (!found || !managesHolder(found.orgId)(caller.principal)) return notFound("Token");
          const current = await lockHolder(tx, caller, found.orgId);
          if (isRefusal(current)) return current;
          if (!ownsHolder(found.orgId)(current.principal)) return ownersOnly();
          const [revoked] = await tx
            .update(scimTokens)
            .set({ revokedAt: sql`now()` })
            .where(and(eq(scimTokens.id, tokenId), isNull(scimTokens.revokedAt)))
            .returning();
          if (!revoked) return conflict("The token is already revoked.");
          await audit(tx, caller, "revoked", revoked);
          return toScimToken(revoked);
        });
      }),
    });
  }),
);
