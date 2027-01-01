import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  CabriCodeDispatchTriggerSource,
  CabriCodeIssueDispatch,
  CabriCodeIssueKey,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, eq, inArray, lt, or, type SQL, sql } from "drizzle-orm";

import { type AuditEvent, type AuditHeaders, recordAudit } from "../auth/audit.ts";
import { highestOrgRole, holdsRole, isActiveUser } from "../auth/organizations.ts";
import { loadOrgSettings } from "../auth/orgSettings.ts";
import type { CloudDatabase } from "../db.ts";
import { findEnvironmentAccess } from "../environments/EnvironmentGrants.ts";
import { selectActiveLinks } from "../environments/EnvironmentLinks.ts";
import { member, user } from "../persistence/auth-schema.ts";
import {
  environmentLinks,
  issueDispatches,
  issueDispatchRules,
  issues,
  issueScopes,
} from "../persistence/schema.ts";
import { consumeRateLimit } from "../rateLimits.ts";

export type DispatchRule = typeof issueDispatchRules.$inferSelect;
export type DispatchRow = typeof issueDispatches.$inferSelect;
type ScopeRow = typeof issueScopes.$inferSelect;
type IssueRow = typeof issues.$inferSelect;

/** An issue as a prompt names it. */
export interface DispatchedIssue {
  readonly scope: Pick<ScopeRow, "id" | "key" | "orgId">;
  readonly issue: Pick<IssueRow, "id" | "number" | "title" | "body">;
  readonly labels: ReadonlyArray<string>;
}

/** An agent may file the issue that starts the next one, so a rule has to stop somewhere. */
export const MAX_AUTOMATIC_DISPATCHES_PER_HOUR = 60;
const MAX_PROMPT_LENGTH = 100_000;

/** Still waiting for a machine, or being worked on. */
const ACTIVE = ["queued", "dispatched", "running"] as const;

export const issueKeyOf = ({ scope, issue }: Pick<DispatchedIssue, "scope" | "issue">) =>
  `${scope.key}-${issue.number}` as CabriCodeIssueKey;

/**
 * Fills the placeholders in one pass, so that text from an issue is never read as a template. A
 * template that repeats the body could grow without end, so what goes in is limited in total.
 */
export const renderPrompt = (template: string, dispatched: DispatchedIssue): string => {
  const values: Readonly<Record<string, string>> = {
    "issue.key": issueKeyOf(dispatched),
    "issue.title": dispatched.issue.title,
    "issue.body": dispatched.issue.body,
    "issue.labels": dispatched.labels.join(", "),
    "scope.key": dispatched.scope.key,
  };
  let left = MAX_PROMPT_LENGTH;
  return template.replace(/\{\{(issue\.(?:key|title|body|labels)|scope\.key)\}\}/g, (_, name) => {
    const text = values[name as string]!.slice(0, left);
    left -= text.length;
    return text;
  });
};

/** Several people can link one environment id. Only the first of them is ever sent work. */
export const findTarget = async (tx: CloudDatabase, orgId: string, environmentId: string) => {
  const [link] = await selectActiveLinks(
    tx,
    and(eq(environmentLinks.orgId, orgId), eq(environmentLinks.environmentId, environmentId))!,
  );
  return link;
};
type Target = NonNullable<Awaited<ReturnType<typeof findTarget>>>;

/** Whether someone may have agents work on a machine: their own, or one they hold a grant for. */
export const mayOperate = async (tx: CloudDatabase, userId: string | null, target: Target) => {
  if (userId === null) return false;
  if (target.ownerUserId === userId) return true;
  const access = await findEnvironmentAccess(tx, userId, target.environmentId);
  return access?.link.id === target.id && access.grantedAccessLevel !== "connect";
};

/** What someone who can still sign in holds in the org now. */
const standingIn = async (tx: CloudDatabase, userId: string | null, orgId: string) => {
  if (userId === null) return undefined;
  const [row] = await tx
    .select({
      role: member.role,
      isSuperadmin: sql<boolean>`${holdsRole(user.role, "superadmin")} is true`,
    })
    .from(user)
    .leftJoin(member, and(eq(member.userId, user.id), eq(member.organizationId, orgId)))
    .where(and(eq(user.id, userId), isActiveUser));
  return row && { isSuperadmin: row.isSuperadmin, role: highestOrgRole(row.role ?? "") };
};

