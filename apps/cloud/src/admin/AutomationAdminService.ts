// oxlint-disable effecttsgo/node-builtin-import -- makes ids and secrets inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import type {
  CabriCodeAdminDispatch,
  CabriCodeAdminDispatchPage,
  CabriCodeAdminDispatchQuery,
  CabriCodeChatOpsEndpoint,
  CabriCodeChatOpsEndpointCreateInput,
  CabriCodeChatOpsEndpointUpdateInput,
  CabriCodeChatOpsEndpointWithSecret,
  CabriCodeChatOpsSecretInput,
  CabriCodeDispatchRule,
  CabriCodeDispatchRuleInput,
} from "@t3tools/contracts/cabricodeAdmin";
import type {
  CabriCodeChatOpsProvider,
  CabriCodeConflictError,
  CabriCodeIssueScopeKey,
  CabriCodeNotFoundError,
  CabriCodeOrgId,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { CabriCodeForbiddenError } from "@t3tools/contracts/cabricodeCloud";
import { and, asc, desc, eq, type SQL, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { recordAudit } from "../auth/audit.ts";
import { encryptSecret } from "../auth/secretCrypto.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { chatOpsSecretUse } from "../issues/ChatOps.ts";
import {
  type DispatchRow,
  findTarget,
  isClosedToRules,
  mayRuleReach,
  toDispatch,
} from "../issues/dispatches.ts";
import * as IssueStream from "../issues/IssueStream.ts";
import { decodeCursor, encodeCursor, InstantCursor, Uuid } from "../persistence/paging.ts";
import {
  chatOpsEndpoints,
  environmentLinks,
  issueDispatches,
  issueDispatchRules,
  issues,
  issueScopes,
} from "../persistence/schema.ts";
import {
  type AdminCaller,
  conflict,
  invalid,
  isRefusal,
  lockActiveHolder,
  makeRequireOrg,
  makeTransaction,
  notFound,
} from "./guards.ts";

const DEFAULT_PAGE_SIZE = 50;

type ReadError = CabriCodeForbiddenError | CabriCodeNotFoundError | CloudDb.CloudDbError;
type WriteError = ReadError | CabriCodeConflictError | CabriCodeValidationError;

type InOrg<Id extends string> = { readonly orgId: CabriCodeOrgId } & Readonly<Record<Id, string>>;
interface ScopeFilter {
  readonly scopeKey?: CabriCodeIssueScopeKey | undefined;
}

/**
 * The rules that hand issues to machines, the endpoints that file issues from a chat, and what came
 * of both. Nothing changes while the org is suspended.
 */
export class AutomationAdminService extends Context.Service<
  AutomationAdminService,
  {
    readonly listRules: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      filter: ScopeFilter,
    ) => Effect.Effect<ReadonlyArray<CabriCodeDispatchRule>, ReadError>;
    /**
     * Only for a machine of the org's own, or one that the caller may operate. An owner's machine
     * is no admin's to use, also when it is the org's.
     */
    readonly createRule: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeDispatchRuleInput,
    ) => Effect.Effect<CabriCodeDispatchRule, WriteError>;
    /** The rule then acts for the caller. Turning one off is open to everyone who manages the org. */
    readonly replaceRule: (
      caller: AdminCaller,
      target: InOrg<"ruleId">,
      input: CabriCodeDispatchRuleInput,
    ) => Effect.Effect<CabriCodeDispatchRule, WriteError>;
    readonly deleteRule: (
      caller: AdminCaller,
      target: InOrg<"ruleId">,
    ) => Effect.Effect<void, WriteError>;
    readonly listEndpoints: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      filter: ScopeFilter,
    ) => Effect.Effect<ReadonlyArray<CabriCodeChatOpsEndpoint>, ReadError>;
    readonly createEndpoint: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeChatOpsEndpointCreateInput,
    ) => Effect.Effect<CabriCodeChatOpsEndpointWithSecret, WriteError>;
    readonly updateEndpoint: (
      caller: AdminCaller,
      target: InOrg<"endpointId">,
      input: CabriCodeChatOpsEndpointUpdateInput,
    ) => Effect.Effect<CabriCodeChatOpsEndpoint, WriteError>;
    readonly rotateEndpointSecret: (
      caller: AdminCaller,
      target: InOrg<"endpointId">,
      input: CabriCodeChatOpsSecretInput,
    ) => Effect.Effect<CabriCodeChatOpsEndpointWithSecret, WriteError>;
    readonly deleteEndpoint: (
      caller: AdminCaller,
      target: InOrg<"endpointId">,
    ) => Effect.Effect<void, WriteError>;
    /** Newest first. */
    readonly listDispatches: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      query: CabriCodeAdminDispatchQuery,
    ) => Effect.Effect<CabriCodeAdminDispatchPage, ReadError | CabriCodeValidationError>;
    readonly cancelDispatch: (
      caller: AdminCaller,
      target: InOrg<"dispatchId">,
    ) => Effect.Effect<CabriCodeAdminDispatch, WriteError>;
  }
