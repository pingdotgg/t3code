import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CABRICODE_DISPATCH_DEFAULT_PROMPT,
  type CabriCodeClaimedDispatch,
  CabriCodeConflictError,
  type CabriCodeDispatchCompleteInput,
  CabriCodeForbiddenError,
  type CabriCodeIssueDispatch,
  type CabriCodeIssueDispatchInput,
  type CabriCodeIssueKey,
  type CabriCodeIssueScopeKey,
  CabriCodeNotFoundError,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { lockActiveOrg } from "../admin/guards.ts";
import { type AuditHeaders, recordAudit } from "../auth/audit.ts";
import { isActiveUser } from "../auth/organizations.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import { Uuid } from "../persistence/paging.ts";
import {
  issueComments,
  issueDispatches,
  issueDispatchRules,
  issueLabelAssignments,
  issueLabels,
  issues,
  issueScopes,
  issueThreadLinks,
} from "../persistence/schema.ts";
import {
  auditCancelled,
  auditDispatches,
  cancelLocked,
  dispatchProblem,
  findTarget,
  mayRuleReach,
  mayStart,
  queueDispatch,
  toDispatch,
} from "./dispatches.ts";
import * as IssueAccess from "./IssueAccess.ts";
import { findIssue } from "./Issues.ts";
import * as IssueStream from "./IssueStream.ts";
import { lockWritableScope } from "./scopes.ts";

type Principal = IssueAccess.Principal;
type MachineError = IssueAccess.AccessError | CabriCodeConflictError;

interface DispatchTarget {
  readonly environmentId: EnvironmentId;
  readonly dispatchId: string;
}

/** Hands issues to the agents of linked machines, which fetch their work themselves. */
export class IssueDispatchService extends Context.Service<
  IssueDispatchService,
  {
    readonly dispatch: (
      principal: Principal,
      params: { readonly scopeKey: CabriCodeIssueScopeKey; readonly issueKey: CabriCodeIssueKey },
      input: CabriCodeIssueDispatchInput,
      headers: AuditHeaders,
    ) => Effect.Effect<CabriCodeIssueDispatch, MachineError | CabriCodeValidationError>;
    /** Oldest first. */
    readonly listQueued: (
      principal: Principal,
      environmentId: EnvironmentId,
    ) => Effect.Effect<
      ReadonlyArray<CabriCodeIssueDispatch>,
      Exclude<IssueAccess.AccessError, CabriCodeNotFoundError>
    >;
    /**
     * Of any number of requests at once, one gets the work and the others a conflict. So do all of
     * them, and the work is cancelled, once nobody who stands behind it may use the machine.
     */
    readonly claim: (
      principal: Principal,
      target: DispatchTarget,
    ) => Effect.Effect<CabriCodeClaimedDispatch, MachineError>;
    /** Links the thread to the issue and says on the issue how it went. */
    readonly complete: (
      principal: Principal,
      target: DispatchTarget,
      input: CabriCodeDispatchCompleteInput,
      headers: AuditHeaders,
    ) => Effect.Effect<CabriCodeIssueDispatch, MachineError>;
  }
>()("@cabricode/cloud/issues/IssueDispatchService") {}

const MAX_LISTED = 50;
const isUuid = Schema.is(Uuid);
const MachineRefusal = Schema.Union([
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
]);
const isMachineRefusal = Schema.is(MachineRefusal);
const isRefusal = Schema.is(Schema.Union([MachineRefusal, CabriCodeValidationError]));
const isNotFound = Schema.is(CabriCodeNotFoundError);

const suspended = () => new CabriCodeConflictError({ detail: "The organization is suspended." });
const dispatchNotFound = () => new CabriCodeNotFoundError({ detail: "Dispatch not found." });
const machineOnly = () =>
  new CabriCodeForbiddenError({ detail: "Only the machine itself can take its work." });

