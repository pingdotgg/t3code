import type {
  CabriCodeOrgPolicyBootstrap,
  CabriCodeOrgPolicyPutInput,
  CabriCodeOrgPolicyState,
} from "@t3tools/contracts/cabricodeAdmin";
import type {
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeOrgId,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { and, desc, eq, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { recordAudit } from "../auth/audit.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { organization } from "../persistence/auth-schema.ts";
import { Uuid } from "../persistence/paging.ts";
import { orgPolicies, orgPolicyKeys } from "../persistence/schema.ts";
import { makeBootstrap } from "../policy/policyBootstrap.ts";
import {
  encodePolicyJson,
  policyFingerprint,
  policyProblem,
  policyUrlOf,
} from "../policy/policyDocument.ts";
import { generatePolicyKey, keyFingerprint } from "../policy/policyKeys.ts";
import {
  type AdminCaller,
  conflict,
  invalid,
  isForbidden,
  lockActiveOrg,
  lockManager,
  makeRequireOrg,
  makeTransaction,
  notFound,
} from "./guards.ts";

type ReadError = CabriCodeForbiddenError | CabriCodeNotFoundError | CloudDb.CloudDbError;
type WriteError = ReadError | CabriCodeConflictError | CabriCodeValidationError;

/** An org's managed policy and the keys that sign it. Never returns or logs a private key. */
export class PolicyAdminService extends Context.Service<
  PolicyAdminService,
  {
    readonly get: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<CabriCodeOrgPolicyState, ReadError>;
    /** Makes the first signing key too. */
    readonly put: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeOrgPolicyPutInput,
    ) => Effect.Effect<CabriCodeOrgPolicyState, WriteError>;
    /** Keeps the keys, so machines accept what is published next. */
    readonly delete: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<CabriCodeOrgPolicyState, WriteError>;
    /** The new key signs from now on. Without one yet, it makes the first. */
    readonly rotateKey: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<CabriCodeOrgPolicyState, WriteError>;
    readonly revokeKey: (
      caller: AdminCaller,
      target: { readonly orgId: CabriCodeOrgId; readonly keyId: string },
    ) => Effect.Effect<CabriCodeOrgPolicyState, WriteError>;
    readonly bootstrap: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<CabriCodeOrgPolicyBootstrap, WriteError>;
  }
>()("@cabricode/cloud/admin/PolicyAdminService") {}

const isUuid = Schema.is(Uuid);

/**
 * For changing an org's policy, its keys or its MCP catalog, one at a time: two at once would both
 * make a first key, retire the same one, or take the same name. It comes before every lock in
 * TRD.md's "Lock order", and nothing that holds one of those takes it.
 */
export const lockOrgPolicy = async (
  tx: CloudDb.CloudDatabase,
  caller: AdminCaller,
  orgId: string,
) => {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${orgId}, 7))`);
  const refused = await lockActiveOrg(tx, orgId);
  if (refused) return refused;
  const current = await lockManager(tx, caller, orgId);
  return isForbidden(current) ? current : undefined;
};

const findActiveKey = async (tx: CloudDb.CloudDatabase, orgId: string) => {
  const [key] = await tx
    .select({ id: orgPolicyKeys.id })
    .from(orgPolicyKeys)
    .where(and(eq(orgPolicyKeys.orgId, orgId), eq(orgPolicyKeys.status, "active")));
  return key?.id;
};
const insertActiveKey = async (
  tx: CloudDb.CloudDatabase,
  caller: AdminCaller,
  orgId: string,
  authSecret: Redacted.Redacted<string>,
) => {
  const key = generatePolicyKey(authSecret);
  await tx
    .insert(orgPolicyKeys)
    .values({ ...key, orgId, status: "active", createdByUserId: caller.principal.userId });
  return key.id;
};

const audit = (
  tx: CloudDb.CloudDatabase,
  caller: AdminCaller,
  orgId: string,
  event: {
    readonly action: string;
    readonly keyId?: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
  },
) =>
  recordAudit(tx, {
    action: event.action,
    orgId,
    actorUserId: caller.principal.userId,
    targetType: event.keyId === undefined ? "org_policy" : "org_policy_key",
    targetId: event.keyId ?? orgId,
    metadata: event.metadata ?? {},
    headers: caller.headers,
  });

/**
 * Replaces the org's policy, and makes its first signing key when there is none. Take
 * `lockOrgPolicy` and ask `policyProblem` first.
 */
export const publishOrgPolicy = async (
  tx: CloudDb.CloudDatabase,
  caller: AdminCaller,
  {
    orgId,
    document,
    authSecret,
    action,
    metadata,
  }: {
    readonly orgId: string;
    readonly document: ManagedPolicyDocument;
    readonly authSecret: Redacted.Redacted<string>;
    readonly action: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
  },
) => {
  const createdKeyId = (await findActiveKey(tx, orgId))
    ? undefined
    : await insertActiveKey(tx, caller, orgId, authSecret);
  // `jsonb` orders the keys its own way. Hosts hash what it gives back, so this does too.
  const [stored] = await tx
    .select({ document: sql<ManagedPolicyDocument>`${encodePolicyJson(document)}::jsonb` })
    .from(organization)
    .where(eq(organization.id, orgId));
  const row = {
    document: stored!.document,
    fingerprint: policyFingerprint(stored!.document),
    updatedByUserId: caller.principal.userId,
  };
  const [saved] = await tx
    .insert(orgPolicies)
    .values({ orgId, ...row })
    .onConflictDoUpdate({
      target: orgPolicies.orgId,
      set: { ...row, version: sql`${orgPolicies.version} + 1`, updatedAt: sql`now()` },
    })
    .returning();
  const { version, fingerprint, updatedAt } = saved!;
  await audit(tx, caller, orgId, {
    action,
    metadata: { version, fingerprint, ...metadata, ...(createdKeyId && { createdKeyId }) },
  });
  return { version, fingerprint, updatedAt: updatedAt.toISOString() };
};

export const layer = Layer.effect(
  PolicyAdminService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const { authSecret, publicOrigin } = yield* CloudConfig.CloudConfig;
    const transaction = makeTransaction(db);
    const requireOrg = makeRequireOrg(db);

    const selectState = async (
      tx: CloudDb.CloudDatabase,
      orgId: string,
    ): Promise<CabriCodeOrgPolicyState> => {
      const [found] = await tx
        .select({ slug: organization.slug, policy: orgPolicies })
        .from(organization)
        .leftJoin(orgPolicies, eq(orgPolicies.orgId, organization.id))
        .where(eq(organization.id, orgId));
      const keys = await tx
        .select()
        .from(orgPolicyKeys)
        .where(eq(orgPolicyKeys.orgId, orgId))
        // A rotation that waited for another one began, and so was stamped, before it.
        .orderBy(desc(eq(orgPolicyKeys.status, "active")), desc(orgPolicyKeys.createdAt));
      const policy = found?.policy;
      return {
        policy: policy
          ? {
              document: policy.document,
              fingerprint: policy.fingerprint,
              version: policy.version,
              updatedAt: policy.updatedAt.toISOString(),
            }
          : null,
        policyUrl: policyUrlOf(publicOrigin, found?.slug ?? ""),
        keys: keys.map((key) => ({
          id: key.id,
          status: key.status,
          publicKeyPem: key.publicKeyPem,
          keyFingerprint: keyFingerprint(key.publicKeyPem),
          createdAt: key.createdAt.toISOString(),
          retiredAt: key.retiredAt?.toISOString() ?? null,
          revokedAt: key.revokedAt?.toISOString() ?? null,
        })),
      };
    };

    /** Changes an org's policy or keys, one at a time. `body` may refuse before it writes. */
    const change = <A>(
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      operation: string,
      body: (tx: CloudDb.CloudDatabase) => Promise<A>,
    ) =>
      requireOrg(caller, orgId).pipe(
        Effect.andThen(
          transaction(operation, async (tx) => {
            const refused = await lockOrgPolicy(tx, caller, orgId);
            if (refused) return refused;
            return (await body(tx)) ?? (await selectState(tx, orgId));
          }),
        ),
      );

    return PolicyAdminService.of({
      get: Effect.fn("PolicyAdminService.get")(function* (caller, orgId) {
        yield* requireOrg(caller, orgId);
        return yield* db.run("admin-get-org-policy", (tx) => selectState(tx, orgId));
      }),

      put: Effect.fn("PolicyAdminService.put")(function* (caller, orgId, { document }) {
        const problem = policyProblem(document);
        if (problem !== undefined) return yield* invalid(problem);
        return yield* change(caller, orgId, "admin-put-org-policy", async (tx) => {
          await publishOrgPolicy(tx, caller, {
            orgId,
            document,
            authSecret,
            action: "org.policy_updated",
          });
          return undefined;
        });
      }),

      delete: Effect.fn("PolicyAdminService.delete")(function* (caller, orgId) {
        return yield* change(caller, orgId, "admin-delete-org-policy", async (tx) => {
          const [deleted] = await tx
            .delete(orgPolicies)
            .where(eq(orgPolicies.orgId, orgId))
            .returning({ version: orgPolicies.version, fingerprint: orgPolicies.fingerprint });
          if (!deleted) return notFound("Policy");
          await audit(tx, caller, orgId, { action: "org.policy_deleted", metadata: deleted });
          return undefined;
        });
      }),

      rotateKey: Effect.fn("PolicyAdminService.rotateKey")(function* (caller, orgId) {
        return yield* change(caller, orgId, "admin-rotate-org-policy-key", async (tx) => {
          const retiredKeyId = await findActiveKey(tx, orgId);
          if (retiredKeyId !== undefined) {
            await tx
              .update(orgPolicyKeys)
              .set({ status: "retiring", retiredAt: sql`now()` })
              .where(eq(orgPolicyKeys.id, retiredKeyId));
          }
          const keyId = await insertActiveKey(tx, caller, orgId, authSecret);
          await audit(tx, caller, orgId, {
            action: "org.policy_key_rotated",
            keyId,
            metadata: { retiredKeyId: retiredKeyId ?? null },
          });
          return undefined;
        });
      }),

      revokeKey: Effect.fn("PolicyAdminService.revokeKey")(function* (caller, { orgId, keyId }) {
        return yield* change(caller, orgId, "admin-revoke-org-policy-key", async (tx) => {
          const [key] = isUuid(keyId)
            ? await tx
                .select({ status: orgPolicyKeys.status })
                .from(orgPolicyKeys)
                .where(and(eq(orgPolicyKeys.id, keyId), eq(orgPolicyKeys.orgId, orgId)))
            : [];
          if (!key) return notFound("Signing key");
          if (key.status === "active") {
            return conflict("This key signs the policy. Rotate it before you revoke it.");
          }
          if (key.status === "revoked") return conflict("This key is already revoked.");
          await tx
            .update(orgPolicyKeys)
            .set({ status: "revoked", revokedAt: sql`now()` })
            .where(eq(orgPolicyKeys.id, keyId));
          await audit(tx, caller, orgId, { action: "org.policy_key_revoked", keyId });
          return undefined;
        });
      }),

      bootstrap: Effect.fn("PolicyAdminService.bootstrap")(function* (caller, orgId) {
        yield* requireOrg(caller, orgId);
        const { state, name } = yield* db.transaction("admin-org-policy-bootstrap", async (tx) => {
          const [org] = await tx
            .select({ name: organization.name })
            .from(organization)
            .where(eq(organization.id, orgId));
          return { state: await selectState(tx, orgId), name: org?.name ?? "" };
        });
        const publicKeys = state.keys.flatMap(({ status, publicKeyPem }) =>
          status === "revoked" ? [] : [publicKeyPem],
        );
        if (publicKeys.length === 0) {
          return yield* conflict("Publish a policy first. That makes its signing key.");
        }
        if (!state.policyUrl.startsWith("https://")) {
          return yield* conflict(
            "Machines read a policy over https only, and CABRICODE_PUBLIC_ORIGIN is not an https address.",
          );
        }
        return makeBootstrap({
          organization: state.policy?.document.organization ?? name,
          policyUrl: state.policyUrl,
          publicKeys,
        });
      }),
    });
  }),
);
