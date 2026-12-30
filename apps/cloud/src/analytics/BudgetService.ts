import type {
  CABRICODE_BUDGET_EVENTS,
  CabriCodeAdminBudget,
  CabriCodeAdminBudgetCreateInput,
  CabriCodeAdminBudgetUpdateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import type {
  CabriCodeBudgetNotice,
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeOrgId,
  CabriCodePrincipal,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, between, eq, inArray, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { readable, sumOf, usageTotals } from "../admin/AnalyticsAdminService.ts";
import {
  type AdminCaller,
  conflict,
  invalid,
  isForbidden,
  isRefusal,
  lockActiveHolder,
  lockActiveOrg,
  lockCaller,
  lockMemberships,
  lockTeam,
  makeRequireOrg,
  makeTransaction,
  managesOrg,
  notFound,
} from "../admin/guards.ts";
import { recordAudit } from "../auth/audit.ts";
import * as CloudDb from "../db.ts";
import * as IssueAccess from "../issues/IssueAccess.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import { orgBudgets, teamMembers, teams, usageRollups } from "../persistence/schema.ts";
import { currentDay } from "./utcDays.ts";

type ReadError = CabriCodeForbiddenError | CabriCodeNotFoundError | CloudDb.CloudDbError;
type ChangeError = ReadError | CabriCodeConflictError;

interface BudgetTarget {
  readonly orgId: CabriCodeOrgId;
  readonly budgetId: string;
}

/**
 * What orgs, teams and people may spend in a UTC month, and who hears when they do. A budget only
 * tells: it never refuses work.
 */
export class BudgetService extends Context.Service<
  BudgetService,
  {
    readonly list: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<ReadonlyArray<CabriCodeAdminBudget>, ReadError>;
    readonly create: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeAdminBudgetCreateInput,
    ) => Effect.Effect<CabriCodeAdminBudget, ChangeError | CabriCodeValidationError>;
    readonly update: (
      caller: AdminCaller,
      target: BudgetTarget,
      input: CabriCodeAdminBudgetUpdateInput,
    ) => Effect.Effect<CabriCodeAdminBudget, ChangeError | CabriCodeValidationError>;
    readonly delete: (
      caller: AdminCaller,
      target: BudgetTarget,
    ) => Effect.Effect<void, ChangeError>;
    /** The budgets that cover the caller, show a banner, and are nearly or wholly used up. */
    readonly status: (
      principal: CabriCodePrincipal["Service"],
      orgId: string,
    ) => Effect.Effect<ReadonlyArray<CabriCodeBudgetNotice>, IssueAccess.AccessError>;
    /** Alerts about the budgets that cover these people. Call once their usage is committed. */
    readonly evaluate: (
      orgId: string,
      userIds: ReadonlyArray<string>,
    ) => Effect.Effect<void, CloudDb.CloudDbError>;
  }
>()("@cabricode/cloud/analytics/BudgetService") {}

const currentMonth = Effect.map(currentDay, (day) => day().slice(0, 7));

const selectBudgets = (tx: CloudDb.CloudDatabase, match: SQL | undefined) =>
  tx
    .select({
      budget: orgBudgets,
      // Falls back to the id, as when someone reads while the team is deleted.
      scopeLabel: sql<string>`coalesce(case ${orgBudgets.scopeType} when 'org' then ${organization.name} when 'team' then ${teams.name} else ${user.email} end, ${orgBudgets.scopeId})`,
      personName: user.name,
    })
    .from(orgBudgets)
    .innerJoin(organization, eq(organization.id, orgBudgets.orgId))
    .leftJoin(
      teams,
      and(
        eq(orgBudgets.scopeType, "team"),
        eq(teams.orgId, orgBudgets.orgId),
        eq(sql`${teams.id}::text`, orgBudgets.scopeId),
      ),
    )
    .leftJoin(user, and(eq(orgBudgets.scopeType, "user"), eq(user.id, orgBudgets.scopeId)))
    .where(match)
    .orderBy(asc(orgBudgets.id));

type BudgetRow = typeof orgBudgets.$inferSelect;

/** The org's own budget, and those of the people and teams named. */
const covering = (
  orgId: string,
  { userIds, teamIds }: { readonly userIds: ReadonlyArray<string>; readonly teamIds: string[] },
) =>
  and(
    eq(orgBudgets.orgId, orgId),
    eq(orgBudgets.enabled, true),
    or(
      eq(orgBudgets.scopeType, "org"),
      and(eq(orgBudgets.scopeType, "team"), inArray(orgBudgets.scopeId, teamIds)),
      and(eq(orgBudgets.scopeType, "user"), inArray(orgBudgets.scopeId, [...userIds])),
    ),
  );

const teamsWith = (tx: CloudDb.CloudDatabase, orgId: string, userIds: ReadonlyArray<string>) =>
  tx
    .select({ id: teams.id })
    .from(teams)
    .where(
      and(
        eq(teams.orgId, orgId),
        inArray(
          teams.id,
          tx
            .select({ id: teamMembers.teamId })
            .from(teamMembers)
            .where(inArray(teamMembers.userId, [...userIds])),
        ),
      ),
    )
    .orderBy(asc(teams.id));

/** Reads the org's month once, however many budgets there are, and adds it up for each. */
const measure = async (
  tx: CloudDb.CloudDatabase,
  { orgId, month }: { readonly orgId: string; readonly month: string },
  budgets: ReadonlyArray<BudgetRow>,
) => {
  if (budgets.length === 0) return () => spendOf([]);
  const used = await tx
    .select({ userId: usageRollups.userId, ...usageTotals() })
    .from(usageRollups)
    .where(
      and(
        eq(usageRollups.orgId, orgId),
        // Days compare as text, so every month may end on the 31st.
        between(usageRollups.bucketDate, `${month}-01`, `${month}-31`),
      ),
    )
    .groupBy(usageRollups.userId);
  const teamIds = budgets.flatMap(({ scopeType, scopeId }) =>
    scopeType === "team" && scopeId !== null ? [scopeId] : [],
  );
  const inTeams = await tx
    .select({ teamId: teamMembers.teamId, userId: teamMembers.userId })
    .from(teamMembers)
    .where(inArray(teamMembers.teamId, teamIds));
  const peopleOf = Map.groupBy(inTeams, ({ teamId }) => teamId);
  return ({ scopeType, scopeId }: BudgetRow) => {
    if (scopeType === "org") return spendOf(used);
    const people = new Set(
      scopeType === "user" ? [scopeId] : peopleOf.get(scopeId!)?.map(({ userId }) => userId),
    );
    return spendOf(used.filter(({ userId }) => people.has(userId)));
  };
};

const spendOf = (
  used: ReadonlyArray<{ readonly estimatedCostUsdMicros: number; readonly totalTokens: number }>,
) => ({
  currentUsdMicros: sumOf(used, (row) => row.estimatedCostUsdMicros),
  currentTokens: sumOf(used, (row) => row.totalTokens),
});

type Limits = Pick<BudgetRow, "monthlyUsdLimitMicros" | "monthlyTokenLimit" | "warnAtPercent">;
type Spend = ReturnType<typeof spendOf>;

/** Rounded down, so that 100% always means that the limit is reached. */
export const utilization = (limits: Limits, { currentUsdMicros, currentTokens }: Spend) => {
  const percent = (used: number, limit: number | null) =>
    limit === null ? 0 : readable(Math.floor((used * 100) / limit));
  const percentUsed = Math.max(
    percent(currentUsdMicros, limits.monthlyUsdLimitMicros),
    percent(currentTokens, limits.monthlyTokenLimit),
  );
  return {
    percentUsed,
    status:
      percentUsed >= 100
        ? ("exceeded" as const)
        : percentUsed >= limits.warnAtPercent
          ? ("warning" as const)
          : ("ok" as const),
  };
};

const viewBudgets = async (
  tx: CloudDb.CloudDatabase,
  at: { readonly orgId: string; readonly month: string },
  match?: SQL,
): Promise<ReadonlyArray<CabriCodeAdminBudget>> => {
  const rows = await selectBudgets(tx, and(eq(orgBudgets.orgId, at.orgId), match));
  const spent = await measure(
    tx,
    at,
    rows.map(({ budget }) => budget),
  );
  return rows.map(({ budget, scopeLabel }) => {
    const spend = spent(budget);
    return {
      id: budget.id,
      orgId: budget.orgId as CabriCodeOrgId,
      name: budget.name,
      scopeType: budget.scopeType,
      scopeId: budget.scopeId,
      scopeLabel,
      monthlyUsdLimitMicros: budget.monthlyUsdLimitMicros,
      monthlyTokenLimit: budget.monthlyTokenLimit,
      warnAtPercent: budget.warnAtPercent,
      softWallEnabled: budget.softWallEnabled,
      enabled: budget.enabled,
      ...spend,
      ...utilization(budget, spend),
      lastWarnMonth: budget.lastWarnMonth,
      lastExceededMonth: budget.lastExceededMonth,
      createdByUserId: budget.createdByUserId,
      createdAt: budget.createdAt.toISOString(),
      updatedAt: budget.updatedAt.toISOString(),
    };
  });
};

const NO_LIMIT = "Set a monthly limit in dollars, in tokens, or both.";

const inputProblem = (input: CabriCodeAdminBudgetCreateInput) => {
  if ((input.monthlyUsdLimitMicros ?? null) === null && (input.monthlyTokenLimit ?? null) === null)
    return NO_LIMIT;
  const named = (input.scopeId ?? null) !== null;
  if (input.scopeType === "org") {
    return named ? "A budget for the whole organization names no team or member." : undefined;
  }
  return named ? undefined : `Choose the ${input.scopeType === "team" ? "team" : "member"}.`;
};

/** The manager, and whom the budget is about, who stay until the transaction ends. */
const lockScope = async (
  tx: CloudDb.CloudDatabase,
  caller: AdminCaller,
  orgId: string,
  { scopeType, scopeId = null }: CabriCodeAdminBudgetCreateInput,
) => {
  const suspended = await lockActiveOrg(tx, orgId);
  if (suspended) return suspended;
  const person = scopeType === "user" && scopeId !== null ? scopeId : undefined;
  await lockMemberships(tx, orgId, [caller.principal.userId, ...(person ? [person] : [])]);
  const team =
    scopeType === "team" && scopeId !== null
      ? await lockTeam(tx, { orgId, teamId: scopeId }, "share")
      : undefined;
  const current = await lockCaller(tx, caller, managesOrg(orgId));
  if (isForbidden(current)) return current;
  if (scopeType === "team" && !team) return notFound("Team");
  if (person !== undefined) {
    const held = await tx
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.organizationId, orgId), eq(member.userId, person)));
    if (held.length === 0) return notFound("Member");
  }
  return undefined;
};

