import {
  type CabriCodeAuthError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  type CabriCodePrincipal,
  type CabriCodeRateLimitError,
  type CabriCodeUsageBucketInput,
  type CabriCodeUsageReportInput,
  type CabriCodeUsageReportResult,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { invalid, lockMemberships, makeTransaction } from "../admin/guards.ts";
import { isActiveUser } from "../auth/organizations.ts";
import { findRefusingOrgs, orgPolicyError } from "../auth/orgAccessPolicy.ts";
import { loadOrgSettings } from "../auth/orgSettings.ts";
import * as CloudDb from "../db.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import { usageRollups } from "../persistence/schema.ts";
import { enforceRateLimit } from "../rateLimits.ts";
import * as BudgetService from "./BudgetService.ts";
import { currentDay, isRealDay } from "./utcDays.ts";

const OLDEST_DAYS = 90;
/** A machine reports every 15 minutes, in as many requests as its buckets need. */
const RATE_LIMIT = { bucket: "usage-report", max: 60, windowSeconds: 600 };

const COUNTERS = [
  "turnCount",
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "estimatedCostUsdMicros",
] as const satisfies ReadonlyArray<keyof CabriCodeUsageBucketInput>;

/** The usage totals that machines and signed-in people send. Counts alone reach the database. */
export class UsageIngestService extends Context.Service<
  UsageIngestService,
  {
    /** Keeps the larger of what is stored and what arrives, and nothing without the org's opt-in. */
    readonly report: (
      principal: CabriCodePrincipal["Service"],
      input: CabriCodeUsageReportInput,
    ) => Effect.Effect<
      CabriCodeUsageReportResult,
      | CabriCodeAuthError
      | CabriCodeForbiddenError
      | CabriCodeNotFoundError
      | CabriCodeValidationError
      | CabriCodeRateLimitError
      | CloudDb.CloudDbError
    >;
  }
>()("@cabricode/cloud/analytics/UsageIngestService") {}

const forbidden = (detail: string) => new CabriCodeForbiddenError({ detail });

/** Which machine and org a report is about, from the credential where that says so. */
const resolveSource = Effect.fnUntraced(function* (
  { environment, viaApiKey }: CabriCodePrincipal["Service"],
  input: CabriCodeUsageReportInput,
) {
  if (viaApiKey) {
    return yield* forbidden(
      "API keys cannot report usage. Use a session or the machine's own credential.",
    );
  }
  if (environment) {
    if (
      (input.environmentId ?? environment.environmentId) !== environment.environmentId ||
      (input.orgId ?? environment.orgId) !== environment.orgId
    ) {
      return yield* forbidden("A machine can only report for itself.");
    }
    return environment;
  }
  const { environmentId, orgId } = input;
  if (environmentId === undefined || orgId === undefined) {
    return yield* invalid("Name the organization and the environment.");
  }
  return { environmentId, orgId };
});

/**
 * One row per person, day, provider and model, because a statement cannot change a row twice. In
 * one order for everyone, or two reports of the same machine could wait for each other.
 */
const toRows = (
  buckets: ReadonlyArray<CabriCodeUsageBucketInput>,
  source: { readonly orgId: string; readonly environmentId: string; readonly userId: string },
) => {
  const rows = new Map<string, typeof usageRollups.$inferInsert>();
  for (const { actorUserId: userId = source.userId, ...bucket } of buckets) {
    if (COUNTERS.every((name) => bucket[name] === 0)) continue;
    const key = JSON.stringify([userId, bucket.bucketDate, bucket.provider, bucket.model]);
    const row = { ...source, userId, ...bucket };
    const held = rows.get(key);
    for (const name of COUNTERS) row[name] = Math.max(row[name], held?.[name] ?? 0);
    rows.set(key, row);
  }
  return [...rows].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, row]) => row);
};