export const layer = Layer.effect(
  IssueDispatchService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const { publicOrigin } = yield* CloudConfig.CloudConfig;
    const access = yield* IssueAccess.IssueAccess;
    const stream = yield* IssueStream.IssueStream;

    /** A refusal thrown in the body rolls back and arrives as itself. */
    const machineTransaction = <A>(
      operation: string,
      body: (tx: CloudDb.CloudDatabase) => Promise<A>,
    ) =>
      db
        .transaction(operation, body)
        .pipe(Effect.mapError((error) => (isMachineRefusal(error.cause) ? error.cause : error)));

    /** `IssueAccess` hides a suspended org from everyone. Its own members may know why. */
    const requireWritable = Effect.fnUntraced(function* (
      principal: Principal,
      scopeKey: CabriCodeIssueScopeKey,
    ) {
      return yield* access.requireIssueAccess(principal, scopeKey, "write").pipe(
        Effect.catchIf(isNotFound, (error) =>
          db
            .run("find-suspended-scope", (tx) =>
              tx
                .select({ id: issueScopes.id })
                .from(issueScopes)
                .innerJoin(organization, eq(organization.id, issueScopes.orgId))
                .innerJoin(member, eq(member.organizationId, organization.id))
                .innerJoin(user, eq(user.id, member.userId))
                .where(
                  and(
                    eq(issueScopes.key, scopeKey),
                    eq(member.userId, principal.userId),
                    isActiveUser,
                    isNotNull(organization.suspendedAt),
                  ),
                ),
            )
            .pipe(
              Effect.flatMap(
                (rows): Effect.Effect<never, CabriCodeConflictError | CabriCodeNotFoundError> =>
                  Effect.fail(rows.length > 0 ? suspended() : error),
              ),
            ),
        ),
      );
    });

    /** The machine's link, as long as its owner may still change issues. */
    const requireMachine = Effect.fnUntraced(function* (
      principal: Principal,
      environmentId: string,
    ) {
      const { environment } = principal;
      if (environment?.environmentId !== environmentId) return yield* machineOnly();
      yield* access
        .requireOrg(principal, environment.orgId, "write")
        .pipe(Effect.mapError((error) => (isNotFound(error) ? machineOnly() : error)));
      const link = yield* db.run("find-dispatch-machine", (tx) =>
        findTarget(tx, environment.orgId, environmentId),
      );
      // Someone else's machine under the same id.
      return link?.ownerUserId === principal.userId ? link : yield* machineOnly();
    });
    type Machine = Effect.Success<ReturnType<typeof requireMachine>>;

    /** Without what was queued for a machine that was linked under this id before. */
    const isFor = (machine: Machine) =>
      and(
        eq(issueDispatches.environmentId, machine.environmentId as EnvironmentId),
        eq(issueDispatches.orgId, machine.orgId),
        gte(issueDispatches.createdAt, machine.createdAt),
      );

    const findDispatch = async (
      tx: CloudDb.CloudDatabase,
      machine: Machine,
      dispatchId: string,
    ) => {
      const [found] = isUuid(dispatchId)
        ? await tx
            .select({ issue: issues, scopeKey: issueScopes.key })
            .from(issueDispatches)
            .innerJoin(issues, eq(issues.id, issueDispatches.issueId))
            .innerJoin(issueScopes, eq(issueScopes.id, issues.scopeId))
            .where(and(eq(issueDispatches.id, dispatchId), isFor(machine)))
        : [];
      if (!found) throw dispatchNotFound();
      return found;
    };

    return IssueDispatchService.of({
      dispatch: Effect.fn("IssueDispatchService.dispatch")(
        function* (principal, params, input, headers) {
          const { scope } = yield* requireWritable(principal, params.scopeKey);
          const queued = yield* db
            .transaction("dispatch-issue", async (tx) => {
              const refused = await lockActiveOrg(tx, scope.orgId);
              if (refused) throw refused;
              // Before the issue, as deleting an account locks it first and then its dispatches.
              await tx
                .select({ id: user.id })
                .from(user)
                .where(eq(user.id, principal.userId))
                .for("key share");
              const current = await lockWritableScope(tx, scope.id);
              const issue = await findIssue(tx, current, params.issueKey, true);
              const rule =
                "ruleId" in input
                  ? await findRule(tx, current.id, input.ruleId)
                  : {
                      id: null,
                      createdByUserId: null,
                      targetEnvironmentId: input.targetEnvironmentId,
                      promptTemplate: input.promptTemplate ?? CABRICODE_DISPATCH_DEFAULT_PROMPT,
                      defaultProvider: input.defaultProvider ?? null,
                      defaultModel: input.defaultModel ?? null,
                    };
              const target = await findTarget(tx, current.orgId, rule.targetEnvironmentId);
              if (!target) {
                throw new CabriCodeNotFoundError({
                  detail: "This machine is not linked to the organization.",
                });
              }
              const viaRule = rule.id !== null;
              if (viaRule && !(await mayRuleReach(tx, rule.createdByUserId, target))) {
                throw new CabriCodeForbiddenError({
                  detail:
                    "Whoever set up this rule may not use its machine any more. Ask an administrator to save it again.",
                });
              }
              if (!(await mayStart(tx, principal.userId, target, viaRule))) {
                throw new CabriCodeForbiddenError({
                  detail: "You need operate access to this machine to start an agent on it.",
                });
              }
              const labels = await tx
                .select({ name: issueLabels.name })
                .from(issueLabelAssignments)
                .innerJoin(issueLabels, eq(issueLabels.id, issueLabelAssignments.labelId))
                .where(eq(issueLabelAssignments.issueId, issue.id))
                .orderBy(asc(issueLabels.name));
              const dispatched = { scope: current, issue, labels: labels.map(({ name }) => name) };
              const row = await queueDispatch(tx, {
                dispatched,
                work: rule,
                triggerSource: "manual",
                requestedByUserId: principal.userId,
              });
              await auditDispatches(tx, dispatched, [row], headers);
              return toDispatch(row, { scopeKey: params.scopeKey, number: issue.number });
            })
            .pipe(Effect.mapError((error) => (isRefusal(error.cause) ? error.cause : error)));
          // Machines read their queue again whenever an issue of the org changes.
          yield* stream.publish(scope.orgId, [{ type: "issue", ...params }]);
          return queued;
        },
      ),

      listQueued: Effect.fn("IssueDispatchService.listQueued")(
        function* (principal, environmentId) {
          const machine = yield* requireMachine(principal, environmentId);
          const rows = yield* db.run("list-queued-dispatches", (tx) =>
            tx
              .select({ row: issueDispatches, scopeKey: issueScopes.key, number: issues.number })
              .from(issueDispatches)
              .innerJoin(issues, eq(issues.id, issueDispatches.issueId))
              .innerJoin(issueScopes, eq(issueScopes.id, issues.scopeId))
              .where(and(isFor(machine), eq(issueDispatches.status, "queued")))
              .orderBy(asc(issueDispatches.createdAt), asc(issueDispatches.id))
              .limit(MAX_LISTED),
          );
          return rows.map(({ row, ...issue }) => toDispatch(row, issue));
        },
      ),

      claim: Effect.fn("IssueDispatchService.claim")(function* (
        principal,
        { environmentId, dispatchId },
      ) {
        const machine = yield* requireMachine(principal, environmentId);
        const claimed = yield* machineTransaction("claim-dispatch", async (tx) => {
          const { issue, scopeKey } = await findDispatch(tx, machine, dispatchId);
          const isWaiting = and(
            eq(issueDispatches.id, dispatchId),
            eq(issueDispatches.status, "queued"),
          );
          const [waiting] = await tx.select().from(issueDispatches).where(isWaiting).for("update");
          const reason = waiting && (await dispatchProblem(tx, waiting));
          if (reason !== undefined) {
            await cancelLocked(tx, dispatchId, reason);
            const { issueKey } = toDispatch(waiting!, { scopeKey, number: issue.number });
            await auditCancelled(
              tx,
              [{ id: dispatchId, orgId: issue.orgId, environmentId, issueKey, reason }],
              { actorUserId: null },
            );
            // Returned, as an error would undo it.
            return { reason, scopeKey, issueKey };
          }
          const [row] = await tx
            .update(issueDispatches)
            .set({ status: "running", dispatchedAt: sql`now()`, updatedAt: sql`now()` })
            .where(isWaiting)
            .returning();
          if (!row) {
            throw new CabriCodeConflictError({ detail: "This work is no longer waiting." });
          }
          return {
            ...toDispatch(row, { scopeKey, number: issue.number }),
            issueTitle: issue.title,
            issueUrl: `${publicOrigin}/cabricode/issue/${scopeKey}-${issue.number}`,
            prompt: row.promptRendered,
            defaultProvider: row.defaultProvider,
            defaultModel: row.defaultModel,
          };
        });
        if (!("reason" in claimed)) return claimed;
        const { reason, scopeKey, issueKey } = claimed;
        yield* stream.publish(machine.orgId, [{ type: "issue", scopeKey, issueKey }]);
        return yield* new CabriCodeConflictError({ detail: reason });
      }),

      complete: Effect.fn("IssueDispatchService.complete")(function* (
        principal,
        { environmentId, dispatchId },
        input,
        headers,
      ) {
        const machine = yield* requireMachine(principal, environmentId);
        const threadId = input.threadId ?? null;
        const errorMessage = input.status === "failed" ? (input.errorMessage ?? null) : null;
        const completed = yield* machineTransaction("complete-dispatch", async (tx) => {
          const { issue, scopeKey } = await findDispatch(tx, machine, dispatchId);
          await tx
            .select({ id: user.id })
            .from(user)
            .where(eq(user.id, principal.userId))
            .for("key share");
          await tx
            .select({ id: issues.id })
            .from(issues)
            .where(eq(issues.id, issue.id))
            .for("update");
          const [row] = await tx
            .update(issueDispatches)
            .set({
              status: input.status,
              threadId,
              errorMessage,
              completedAt: sql`now()`,
              updatedAt: sql`now()`,
            })
            .where(
              and(
                eq(issueDispatches.id, dispatchId),
                inArray(issueDispatches.status, ["running", "dispatched"]),
              ),
            )
            .returning();
          if (!row) {
            throw new CabriCodeConflictError({ detail: "This work is not being done." });
          }
          if (threadId !== null) {
            await tx
              .insert(issueThreadLinks)
              .values({
                issueId: issue.id,
                orgId: issue.orgId,
                environmentId,
                threadId,
                canonicalRepoKey: input.canonicalRepoKey ?? null,
                source: "agent",
                linkedByUserId: principal.userId,
              })
              .onConflictDoNothing();
          }
          // Of the tracker's events none stands for this, and clients refuse one they do not know.
          const outcome =
            input.status === "failed"
              ? `An agent on ${machine.label} could not finish this issue${errorMessage === null ? "." : `: ${errorMessage}`}`
              : `An agent on ${machine.label} took up this issue.`;
          await tx.insert(issueComments).values({
            issueId: issue.id,
            authorUserId: principal.userId,
            body: outcome,
          });
          await tx
            .update(issues)
            .set({ updatedAt: sql`now()` })
            .where(eq(issues.id, issue.id));
          const dispatch = toDispatch(row, { scopeKey, number: issue.number });
          await recordAudit(tx, {
            action: `issue.dispatch_${input.status}`,
            orgId: issue.orgId,
            actorUserId: principal.userId,
            targetType: "issue",
            targetId: dispatch.issueKey,
            metadata: { dispatchId, environmentId, threadId },
            headers,
          });
          return dispatch;
        });
        const { scopeKey, issueKey } = completed;
        yield* stream.publish(machine.orgId, [
          { type: "issue", scopeKey, issueKey },
          { type: "thread-links", scopeKey, issueKey },
        ]);
        return completed;
      }),
    });
  }),
);

/** One that is on: a rule that is off starts nothing, by hand either. */
const findRule = async (tx: CloudDb.CloudDatabase, scopeId: string, ruleId: string) => {
  const [rule] = isUuid(ruleId)
    ? await tx
        .select()
        .from(issueDispatchRules)
        .where(and(eq(issueDispatchRules.id, ruleId), eq(issueDispatchRules.scopeId, scopeId)))
        .for("key share")
    : [];
  if (!rule) throw new CabriCodeNotFoundError({ detail: "Dispatch rule not found." });
  if (!rule.enabled) {
    throw new CabriCodeValidationError({ detail: "This dispatch rule is turned off." });
  }
  return rule;
};