/**
 * Whether the org's own machine is for whoever it belongs to alone, because the org shares only
 * sandboxes. Rules then open it to nobody else.
 */
export const isClosedToRules = async (tx: CloudDatabase, target: Target) =>
  target.ownershipMode === "org" &&
  (await loadOrgSettings(tx, target.orgId)).enforceSandboxOnlySharing;

/**
 * Whether a rule may send work to a machine, by what its last author may do now. The org's own
 * machines take it from everyone who manages the org, except an owner's, which are for owners.
 */
export const mayRuleReach = async (tx: CloudDatabase, authorId: string | null, target: Target) => {
  const author = await standingIn(tx, authorId, target.orgId);
  const isOwner = author?.isSuperadmin || author?.role === "owner";
  if (!isOwner && author?.role !== "admin") return false;
  if (target.ownershipMode === "org" && !(await isClosedToRules(tx, target))) {
    if (isOwner) return true;
    const holder = await standingIn(tx, target.ownerUserId, target.orgId);
    if (holder?.role !== "owner") return true;
  }
  return mayOperate(tx, authorId, target);
};

/** Whether someone may start an agent by hand, through a rule that reaches the machine or without. */
export const mayStart = async (
  tx: CloudDatabase,
  userId: string | null,
  target: Target,
  viaRule: boolean,
) => {
  const role = (await standingIn(tx, userId, target.orgId))?.role;
  if (role === undefined || role === "viewer") return false;
  if (viaRule && target.ownershipMode === "org" && !(await isClosedToRules(tx, target)))
    return true;
  return mayOperate(tx, userId, target);
};

/** Why nobody stands behind work that is still queued any more, or undefined. */
export const dispatchProblem = async (
  tx: CloudDatabase,
  row: Pick<
    DispatchRow,
    "orgId" | "environmentId" | "ruleId" | "triggerSource" | "requestedByUserId"
  >,
): Promise<string | undefined> => {
  const target = await findTarget(tx, row.orgId, row.environmentId);
  if (!target) return "The machine is not linked to the organization any more.";
  const [rule] =
    row.ruleId === null
      ? []
      : await tx
          .select({ authorId: issueDispatchRules.createdByUserId })
          .from(issueDispatchRules)
          .where(eq(issueDispatchRules.id, row.ruleId));
  const isManual = row.triggerSource === "manual";
  if (rule ? !(await mayRuleReach(tx, rule.authorId, target)) : !isManual) {
    return "The rule was deleted, or whoever set it up may not use this machine any more.";
  }
  const needsRequester = isManual || (await isClosedToRules(tx, target));
  return !needsRequester || (await mayStart(tx, row.requestedByUserId, target, rule !== undefined))
    ? undefined
    : "Whoever asked for this may not use this machine any more.";
};

const CANCELLED = {
  status: "cancelled",
  completedAt: sql`now()`,
  updatedAt: sql`now()`,
} as const;

export const cancelLocked = async (tx: CloudDatabase, id: string, errorMessage: string) =>
  tx
    .update(issueDispatches)
    .set({ ...CANCELLED, errorMessage })
    .where(eq(issueDispatches.id, id));

interface CancelledDispatch {
  readonly id: string;
  readonly orgId: string;
  readonly environmentId: string;
  readonly issueKey: string;
  readonly reason: string;
}

/** Pass the result to `auditCancelled`, once every other lock is taken. */
const cancelQueued = async (
  tx: CloudDatabase,
  match: SQL,
  reasonFor: (row: DispatchRow) => string | Promise<string | undefined>,
): Promise<ReadonlyArray<CancelledDispatch>> => {
  const queued = await tx
    .select({ row: issueDispatches, scopeKey: issueScopes.key, number: issues.number })
    .from(issueDispatches)
    .innerJoin(issues, eq(issues.id, issueDispatches.issueId))
    .innerJoin(issueScopes, eq(issueScopes.id, issues.scopeId))
    .where(and(match, eq(issueDispatches.status, "queued")))
    .orderBy(asc(issueDispatches.id))
    .for("update", { of: issueDispatches });
  const cancelled: Array<CancelledDispatch> = [];
  for (const { row, scopeKey, number } of queued) {
    const reason = await reasonFor(row);
    if (reason === undefined) continue;
    await cancelLocked(tx, row.id, reason);
    const { id, orgId, environmentId } = row;
    cancelled.push({ id, orgId, environmentId, issueKey: `${scopeKey}-${number}`, reason });
  }
  return cancelled;
};