>()("@cabricode/cloud/admin/AutomationAdminService") {}

const isUuid = Schema.is(Uuid);
const encodeDispatchCursor = encodeCursor(InstantCursor);

/** What the machine that gets the work is called now, or null when none is linked. */
const machineLabel = (orgId: SQL, environmentId: SQL) => sql<string | null>`(
  select link.environment_label from ${environmentLinks} link
  where link.org_id = ${orgId} and link.environment_id = ${environmentId}
    and link.revoked_at is null
  order by link.created_at, link.id limit 1)`;

const selectRules = async (
  tx: CloudDb.CloudDatabase,
  match: SQL | undefined,
): Promise<ReadonlyArray<CabriCodeDispatchRule>> => {
  const rows = await tx
    .select({
      rule: issueDispatchRules,
      scopeKey: issueScopes.key,
      targetEnvironmentLabel: machineLabel(
        sql`${issueDispatchRules.orgId}`,
        sql`${issueDispatchRules.targetEnvironmentId}`,
      ),
    })
    .from(issueDispatchRules)
    .innerJoin(issueScopes, eq(issueScopes.id, issueDispatchRules.scopeId))
    .where(match)
    .orderBy(asc(issueDispatchRules.createdAt), asc(issueDispatchRules.id));
  return rows.map(({ rule: { orgId: _, scopeId: __, ...rule }, ...found }) => ({
    ...rule,
    ...found,
    createdAt: rule.createdAt.toISOString(),
    updatedAt: rule.updatedAt.toISOString(),
  }));
};

const selectDispatches = async (
  tx: CloudDb.CloudDatabase,
  match: SQL | undefined,
  limit: number,
) => {
  const rows = await tx
    .select({
      row: issueDispatches,
      number: issues.number,
      scopeKey: issueScopes.key,
      ruleName: issueDispatchRules.name,
      environmentLabel: machineLabel(
        sql`${issueDispatches.orgId}`,
        sql`${issueDispatches.environmentId}`,
      ),
    })
    .from(issueDispatches)
    .innerJoin(issues, eq(issues.id, issueDispatches.issueId))
    .innerJoin(issueScopes, eq(issueScopes.id, issues.scopeId))
    .leftJoin(issueDispatchRules, eq(issueDispatchRules.id, issueDispatches.ruleId))
    .where(match)
    .orderBy(desc(issueDispatches.createdAt), desc(issueDispatches.id))
    .limit(limit);
  return rows.map(({ row, environmentLabel, ruleName, ...issue }) =>
    toAdminDispatch(row, issue, { environmentLabel, ruleName }),
  );
};
const toAdminDispatch = (
  row: DispatchRow,
  issue: Parameters<typeof toDispatch>[1],
  names: Pick<CabriCodeAdminDispatch, "environmentLabel" | "ruleName">,
): CabriCodeAdminDispatch => ({
  ...toDispatch(row, issue),
  ...names,
  ruleId: row.ruleId,
  threadId: row.threadId,
  requestedByUserId: row.requestedByUserId,
  errorMessage: row.errorMessage,
  dispatchedAt: row.dispatchedAt?.toISOString() ?? null,
  completedAt: row.completedAt?.toISOString() ?? null,
  updatedAt: row.updatedAt.toISOString(),
});

/** Unchanged until the transaction ends. Take it before a rule or an endpoint. */
const lockScope = async (
  tx: CloudDb.CloudDatabase,
  orgId: string,
  scopeKey: CabriCodeIssueScopeKey,
) => {
  const [scope] = await tx
    .select({ id: issueScopes.id, archivedAt: issueScopes.archivedAt })
    .from(issueScopes)
    .where(and(eq(issueScopes.orgId, orgId), eq(issueScopes.key, scopeKey)))
    .for("key share");
  if (!scope) return notFound("Issue scope");
  return scope.archivedAt === null ? scope : conflict("This scope is archived.");
};

