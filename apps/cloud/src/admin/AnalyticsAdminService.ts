import type {
  CabriCodeAnalyticsQuery,
  CabriCodeAnalyticsSummary,
} from "@t3tools/contracts/cabricodeAdmin";
import {
  CabriCodeForbiddenError,
  type CabriCodeNotFoundError,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, between, countDistinct, eq, isNull, lte, max, sql, type SQL } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { currentDay } from "../analytics/utcDays.ts";
import { isActiveUser } from "../auth/organizations.ts";
import * as CloudDb from "../db.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import { orgSettings, usageRollups } from "../persistence/schema.ts";
import { type AdminCaller, makeResolveScope, within } from "./guards.ts";

const DEFAULT_DAYS = 30;

/** How much the orgs in the caller's reach use, from what their machines reported. */
export class AnalyticsAdminService extends Context.Service<
  AnalyticsAdminService,
  {
    readonly summary: (
      caller: AdminCaller,
      query: CabriCodeAnalyticsQuery,
    ) => Effect.Effect<
      CabriCodeAnalyticsSummary,
      CabriCodeForbiddenError | CabriCodeNotFoundError | CloudDb.CloudDbError
    >;
  }
>()("@cabricode/cloud/admin/AnalyticsAdminService") {}

/** Machines report what they like: an absurd total must not make the answer unreadable. */
export const readable = (total: number) => Math.min(total, Number.MAX_SAFE_INTEGER);
const total = (value: SQL, filter?: SQL) =>
  sql<number>`coalesce(sum(${value})${filter ? sql` filter (where ${filter})` : sql``}, 0)`.mapWith(
    (sum) => readable(Number(sum)),
  );
export const sumOf = <Row>(rows: ReadonlyArray<Row>, value: (row: Row) => number) =>
  readable(rows.reduce((sum, row) => sum + value(row), 0));

const allTokens = sql`${usageRollups.inputTokens} + ${usageRollups.outputTokens} + ${usageRollups.cacheReadTokens} + ${usageRollups.cacheWriteTokens}`;
/** Only the rows that `filter` matches, where it is given. */
export const usageTotals = (filter?: SQL) => ({
  turnCount: total(sql`${usageRollups.turnCount}`, filter),
  totalTokens: total(allTokens, filter),
  estimatedCostUsdMicros: total(sql`${usageRollups.estimatedCostUsdMicros}`, filter),
});
const NONE = { turnCount: 0, totalTokens: 0, estimatedCostUsdMicros: 0 };
const NEVER = { ...NONE, lastActiveDate: null };

type Usage = typeof NONE;
const byCost = (a: Usage, b: Usage) =>
  b.estimatedCostUsdMicros - a.estimatedCostUsdMicros ||
  b.totalTokens - a.totalTokens ||
  b.turnCount - a.turnCount;

export const layer = Layer.effect(
  AnalyticsAdminService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const resolveScope = makeResolveScope(db);

    return AnalyticsAdminService.of({
      summary: Effect.fn("AnalyticsAdminService.summary")(function* (caller, query) {
        const { orgId, days = DEFAULT_DAYS } = query;
        const scope = yield* resolveScope(caller, orgId);
        const day = yield* currentDay;
        const [since, today] = [day(1 - days), day()];
        const inWindow = between(usageRollups.bucketDate, since, today)!;
        const inScope = and(within(organization.id, scope), isNull(organization.suspendedAt));

        // One snapshot, so that the parts add up while machines report.
        const read = yield* db.transaction("admin-usage-summary", async (tx) => {
          await tx.execute(sql`set transaction isolation level repeatable read, read only`);
          const orgs = await tx
            .select({ reporting: orgSettings.usageReportingEnabled })
            .from(organization)
            .leftJoin(orgSettings, eq(orgSettings.orgId, organization.id))
            .where(inScope);
          const daily = await tx
            .select({
              date: usageRollups.bucketDate,
              activeUsers: countDistinct(usageRollups.userId),
              ...usageTotals(),
            })
            .from(usageRollups)
            .innerJoin(organization, eq(organization.id, usageRollups.orgId))
            .where(and(inScope, inWindow))
            .groupBy(usageRollups.bucketDate);
          const models = await tx
            .select({
              provider: usageRollups.provider,
              model: usageRollups.model,
              activeUsers: countDistinct(usageRollups.userId),
              inputTokens: total(sql`${usageRollups.inputTokens}`),
              outputTokens: total(sql`${usageRollups.outputTokens}`),
              cacheReadTokens: total(sql`${usageRollups.cacheReadTokens}`),
              cacheWriteTokens: total(sql`${usageRollups.cacheWriteTokens}`),
              ...usageTotals(),
            })
            .from(usageRollups)
            .innerJoin(organization, eq(organization.id, usageRollups.orgId))
            .where(and(inScope, inWindow))
            .groupBy(usageRollups.provider, usageRollups.model)
            .orderBy(asc(usageRollups.provider), asc(usageRollups.model));
          const people = await tx
            .selectDistinct({ userId: user.id, email: user.email, name: user.name })
            .from(member)
            .innerJoin(organization, eq(organization.id, member.organizationId))
            .innerJoin(user, eq(user.id, member.userId))
            .where(and(inScope, isActiveUser))
            .orderBy(asc(user.email), asc(user.id));
          const used = await tx
            .select({
              userId: usageRollups.userId,
              lastActiveDate: max(usageRollups.bucketDate),
              ...usageTotals(inWindow),
            })
            .from(usageRollups)
            .innerJoin(organization, eq(organization.id, usageRollups.orgId))
            .where(and(inScope, lte(usageRollups.bucketDate, today)))
            .groupBy(usageRollups.userId);
          return { orgs, daily, models, people, used };
        });
        if (orgId !== undefined && read.orgs.length === 0) {
          return yield* new CabriCodeForbiddenError({ detail: "The organization is suspended." });
        }

        const usageOf = new Map(read.used.map(({ userId, ...rest }) => [userId, rest]));
        const members = read.people
          .map((person) => {
            const { lastActiveDate, ...counts } = usageOf.get(person.userId) ?? NEVER;
            const active = lastActiveDate !== null && lastActiveDate >= since;
            return { ...person, active, ...counts, lastActiveDate };
          })
          .sort(byCost);
        const activeUsers = members.filter(({ active }) => active).length;
        const dayOf = new Map(read.daily.map((row) => [row.date, row]));
        return {
          scope: scope === null ? "instance" : "org",
          days,
          reportingEnabledOrgs: read.orgs.filter(({ reporting }) => reporting === true).length,
          totalOrgs: read.orgs.length,
          totals: {
            activeUsers,
            dormantUsers: members.length - activeUsers,
            totalMembers: members.length,
            totalTurns: sumOf(read.models, (row) => row.turnCount),
            inputTokens: sumOf(read.models, (row) => row.inputTokens),
            outputTokens: sumOf(read.models, (row) => row.outputTokens),
            cacheReadTokens: sumOf(read.models, (row) => row.cacheReadTokens),
            cacheWriteTokens: sumOf(read.models, (row) => row.cacheWriteTokens),
            totalTokens: sumOf(read.models, (row) => row.totalTokens),
            estimatedCostUsdMicros: sumOf(read.models, (row) => row.estimatedCostUsdMicros),
          },
          daily: Array.from({ length: days }, (_, index) => {
            const date = day(index + 1 - days);
            return dayOf.get(date) ?? { date, activeUsers: 0, ...NONE };
          }),
          byProviderModel: read.models.toSorted(byCost).map(({ totalTokens: _, ...row }) => row),
          members,
        };
      }),
    });
  }),
);
