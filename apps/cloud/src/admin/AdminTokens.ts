// oxlint-disable effecttsgo/node-builtin-import -- makes secrets inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import {
  CABRICODE_ADMIN_TOKEN_PREFIX,
  type CabriCodeAdminToken,
  type CabriCodeAdminTokenCreated,
  type CabriCodeAdminTokenCreateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import type {
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeOrgId,
} from "@t3tools/contracts/cabricodeCloud";
import { desc, eq, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { recordAudit } from "../auth/audit.ts";
import * as CloudDb from "../db.ts";
import { Uuid } from "../persistence/paging.ts";
import { adminTokens } from "../persistence/schema.ts";
import { hashAdminToken } from "./AdminAuth.ts";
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
  notFound,
  requireSuperadmin,
  within,
} from "./guards.ts";

type ReadError = CabriCodeForbiddenError | CabriCodeNotFoundError | CloudDb.CloudDbError;
type WriteError = ReadError | CabriCodeConflictError;

/** Compliance tokens. They read what `CabriCodeAdminReadAuth` lets them, and change nothing. */
export class AdminTokens extends Context.Service<
  AdminTokens,
  {
    readonly list: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId | undefined,
    ) => Effect.Effect<ReadonlyArray<CabriCodeAdminToken>, ReadError>;
    /** The only time that the token itself is shown. */
    readonly create: (
      caller: AdminCaller,
      input: CabriCodeAdminTokenCreateInput,
    ) => Effect.Effect<CabriCodeAdminTokenCreated, WriteError>;
    /** Also works while the org is suspended. */
    readonly revoke: (
      caller: AdminCaller,
      tokenId: string,
    ) => Effect.Effect<CabriCodeAdminToken, WriteError>;
  }
>()("@cabricode/cloud/admin/AdminTokens") {}

const isUuid = Schema.is(Uuid);

const toAdminToken = (row: typeof adminTokens.$inferSelect): CabriCodeAdminToken => ({
  id: row.id,
  orgId: row.orgId as CabriCodeOrgId | null,
  name: row.name,
  tokenPrefix: row.tokenPrefix,
  scopes: row.scopes,
  expiresAt: row.expiresAt?.toISOString() ?? null,
  lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  revokedAt: row.revokedAt?.toISOString() ?? null,
  createdByUserId: row.createdByUserId,
  createdAt: row.createdAt.toISOString(),
});

export const layer = Layer.effect(
  AdminTokens,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const transaction = makeTransaction(db);
    const requireOrg = makeRequireOrg(db);
    const resolveScope = makeResolveScope(db);

    const audit = (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      action: "created" | "revoked",
      row: typeof adminTokens.$inferSelect,
    ) =>
      recordAudit(tx, {
        action: `admin_token.${action}`,
        orgId: row.orgId,
        actorUserId: caller.principal.userId,
        targetType: "admin_token",
        targetId: row.id,
        metadata: {
          name: row.name,
          tokenPrefix: row.tokenPrefix,
          scopes: row.scopes,
          expiresAt: row.expiresAt?.toISOString() ?? null,
        },
        headers: caller.headers,
      });

    return AdminTokens.of({
      list: Effect.fn("AdminTokens.list")(function* (caller, orgId) {
        const scope = yield* resolveScope(caller, orgId);
        const rows = yield* db.run("list-admin-tokens", (tx) =>
          tx
            .select()
            .from(adminTokens)
            .where(within(adminTokens.orgId, scope))
            .orderBy(desc(adminTokens.createdAt), desc(adminTokens.id)),
        );
        return rows.map(toAdminToken);
      }),

      create: Effect.fn("AdminTokens.create")(function* (caller, input) {
        const { orgId, expiresInDays } = input;
        yield* orgId === null ? requireSuperadmin(caller) : requireOrg(caller, orgId);
        return yield* transaction("create-admin-token", async (tx) => {
          const current = await lockActiveHolder(tx, caller, orgId);
          if (isRefusal(current)) return current;
          const token = `${CABRICODE_ADMIN_TOKEN_PREFIX}${NodeCrypto.randomBytes(32).toString("hex")}`;
          const [created] = await tx
            .insert(adminTokens)
            .values({
              orgId,
              name: input.name,
              tokenPrefix: token.slice(0, CABRICODE_ADMIN_TOKEN_PREFIX.length + 8),
              tokenHash: hashAdminToken(token),
              scopes: [...new Set(input.scopes)],
              expiresAt: expiresInDays
                ? sql`now() + make_interval(days => ${expiresInDays}::int)`
                : null,
              createdByUserId: caller.principal.userId,
            })
            .returning();
          await audit(tx, caller, "created", created!);
          return { adminToken: toAdminToken(created!), token };
        });
      }),

      revoke: Effect.fn("AdminTokens.revoke")(function* (caller, tokenId) {
        return yield* transaction("revoke-admin-token", async (tx) => {
          const [found] = isUuid(tokenId)
            ? await tx
                .select({ orgId: adminTokens.orgId })
                .from(adminTokens)
                .where(eq(adminTokens.id, tokenId))
            : [];
          if (!found || !managesHolder(found.orgId)(caller.principal)) return notFound("Token");
          const current = await lockHolder(tx, caller, found.orgId);
          if (isRefusal(current)) return current;
          const [revoked] = await tx
            .update(adminTokens)
            .set({ revokedAt: sql`now()` })
            .where(sql`${adminTokens.id} = ${tokenId} and ${adminTokens.revokedAt} is null`)
            .returning();
          if (!revoked) return conflict("The token is already revoked.");
          await audit(tx, caller, "revoked", revoked);
          return toAdminToken(revoked);
        });
      }),
    });
  }),
);