/** Take the caller's locks first. */
const lockBudget = async (tx: CloudDb.CloudDatabase, { orgId, budgetId }: BudgetTarget) => {
  const [row] = await tx
    .select()
    .from(orgBudgets)
    .where(and(eq(orgBudgets.id, budgetId), eq(orgBudgets.orgId, orgId)))
    .for("update");
  return row;
};

type BudgetEvent = (typeof CABRICODE_BUDGET_EVENTS)[number];

/** The alerts that are the first of their kind this month. The budget has to be locked. */
const dueAlerts = (
  { lastWarnMonth, lastExceededMonth }: BudgetRow,
  status: ReturnType<typeof utilization>["status"],
  month: string,
): ReadonlyArray<BudgetEvent> => {
  // Not merely another month: a slow one from last month must not undo this month's.
  const isDue = (last: string | null) => last === null || last < month;
  return [
    ...(status !== "ok" && isDue(lastWarnMonth) ? (["analytics.budget_warning"] as const) : []),
    ...(status === "exceeded" && isDue(lastExceededMonth)
      ? (["analytics.budget_exceeded"] as const)
      : []),
  ];
};

export const layer = Layer.effect(
  BudgetService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const access = yield* IssueAccess.IssueAccess;
    const transaction = makeTransaction(db);
    const requireOrg = makeRequireOrg(db);

    const audit = (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      action: "created" | "updated" | "deleted",
      { id, orgId }: Pick<BudgetRow, "id" | "orgId">,
      metadata: Readonly<Record<string, unknown>>,
    ) =>
      recordAudit(tx, {
        action: `budget.${action}`,
        orgId,
        actorUserId: caller.principal.userId,
        targetType: "budget",
        targetId: id,
        metadata,
        headers: caller.headers,
      });
    const described = (row: BudgetRow) => ({
      name: row.name,
      scopeType: row.scopeType,
      scopeId: row.scopeId,
      monthlyUsdLimitMicros: row.monthlyUsdLimitMicros,
      monthlyTokenLimit: row.monthlyTokenLimit,
      warnAtPercent: row.warnAtPercent,
    });

    return BudgetService.of({
      list: Effect.fn("BudgetService.list")(function* (caller, orgId) {
        yield* requireOrg(caller, orgId);
        const month = yield* currentMonth;
        return yield* db.run("admin-list-budgets", (tx) => viewBudgets(tx, { orgId, month }));
      }),

      create: Effect.fn("BudgetService.create")(function* (caller, orgId, input) {
        yield* requireOrg(caller, orgId);
        const problem = inputProblem(input);
        if (problem !== undefined) return yield* invalid(problem);
        const month = yield* currentMonth;
        return yield* transaction("admin-create-budget", async (tx) => {
          const refused = await lockScope(tx, caller, orgId, input);
          if (refused) return refused;
          const [row] = await tx
            .insert(orgBudgets)
            .values({ ...input, orgId, createdByUserId: caller.principal.userId })
            .onConflictDoNothing()
            .returning();
          if (!row) return conflict("There is a budget for this already. Change that one instead.");
          await audit(tx, caller, "created", row, described(row));
          return (await viewBudgets(tx, { orgId, month }, eq(orgBudgets.id, row.id)))[0]!;
        });
      }),

      update: Effect.fn("BudgetService.update")(function* (caller, target, input) {
        const { orgId } = target;
        yield* requireOrg(caller, orgId);
        const month = yield* currentMonth;
        return yield* transaction("admin-update-budget", async (tx) => {
          const locked = await lockActiveHolder(tx, caller, orgId);
          if (isRefusal(locked)) return locked;
          const row = await lockBudget(tx, target);
          if (!row) return notFound("Budget");
          const changed = Object.fromEntries(
            Object.entries(input).filter(
              ([name, value]) => value !== undefined && value !== Reflect.get(row, name),
            ),
          );
          const next = { ...row, ...changed };
          if (next.monthlyUsdLimitMicros === null && next.monthlyTokenLimit === null) {
            return invalid(NO_LIMIT);
          }
          if (Object.keys(changed).length > 0) {
            await tx
              .update(orgBudgets)
              .set({ ...changed, updatedAt: sql`now()` })
              .where(eq(orgBudgets.id, row.id));
            await audit(
              tx,
              caller,
              "updated",
              row,
              Object.fromEntries(
                Object.entries(changed).map(([name, to]) => [
                  name,
                  { from: Reflect.get(row, name), to },
                ]),
              ),
            );
          }
          return (await viewBudgets(tx, { orgId, month }, eq(orgBudgets.id, row.id)))[0]!;
        });
      }),

      delete: Effect.fn("BudgetService.delete")(function* (caller, target) {
        yield* requireOrg(caller, target.orgId);
        yield* transaction("admin-delete-budget", async (tx) => {
          const locked = await lockActiveHolder(tx, caller, target.orgId);
          if (isRefusal(locked)) return locked;
          const row = await lockBudget(tx, target);
          if (!row) return notFound("Budget");
          await tx.delete(orgBudgets).where(eq(orgBudgets.id, row.id));
          await audit(tx, caller, "deleted", row, described(row));
          return undefined;
        });
      }),

      status: Effect.fn("BudgetService.status")(function* (principal, orgId) {
        yield* access.requireOrg(principal, orgId, "read");
        const month = yield* currentMonth;
        return yield* db.run("read-budget-status", async (tx) => {
          const userIds = [principal.userId];
          const teamIds = (await teamsWith(tx, orgId, userIds)).map(({ id }) => id);
          const rows = await selectBudgets(
            tx,
            and(covering(orgId, { userIds, teamIds }), eq(orgBudgets.softWallEnabled, true)),
          );
          const spent = await measure(
            tx,
            { orgId, month },
            rows.map(({ budget }) => budget),
          );
          return rows.flatMap(({ budget, scopeLabel, personName }): CabriCodeBudgetNotice[] => {
            const spend = spent(budget);
            const { percentUsed, status } = utilization(budget, spend);
            if (status === "ok") return [];
            return [
              {
                budgetId: budget.id,
                scopeType: budget.scopeType,
                scopeLabel: personName ?? scopeLabel,
                status,
                month,
                monthlyUsdLimitMicros: budget.monthlyUsdLimitMicros,
                monthlyTokenLimit: budget.monthlyTokenLimit,
                ...spend,
                percentUsed,
              },
            ];
          });
        });
      }),

      evaluate: Effect.fn("BudgetService.evaluate")(function* (orgId, userIds) {
        const month = yield* currentMonth;
        yield* db.transaction("evaluate-budgets", async (tx) => {
          if (await lockActiveOrg(tx, orgId)) return;
          await lockMemberships(tx, orgId, userIds);
          const teamIds = (await teamsWith(tx, orgId, userIds).for("share")).map(({ id }) => id);
          // Going over 100% passes the warning too, so what has alerted to that is done.
          const due = await selectBudgets(
            tx,
            and(
              covering(orgId, { userIds, teamIds }),
              or(isNull(orgBudgets.lastExceededMonth), lt(orgBudgets.lastExceededMonth, month)),
            ),
          ).for("update", { of: orgBudgets });
          // After the locks, so that whoever comes last sees what everyone before them committed.
          const spent = await measure(
            tx,
            { orgId, month },
            due.map(({ budget }) => budget),
          );
          for (const { budget, scopeLabel } of due) {
            const spend = spent(budget);
            const { percentUsed, status } = utilization(budget, spend);
            const events = dueAlerts(budget, status, month);
            if (events.length === 0) continue;
            // Once for both: a second update of a row locks the account it names, which is too late.
            await tx
              .update(orgBudgets)
              .set({
                ...(events.includes("analytics.budget_warning") && { lastWarnMonth: month }),
                ...(events.includes("analytics.budget_exceeded") && { lastExceededMonth: month }),
              })
              .where(eq(orgBudgets.id, budget.id));
            for (const action of events) {
              await recordAudit(tx, {
                action,
                orgId,
                targetType: "budget",
                targetId: budget.id,
                metadata: { ...described(budget), scopeLabel, month, percentUsed, ...spend },
              });
            }
          }
        });
      }),
    });
  }),
);