/** What someone who leaves the org, or every org, asked for, and what waits for a rule of theirs. */
export const cancelDispatchesOf = (tx: CloudDatabase, userId: string, orgId?: string) =>
  cancelQueued(
    tx,
    and(
      orgId === undefined ? undefined : eq(issueDispatches.orgId, orgId),
      or(
        eq(issueDispatches.requestedByUserId, userId),
        inArray(
          issueDispatches.ruleId,
          tx
            .select({ id: issueDispatchRules.id })
            .from(issueDispatchRules)
            .where(eq(issueDispatchRules.createdByUserId, userId)),
        ),
      ),
    )!,
    () => "Whoever asked for this, or set up its rule, lost access to the organization.",
  );

/** What nobody may send to a machine, or to any of the org's, after grants on it ended. */
export const cancelRefusedDispatches = (
  tx: CloudDatabase,
  { orgId, environmentId }: { readonly orgId: string; readonly environmentId?: string },
) =>
  cancelQueued(
    tx,
    and(
      eq(issueDispatches.orgId, orgId),
      environmentId === undefined
        ? undefined
        : eq(issueDispatches.environmentId, environmentId as EnvironmentId),
    )!,
    (row) => dispatchProblem(tx, row),
  );

export const auditCancelled = async (
  tx: CloudDatabase,
  cancelled: ReadonlyArray<CancelledDispatch>,
  by: Pick<AuditEvent, "actorUserId" | "headers" | "metadata">,
) => {
  for (const { id, orgId, environmentId, issueKey, reason } of cancelled) {
    await recordAudit(tx, {
      ...by,
      action: "issue.dispatch_cancelled",
      orgId,
      targetType: "issue",
      targetId: issueKey,
      metadata: { dispatchId: id, environmentId, reason, ...by.metadata },
    });
  }
};

interface QueueInput {
  readonly dispatched: DispatchedIssue;
  readonly work: Pick<
    DispatchRule,
    "targetEnvironmentId" | "promptTemplate" | "defaultProvider" | "defaultModel"
  > & { readonly id: string | null };
  readonly triggerSource: CabriCodeDispatchTriggerSource;
  readonly requestedByUserId: string | null;
}

export const queueDispatch = async (
  tx: CloudDatabase,
  { dispatched, work, triggerSource, requestedByUserId }: QueueInput,
): Promise<DispatchRow> => {
  const [row] = await tx
    .insert(issueDispatches)
    .values({
      ruleId: work.id,
      orgId: dispatched.scope.orgId,
      scopeId: dispatched.scope.id,
      issueId: dispatched.issue.id,
      environmentId: work.targetEnvironmentId,
      triggerSource,
      promptRendered: renderPrompt(work.promptTemplate, dispatched),
      defaultProvider: work.defaultProvider,
      defaultModel: work.defaultModel,
      requestedByUserId,
    })
    .returning();
  return row!;
};

/** Ends the transaction's writes, as every audit entry does. Never holds the prompt. */
export const auditDispatches = async (
  tx: CloudDatabase,
  dispatched: DispatchedIssue,
  rows: ReadonlyArray<DispatchRow>,
  headers?: AuditHeaders,
) => {
  for (const row of rows) {
    await recordAudit(tx, {
      action: "issue.dispatched",
      orgId: row.orgId,
      actorUserId: row.requestedByUserId,
      targetType: "issue",
      targetId: issueKeyOf(dispatched),
      metadata: {
        dispatchId: row.id,
        environmentId: row.environmentId,
        ruleId: row.ruleId,
        triggerSource: row.triggerSource,
      },
      headers,
    });
  }
};