export const layer = Layer.effect(
  UsageIngestService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const budgets = yield* BudgetService.BudgetService;
    const transaction = makeTransaction(db);

    return UsageIngestService.of({
      report: Effect.fn("UsageIngestService.report")(function* (principal, input) {
        const { orgId, environmentId } = yield* resolveSource(principal, input);
        yield* enforceRateLimit(
          db,
          {
            ...RATE_LIMIT,
            subject: principal.environment
              ? `machine:${principal.userId}:${environmentId}`
              : principal.userId,
          },
          "Usage was reported too often. Try again later.",
        );
        const day = yield* currentDay;
        const [oldest, newest] = [day(-OLDEST_DAYS), day(1)];
        for (const { bucketDate } of input.buckets) {
          if (!isRealDay(bucketDate)) return yield* invalid(`${bucketDate} is not a date.`);
          if (bucketDate < oldest || bucketDate > newest) {
            return yield* invalid(`Usage can be reported for ${oldest} to ${newest}.`);
          }
        }
        // The caller too, whose own standing counts even when every bucket is someone else's.
        const people = [
          ...new Set([
            principal.userId,
            ...input.buckets.flatMap(({ actorUserId }) => actorUserId ?? []),
          ]),
        ];
        // Nobody signed in may speak for someone else; only the machine knows who used it.
        if (!principal.environment && people.some((userId) => userId !== principal.userId)) {
          return yield* forbidden("You can only report your own usage.");
        }

        const result = yield* transaction("report-usage", async (tx) => {
          const [org] = await tx
            .select({ suspendedAt: organization.suspendedAt })
            .from(organization)
            .where(eq(organization.id, orgId))
            .for("share");
          await lockMemberships(tx, orgId, people);
          const accounts = await tx
            .select({ id: user.id })
            .from(user)
            .where(and(inArray(user.id, people), isActiveUser))
            .orderBy(asc(user.id))
            .for("share");
          const members = await tx
            .select({ userId: member.userId })
            .from(member)
            .where(and(eq(member.organizationId, orgId), inArray(member.userId, people)));
          const isActive = (userId: string) => accounts.some(({ id }) => id === userId);
          const isMember = (userId: string) => members.some((row) => row.userId === userId);
          if (principal.environment) {
            if (org?.suspendedAt !== null || !isActive(principal.userId)) {
              return forbidden("The organization or the machine's owner is suspended.");
            }
            // The owner needs no membership: the link already says that the machine is theirs.
            if (people.some((id) => id !== principal.userId && !(isActive(id) && isMember(id)))) {
              return forbidden(
                "Usage can only be reported for active members of the organization.",
              );
            }
          } else if (
            org?.suspendedAt !== null ||
            !isActive(principal.userId) ||
            !isMember(principal.userId)
          ) {
            return new CabriCodeNotFoundError({ detail: "Organization not found." });
          }
          const [refusing] = await findRefusingOrgs(
            tx,
            principal.userId,
            principal.signIn,
            eq(organization.id, orgId),
          );
          if (refusing) return orgPolicyError(refusing.code);
          const { usageReportingEnabled } = await loadOrgSettings(tx, orgId);
          if (!usageReportingEnabled) return { accepted: 0, reportingEnabled: false };
          const rows = toRows(input.buckets, { orgId, environmentId, userId: principal.userId });
          if (rows.length > 0) {
            const columns = COUNTERS.map((name) => {
              const column = usageRollups[name];
              return { name, column, incoming: sql`excluded.${sql.identifier(column.name)}` };
            });
            await tx
              .insert(usageRollups)
              .values(rows)
              .onConflictDoUpdate({
                target: [
                  usageRollups.orgId,
                  usageRollups.userId,
                  usageRollups.environmentId,
                  usageRollups.bucketDate,
                  usageRollups.provider,
                  usageRollups.model,
                ],
                set: {
                  ...Object.fromEntries(
                    columns.map(({ name, column, incoming }) => [
                      name,
                      sql`greatest(${column}, ${incoming})`,
                    ]),
                  ),
                  updatedAt: sql`now()`,
                },
                // Most of what a machine repeats has not changed, and needs no new row version.
                setWhere: or(
                  ...columns.map(({ column, incoming }) => sql`${incoming} > ${column}`),
                )!,
              });
          }
          return { accepted: rows.length, reportingEnabled: true };
        });
        const month = day().slice(0, 7);
        const spenders = input.buckets.flatMap(({ bucketDate, actorUserId = principal.userId }) =>
          bucketDate.startsWith(month) ? [actorUserId] : [],
        );
        if (result.accepted > 0 && spenders.length > 0) {
          // The usage is stored whatever happens here, and the next report looks again.
          yield* budgets
            .evaluate(orgId, [...new Set(spenders)])
            .pipe(Effect.catch((error) => Effect.logWarning("Checking budgets failed", error)));
        }
        return result;
      }),
    });
  }),
);