/** Before the endpoint that names it: deleting a rule locks it first, and then its endpoints. */
const lockDefaultRule = async (
  tx: CloudDb.CloudDatabase,
  scopeId: string,
  ruleId: string | null | undefined,
) => {
  if (ruleId == null) return undefined;
  const [rule] = isUuid(ruleId)
    ? await tx
        .select({ id: issueDispatchRules.id })
        .from(issueDispatchRules)
        .where(and(eq(issueDispatchRules.id, ruleId), eq(issueDispatchRules.scopeId, scopeId)))
        .for("key share")
    : [];
  return rule ? undefined : invalid("The default rule is not a dispatch rule of this scope.");
};

/** Slack makes its apps' secrets itself, and has no way to be given another. */
const signingSecret = (
  provider: CabriCodeChatOpsProvider,
  given: Redacted.Redacted<string> | undefined,
) => {
  if (provider === "slack") {
    return given ?? invalid("Enter the signing secret of your Slack app.");
  }
  return given === undefined
    ? Redacted.make(`cops_${NodeCrypto.randomBytes(32).toString("base64url")}`)
    : invalid("The server makes the secret of a generic endpoint. Leave it out.");
};

export const layer = Layer.effect(
  AutomationAdminService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const { authSecret, publicOrigin } = yield* CloudConfig.CloudConfig;
    const stream = yield* IssueStream.IssueStream;
    const transaction = makeTransaction(db);
    const requireOrg = makeRequireOrg(db);

    const audit = (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      orgId: string,
      entry: {
        readonly action: string;
        readonly targetType: string;
        readonly targetId: string;
        readonly metadata: Readonly<Record<string, unknown>>;
      },
    ) =>
      recordAudit(tx, {
        ...entry,
        orgId,
        actorUserId: caller.principal.userId,
        headers: caller.headers,
      });

    const auditRule = (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      action: "created" | "updated" | "deleted",
      rule: typeof issueDispatchRules.$inferSelect,
    ) =>
      audit(tx, caller, rule.orgId, {
        action: `dispatch_rule.${action}`,
        targetType: "dispatch_rule",
        targetId: rule.id,
        metadata: {
          name: rule.name,
          triggerType: rule.triggerType,
          triggerLabel: rule.triggerLabel,
          targetEnvironmentId: rule.targetEnvironmentId,
          enabled: rule.enabled,
        },
      });

    const auditEndpoint = (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      action: "created" | "updated" | "deleted" | "secret_rotated",
      endpoint: typeof chatOpsEndpoints.$inferSelect,
    ) =>
      audit(tx, caller, endpoint.orgId, {
        action: `chatops_endpoint.${action}`,
        targetType: "chatops_endpoint",
        targetId: endpoint.id,
        metadata: {
          name: endpoint.name,
          provider: endpoint.provider,
          enabled: endpoint.enabled,
        },
      });

    const toEndpoint = (
      { orgId: _, scopeId: __, secretEncrypted: ___, ...row }: typeof chatOpsEndpoints.$inferSelect,
      scopeKey: CabriCodeIssueScopeKey,
    ): CabriCodeChatOpsEndpoint => ({
      ...row,
      scopeKey,
      url: `${publicOrigin}/v1/integrations/chatops/${row.id}`,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    });

    const seal = (endpointId: string, secret: Redacted.Redacted<string>) =>
      encryptSecret(authSecret, chatOpsSecretUse(endpointId), secret);

    /** Who may have a rule send work to a machine. One that is off sends none. */
    const refuseTarget = async (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      orgId: string,
      { enabled = true, targetEnvironmentId }: CabriCodeDispatchRuleInput,
    ) => {
      if (!enabled) return undefined;
      const target = await findTarget(tx, orgId, targetEnvironmentId);
      if (!target) return invalid("The machine is not linked to this organization.");
      if (await mayRuleReach(tx, caller.principal.userId, target)) return undefined;
      return new CabriCodeForbiddenError({
        detail: (await isClosedToRules(tx, target))
          ? "The organization shares sandboxes alone, so only whoever this machine belongs to can set up a rule for it."
          : target.ownershipMode === "org"
            ? "This machine is in the care of an owner of the organization. Ask an owner to set up the rule, or for operate access."
            : "This is someone's own machine. Ask its owner for operate access, or to hand it to the organization.",
      });
    };

    const toRuleColumns = (
      caller: AdminCaller,
      { scopeKey: _, ...input }: CabriCodeDispatchRuleInput,
    ) => ({
      ...input,
      triggerLabel: input.triggerLabel ?? null,
      defaultProvider: input.defaultProvider ?? null,
      defaultModel: input.defaultModel ?? null,
      enabled: input.enabled ?? true,
      createdByUserId: caller.principal.userId,
    });

    const loadRule = async (tx: CloudDb.CloudDatabase, ruleId: string) =>
      (await selectRules(tx, eq(issueDispatchRules.id, ruleId)))[0]!;

    /** The endpoint, locked, once its org and its next default rule are. */
    const lockEndpoint = async (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      { orgId, endpointId }: InOrg<"endpointId">,
      defaultRuleId?: string | null,
    ) => {
      const current = await lockActiveHolder(tx, caller, orgId);
      if (isRefusal(current)) return current;
      const match = and(eq(chatOpsEndpoints.id, endpointId), eq(chatOpsEndpoints.orgId, orgId));
      const [found] = isUuid(endpointId)
        ? await tx
            .select({ scopeId: chatOpsEndpoints.scopeId, scopeKey: issueScopes.key })
            .from(chatOpsEndpoints)
            .innerJoin(issueScopes, eq(issueScopes.id, chatOpsEndpoints.scopeId))
            .where(match)
        : [];
      if (!found) return notFound("ChatOps endpoint");
      const refused = await lockDefaultRule(tx, found.scopeId, defaultRuleId);
      if (refused) return refused;
      const [endpoint] = await tx.select().from(chatOpsEndpoints).where(match).for("update");
      return endpoint ? { endpoint, scopeKey: found.scopeKey } : notFound("ChatOps endpoint");
    };

    return AutomationAdminService.of({
      listRules: Effect.fn("AutomationAdminService.listRules")(function* (
        caller,
        orgId,
        { scopeKey },
      ) {
        yield* requireOrg(caller, orgId);
        return yield* db.run("admin-list-dispatch-rules", (tx) =>
          selectRules(
            tx,
            and(
              eq(issueDispatchRules.orgId, orgId),
              scopeKey === undefined ? undefined : eq(issueScopes.key, scopeKey),
            ),
          ),
        );
      }),

      createRule: Effect.fn("AutomationAdminService.createRule")(function* (caller, orgId, input) {
        yield* requireOrg(caller, orgId);
        return yield* transaction("admin-create-dispatch-rule", async (tx) => {
          const current = await lockActiveHolder(tx, caller, orgId);
          if (isRefusal(current)) return current;
          const scope = await lockScope(tx, orgId, input.scopeKey);
          if (isRefusal(scope)) return scope;
          const refused = await refuseTarget(tx, caller, orgId, input);
          if (refused) return refused;
          const [rule] = await tx
            .insert(issueDispatchRules)
            .values({ ...toRuleColumns(caller, input), orgId, scopeId: scope.id })
            .returning();
          await auditRule(tx, caller, "created", rule!);
          return loadRule(tx, rule!.id);
        });
      }),

      replaceRule: Effect.fn("AutomationAdminService.replaceRule")(function* (
        caller,
        { orgId, ruleId },
        input,
      ) {
        yield* requireOrg(caller, orgId);
        return yield* transaction("admin-replace-dispatch-rule", async (tx) => {
          const current = await lockActiveHolder(tx, caller, orgId);
          if (isRefusal(current)) return current;
          const scope = await lockScope(tx, orgId, input.scopeKey);
          if (isRefusal(scope)) return scope;
          const [found] = isUuid(ruleId)
            ? await tx
                .select({ scopeId: issueDispatchRules.scopeId })
                .from(issueDispatchRules)
                .where(and(eq(issueDispatchRules.id, ruleId), eq(issueDispatchRules.orgId, orgId)))
                .for("no key update")
            : [];
          if (!found) return notFound("Dispatch rule");
          // Endpoints of the old scope would keep it as their default.
          if (found.scopeId !== scope.id) return invalid("A rule cannot move to another scope.");
          const refused = await refuseTarget(tx, caller, orgId, input);
          if (refused) return refused;
          const [rule] = await tx
            .update(issueDispatchRules)
            .set({ ...toRuleColumns(caller, input), updatedAt: sql`now()` })
            .where(eq(issueDispatchRules.id, ruleId))
            .returning();
          await auditRule(tx, caller, "updated", rule!);
          return loadRule(tx, ruleId);
        });
      }),

      deleteRule: Effect.fn("AutomationAdminService.deleteRule")(function* (
        caller,
        { orgId, ruleId },
      ) {
        yield* requireOrg(caller, orgId);
        yield* transaction("admin-delete-dispatch-rule", async (tx) => {
          const current = await lockActiveHolder(tx, caller, orgId);
          if (isRefusal(current)) return current;
          const [rule] = isUuid(ruleId)
            ? await tx
                .select()
                .from(issueDispatchRules)
                .where(and(eq(issueDispatchRules.id, ruleId), eq(issueDispatchRules.orgId, orgId)))
                .for("update")
            : [];
          if (!rule) return notFound("Dispatch rule");
          // It leaves these rows, in whatever order the database finds them.
          await tx
            .select({ id: issueDispatches.id })
            .from(issueDispatches)
            .where(eq(issueDispatches.ruleId, ruleId))
            .orderBy(asc(issueDispatches.id))
            .for("no key update");
          await tx
            .select({ id: chatOpsEndpoints.id })
            .from(chatOpsEndpoints)
            .where(eq(chatOpsEndpoints.defaultRuleId, ruleId))
            .orderBy(asc(chatOpsEndpoints.id))
            .for("no key update");
          await tx.delete(issueDispatchRules).where(eq(issueDispatchRules.id, ruleId));
          await auditRule(tx, caller, "deleted", rule);
          return undefined;
        });
      }),

      listEndpoints: Effect.fn("AutomationAdminService.listEndpoints")(function* (
        caller,
        orgId,
        { scopeKey },
      ) {
        yield* requireOrg(caller, orgId);
        const rows = yield* db.run("admin-list-chatops-endpoints", (tx) =>
          tx
            .select({ endpoint: chatOpsEndpoints, scopeKey: issueScopes.key })
            .from(chatOpsEndpoints)
            .innerJoin(issueScopes, eq(issueScopes.id, chatOpsEndpoints.scopeId))
            .where(
              and(
                eq(chatOpsEndpoints.orgId, orgId),
                scopeKey === undefined ? undefined : eq(issueScopes.key, scopeKey),
              ),
            )
            .orderBy(asc(chatOpsEndpoints.createdAt), asc(chatOpsEndpoints.id)),
        );
        return rows.map((row) => toEndpoint(row.endpoint, row.scopeKey));
      }),

      createEndpoint: Effect.fn("AutomationAdminService.createEndpoint")(function* (
        caller,
        orgId,
        { scopeKey, secret: given, ...input },
      ) {
        yield* requireOrg(caller, orgId);
        const secret = signingSecret(input.provider, given);
        if (isRefusal(secret)) return yield* secret;
        return yield* transaction("admin-create-chatops-endpoint", async (tx) => {
          const current = await lockActiveHolder(tx, caller, orgId);
          if (isRefusal(current)) return current;
          const scope = await lockScope(tx, orgId, scopeKey);
          if (isRefusal(scope)) return scope;
          const refused = await lockDefaultRule(tx, scope.id, input.defaultRuleId);
          if (refused) return refused;
          const id = NodeCrypto.randomUUID();
          const [endpoint] = await tx
            .insert(chatOpsEndpoints)
            .values({
              ...input,
              id,
              orgId,
              scopeId: scope.id,
              secretEncrypted: seal(id, secret),
              createdByUserId: caller.principal.userId,
            })
            .returning();
          await auditEndpoint(tx, caller, "created", endpoint!);
          return { endpoint: toEndpoint(endpoint!, scopeKey), secret: Redacted.value(secret) };
        });
      }),

      updateEndpoint: Effect.fn("AutomationAdminService.updateEndpoint")(
        function* (caller, target, input) {
          yield* requireOrg(caller, target.orgId);
          return yield* transaction("admin-update-chatops-endpoint", async (tx) => {
            const locked = await lockEndpoint(tx, caller, target, input.defaultRuleId);
            if (isRefusal(locked)) return locked;
            const [endpoint] = await tx
              .update(chatOpsEndpoints)
              .set({ ...input, updatedAt: sql`now()` })
              .where(eq(chatOpsEndpoints.id, locked.endpoint.id))
              .returning();
            await auditEndpoint(tx, caller, "updated", endpoint!);
            return toEndpoint(endpoint!, locked.scopeKey);
          });
        },
      ),

      rotateEndpointSecret: Effect.fn("AutomationAdminService.rotateEndpointSecret")(
        function* (caller, target, input) {
          yield* requireOrg(caller, target.orgId);
          return yield* transaction("admin-rotate-chatops-secret", async (tx) => {
            const locked = await lockEndpoint(tx, caller, target);
            if (isRefusal(locked)) return locked;
            const { id, provider } = locked.endpoint;
            const secret = signingSecret(provider, input.secret);
            if (isRefusal(secret)) return secret;
            const [endpoint] = await tx
              .update(chatOpsEndpoints)
              .set({ secretEncrypted: seal(id, secret), updatedAt: sql`now()` })
              .where(eq(chatOpsEndpoints.id, id))
              .returning();
            await auditEndpoint(tx, caller, "secret_rotated", endpoint!);
            return {
              endpoint: toEndpoint(endpoint!, locked.scopeKey),
              secret: Redacted.value(secret),
            };
          });
        },
      ),

      deleteEndpoint: Effect.fn("AutomationAdminService.deleteEndpoint")(
        function* (caller, target) {
          yield* requireOrg(caller, target.orgId);
          yield* transaction("admin-delete-chatops-endpoint", async (tx) => {
            const locked = await lockEndpoint(tx, caller, target);
            if (isRefusal(locked)) return locked;
            await tx.delete(chatOpsEndpoints).where(eq(chatOpsEndpoints.id, locked.endpoint.id));
            await auditEndpoint(tx, caller, "deleted", locked.endpoint);
            return undefined;
          });
        },
      ),

      listDispatches: Effect.fn("AutomationAdminService.listDispatches")(function* (
        caller,
        orgId,
        { scopeKey, status, cursor, limit = DEFAULT_PAGE_SIZE },
      ) {
        yield* requireOrg(caller, orgId);
        const before =
          cursor === undefined ? undefined : yield* decodeCursor(InstantCursor, cursor);
        const rows = yield* db.run("admin-list-dispatches", (tx) =>
          selectDispatches(
            tx,
            and(
              eq(issueDispatches.orgId, orgId),
              scopeKey === undefined ? undefined : eq(issueScopes.key, scopeKey),
              status === undefined ? undefined : eq(issueDispatches.status, status),
              before &&
                sql`(${issueDispatches.createdAt}, ${issueDispatches.id}) < (${before.at}::timestamptz, ${before.id}::uuid)`,
            ),
            limit + 1,
          ),
        );
        const items = rows.slice(0, limit);
        const last = items.at(-1);
        return {
          items,
          nextCursor:
            rows.length > items.length && last
              ? encodeDispatchCursor({ v: 1, at: last.createdAt, id: last.id })
              : null,
        };
      }),

      cancelDispatch: Effect.fn("AutomationAdminService.cancelDispatch")(function* (
        caller,
        { orgId, dispatchId },
      ) {
        yield* requireOrg(caller, orgId);
        const cancelled = yield* transaction("admin-cancel-dispatch", async (tx) => {
          const current = await lockActiveHolder(tx, caller, orgId);
          if (isRefusal(current)) return current;
          const match = and(eq(issueDispatches.id, dispatchId), eq(issueDispatches.orgId, orgId));
          const [found] = isUuid(dispatchId) ? await selectDispatches(tx, match, 1) : [];
          if (!found) return notFound("Dispatch");
          const [row] = await tx
            .update(issueDispatches)
            .set({ status: "cancelled", completedAt: sql`now()`, updatedAt: sql`now()` })
            // Unless a machine claims it at the same moment.
            .where(and(match, eq(issueDispatches.status, "queued")))
            .returning({ id: issueDispatches.id });
          if (!row) return conflict("Only a dispatch that is still queued can be cancelled.");
          await audit(tx, caller, orgId, {
            action: "issue.dispatch_cancelled",
            targetType: "issue",
            targetId: found.issueKey,
            metadata: { dispatchId, environmentId: found.environmentId },
          });
          return (await selectDispatches(tx, match, 1))[0]!;
        });
        yield* stream.publish(orgId, [
          { type: "issue", scopeKey: cancelled.scopeKey, issueKey: cancelled.issueKey },
        ]);
        return cancelled;
      }),
    });
  }),
);