/** Why a rule does not run now, or undefined. Hold the lock of the issue, or two could both run. */
export const ruleProblem = async (
  tx: CloudDatabase,
  rule: DispatchRule,
  issueId: string,
  requestedByUserId: string | null,
): Promise<string | undefined> => {
  if (!rule.enabled) return "The rule is turned off.";
  const target = await findTarget(tx, rule.orgId, rule.targetEnvironmentId);
  if (!target) return "The rule's machine is not linked to the organization.";
  if (!(await mayRuleReach(tx, rule.createdByUserId, target))) {
    return "Whoever set up the rule may not use its machine any more.";
  }
  // Else anyone who files or labels an issue would start an agent there.
  if (
    (await isClosedToRules(tx, target)) &&
    !(await mayStart(tx, requestedByUserId, target, true))
  ) {
    return "The organization shares sandboxes alone, so only whoever the rule's machine belongs to can start it.";
  }
  const [active] = await tx
    .select({ id: issueDispatches.id })
    .from(issueDispatches)
    .where(
      and(
        eq(issueDispatches.issueId, issueId),
        eq(issueDispatches.ruleId, rule.id),
        inArray(issueDispatches.status, ACTIVE),
      ),
    )
    .limit(1);
  if (active) return "The rule already has an agent on this issue.";
  const { allowed } = await consumeRateLimit(tx, {
    bucket: "dispatch-rule",
    subject: rule.id,
    max: MAX_AUTOMATIC_DISPATCHES_PER_HOUR,
    windowSeconds: 3_600,
  });
  return allowed ? undefined : "The rule started too many agents in the last hour.";
};

/** Queues what the scope's rules say about a new issue, or about labels that were just added. */
export const queueTriggered = async (
  tx: CloudDatabase,
  dispatched: DispatchedIssue,
  trigger: "issue_created" | { readonly labelsAdded: ReadonlyArray<string> },
  requestedByUserId: string | null,
): Promise<ReadonlyArray<DispatchRow>> => {
  const created = trigger === "issue_created";
  if (!created && trigger.labelsAdded.length === 0) return [];
  const rules = await tx
    .select()
    .from(issueDispatchRules)
    .where(
      and(
        eq(issueDispatchRules.scopeId, dispatched.scope.id),
        eq(issueDispatchRules.enabled, true),
        eq(issueDispatchRules.triggerType, created ? "issue_created" : "label_added"),
        created
          ? undefined
          : inArray(
              sql`lower(${issueDispatchRules.triggerLabel})`,
              trigger.labelsAdded.map((label) => label.toLowerCase()),
            ),
      ),
    )
    .orderBy(asc(issueDispatchRules.id))
    .for("key share");
  const queued: Array<DispatchRow> = [];
  for (const rule of rules) {
    // The issue is saved either way: a rule that cannot run must not stop people from filing one.
    if ((await ruleProblem(tx, rule, dispatched.issue.id, requestedByUserId)) !== undefined)
      continue;
    queued.push(
      await queueDispatch(tx, {
        dispatched,
        work: rule,
        triggerSource: "auto_rule",
        requestedByUserId,
      }),
    );
  }
  return queued;
};

export const toDispatch = (
  row: DispatchRow,
  { scopeKey, number }: { readonly scopeKey: ScopeRow["key"]; readonly number: number },
): CabriCodeIssueDispatch => ({
  id: row.id,
  scopeKey,
  issueKey: `${scopeKey}-${number}` as CabriCodeIssueKey,
  environmentId: row.environmentId as EnvironmentId,
  status: row.status,
  triggerSource: row.triggerSource,
  createdAt: row.createdAt.toISOString(),
});

/** Ends what no machine will finish, or a rule would wait for it and never run on the issue again. */
export const failAbandonedDispatches = async (tx: CloudDatabase): Promise<void> => {
  const isLost = and(
    inArray(issueDispatches.status, ["dispatched", "running"]),
    lt(issueDispatches.dispatchedAt, sql`now() - interval '24 hours'`),
  );
  const isStranded = and(
    eq(issueDispatches.status, "queued"),
    sql`not exists (
      select 1 from ${environmentLinks} where ${environmentLinks.revokedAt} is null
        and ${environmentLinks.orgId} = ${issueDispatches.orgId}
        and ${environmentLinks.environmentId} = ${issueDispatches.environmentId}
        and ${environmentLinks.createdAt} <= ${issueDispatches.createdAt})`,
  );
  await tx
    .update(issueDispatches)
    .set({
      status: "failed",
      errorMessage: sql`case when ${issueDispatches.status} = 'queued'
        then 'The machine was unlinked before it took this.'
        else 'The machine did not report back within 24 hours.' end`,
      completedAt: sql`now()`,
      updatedAt: sql`now()`,
    })
    .where(
      inArray(
        issueDispatches.id,
        tx
          .select({ id: issueDispatches.id })
          .from(issueDispatches)
          .where(or(isLost, isStranded))
          .orderBy(asc(issueDispatches.id))
          .for("update", { skipLocked: true }),
      ),
    );
};
