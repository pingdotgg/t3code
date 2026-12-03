import {
  KinGithubTrigger,
  type KinCacheDailyInput,
  type KinCacheDailyResult,
  type KinOrgId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { ServerConfig } from "../../config.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as UsageService from "../../usage/UsageService.ts";
import { dayIn } from "../work/money.ts";
import { ownerZone, startOfDay } from "../work/recordRows.ts";

type Tokens = KinCacheDailyResult["tokens"];
type WakeUsage = NonNullable<KinCacheDailyResult["byWake"]>[number];
type RoadUsage = NonNullable<KinCacheDailyResult["otherRoads"]>[number];
type UsageByKind = Omit<KinCacheDailyResult["upkeep"], "byKind">;
type Counts = {
  readonly kind: string;
  readonly sent: string | null;
  readonly reason: string | null;
  readonly counted: number;
  readonly throwaway: number;
  readonly forkMissed: number;
  readonly count: number;
  readonly withoutUsage: number;
  readonly failedOrWithoutUsage: number;
  readonly budgetUnits: number;
};
type Metered = Tokens & {
  readonly cacheWrite1h: number;
  readonly kind: string;
  readonly model: string;
  readonly reportedCostUsd: number | null;
};

type Breakdown = Omit<Metered, "model" | "reportedCostUsd"> & {
  readonly scope: "wake" | "road";
  readonly model: string | null;
  readonly count: number;
  readonly carried: number;
  readonly forkMissed: number;
  readonly fresh: number;
  readonly postedNothing: number;
  readonly withoutUsage: number;
};

export class KinCacheDaily extends Context.Service<
  KinCacheDaily,
  {
    readonly day: (
      input: KinCacheDailyInput & { readonly orgId: KinOrgId },
    ) => Effect.Effect<KinCacheDailyResult, SqlError>;
  }
>()("t3/kin/host/cacheDaily/KinCacheDaily") {}

const zeroTokens = (): Tokens => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
const empty = (): UsageByKind => ({
  count: 0,
  failedOrWithoutUsage: 0,
  tokens: zeroTokens(),
  budgetUnits: 0,
  costUsd: 0,
});
const addTokens = (a: Tokens, b: Tokens): Tokens => ({
  input: a.input + b.input,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  output: a.output + b.output,
});
const addCost = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);

// The wake-up writer's provider ledger includes cache reads and writes in input; the upkeep SDK
// writes the four disjoint counts directly. Local commands and context-size fallbacks aren't usage.
const meteredLedger = `CASE WHEN u.type = 'object' THEN
  json_extract(u.value, '$.turnTokenUsage.usageStatus') IN ('complete', 'partial')
  AND COALESCE(json_extract(u.value, '$.turnTokenUsage.localCommand'), 0) = 0
  AND COALESCE(json_extract(u.value, '$.turnTokenUsage.inputTokens'),
    json_extract(u.value, '$.turnTokenUsage.cachedInputTokens'),
    json_extract(u.value, '$.turnTokenUsage.cacheCreationTokens'),
    json_extract(u.value, '$.turnTokenUsage.outputTokens')) IS NOT NULL ELSE 0 END`;
const ledgerRows = `json_each(CASE WHEN json_type(w.tokens_json) = 'array' THEN w.tokens_json END) u`;
const ledgerMetrics = `CASE WHEN json_array_length(u.value, '$.turnTokenUsage.models') = 1
    THEN COALESCE(json_extract(u.value, '$.turnTokenUsage.models[0]'), w.model)
    ELSE w.model END AS model,
  MAX(0, COALESCE(json_extract(u.value, '$.turnTokenUsage.inputTokens'), 0)
    - COALESCE(json_extract(u.value, '$.turnTokenUsage.cachedInputTokens'), 0)
    - COALESCE(json_extract(u.value, '$.turnTokenUsage.cacheCreationTokens'), 0)) AS input,
  COALESCE(json_extract(u.value, '$.turnTokenUsage.cachedInputTokens'), 0) AS cached,
  COALESCE(json_extract(u.value, '$.turnTokenUsage.cacheCreationTokens'), 0) AS written,
  -- The cache lifetime Claude's adapter saw written; Avalon Flow's owner seat asks for an hour.
  CASE WHEN json_extract(u.value, '$.tokenUsage.promptCacheTtlMs') >= 3600000
    THEN COALESCE(json_extract(u.value, '$.turnTokenUsage.cacheCreationTokens'), 0)
    ELSE 0 END AS written1h,
  COALESCE(json_extract(u.value, '$.turnTokenUsage.outputTokens'), 0) AS output`;
const sumTokens = `SUM(input) AS input, SUM(cached) AS "cacheRead",
  SUM(written) AS "cacheWrite", SUM(written1h) AS "cacheWrite1h", SUM(output) AS output`;

const meteredRaw = `json_type(w.tokens_json, '$.input') IN ('integer', 'real') AND w.kind <> 'turn'`;
// A compaction is stored as an upkeep row (sessionCompaction.ts) but is its own kind here.
const kindOf = `CASE WHEN w.kind = 'upkeep' AND json_extract(w.carry_json, '$.action') = 'compaction'
  THEN 'compaction' ELSE w.kind END`;

const forkMissOf = `json_extract(w.carry_json, '$.sent') = 'fork'
  AND json_type(w.carry_json, '$.missed') IS 'true'`;

const readDay = Effect.fn("KinCacheDaily.readDay")(function* (
  orgId: KinOrgId,
  requested: string | undefined,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const zone = yield* ownerZone(orgId);
  const localDate = requested ?? dayIn(now, zone);
  const from = startOfDay(localDate, zone);
  // The next day's start, not this one plus 24 hours: a day whose midnight is skipped is shorter.
  const next = DateTime.formatIsoDate(DateTime.add(DateTime.makeUnsafe(localDate), { days: 1 }));
  const until = startOfDay(next, zone);
  // A wake-up that ended before starting a run sent nothing. A turn that ran and then failed is
  // not a turn, but what it sent was charged, so its tokens and spend count.
  const inDay = sql`w.org_id = ${orgId} AND w.started_at >= ${from} AND w.started_at < ${until}
    AND (w.kind <> 'turn' OR (w.run_id IS NOT NULL AND w.status <> 'running'))`;

  const counts = yield* sql<Counts>`
    WITH activity AS (
      SELECT ${sql.literal(kindOf)} AS kind, w.status, w.ended_at, c.units,
        CASE WHEN w.kind <> 'turn' OR w.status = 'completed' THEN 1 ELSE 0 END AS counted,
        CASE WHEN w.kind = 'turn' THEN json_extract(w.carry_json, '$.sent') END AS sent,
        json_type(w.carry_json, '$.throwaway') = 'true' AS throwaway,
        ${sql.literal(forkMissOf)} AS fork_missed,
        CASE WHEN w.kind = 'turn' AND json_extract(w.carry_json, '$.sent') = 'fresh'
          AND json_type(w.carry_json, '$.reason') = 'text' THEN json_extract(w.carry_json, '$.reason')
        END AS reason,
        CASE WHEN ${sql.literal(meteredRaw)} OR EXISTS (
          SELECT 1 FROM ${sql.literal(ledgerRows)}
          WHERE ${sql.literal(meteredLedger)}
        ) THEN 1 ELSE 0 END AS metered
      FROM kin_wakeups w
      LEFT JOIN kin_budget_charges c ON c.org_id = w.org_id AND c.wakeup_id = w.wakeup_id
      WHERE ${inDay}
    )
    SELECT kind, sent, reason, counted, COUNT(*) AS count, SUM(1 - metered) AS "withoutUsage",
      COUNT(*) FILTER (WHERE throwaway) AS throwaway,
      COUNT(*) FILTER (WHERE fork_missed) AS "forkMissed",
      SUM(CASE WHEN status NOT IN ('running', 'completed')
        OR (ended_at IS NOT NULL AND metered = 0) THEN 1 ELSE 0 END) AS "failedOrWithoutUsage",
      COALESCE(SUM(units), 0) AS "budgetUnits"
    FROM activity GROUP BY kind, sent, reason, counted ORDER BY kind, sent, reason, counted`;

  const metered = yield* sql<Metered>`
    WITH wakeups AS MATERIALIZED (
      SELECT ${sql.literal(kindOf)} AS kind, w.model, w.tokens_json FROM kin_wakeups w WHERE ${inDay}
    ), usage AS (
      SELECT w.kind, w.model,
        json_extract(w.tokens_json, '$.input') AS input,
        COALESCE(json_extract(w.tokens_json, '$.read'), 0) AS cached,
        COALESCE(json_extract(w.tokens_json, '$.written'), 0) AS written,
        -- Keep-warm and compaction requests are only sent on an hour's cache (sessionUpkeepQuery.ts).
        CASE WHEN w.kind IN ('upkeep', 'compaction') THEN COALESCE(json_extract(w.tokens_json, '$.written'), 0)
          ELSE 0 END AS written1h,
        COALESCE(json_extract(w.tokens_json, '$.output'), 0) AS output,
        json_extract(w.tokens_json, '$.cost') AS reported
      FROM wakeups w WHERE ${sql.literal(meteredRaw)}
      UNION ALL
      SELECT w.kind, ${sql.literal(ledgerMetrics)}, NULL AS reported
      FROM wakeups w, ${sql.literal(ledgerRows)}
      WHERE ${sql.literal(meteredLedger)}
    )
    SELECT kind, model, ${sql.literal(sumTokens)}, SUM(reported) AS "reportedCostUsd"
    FROM usage GROUP BY kind, model, reported IS NOT NULL ORDER BY kind, model, reported IS NOT NULL`;
  const breakdown = yield* sql<Breakdown>`
    WITH activity AS MATERIALIZED (
      SELECT 'wake' AS scope,
        CASE e.tag
          -- Check-ins and rules can also carry outside-arrival metadata.
          WHEN 'pulse' THEN CASE
            WHEN NOT json_valid(e.json) THEN 'pulse.other'
            WHEN json_type(e.json, '$.checkIn') IS NOT NULL THEN 'pulse.check_in'
            WHEN json_type(e.json, '$.rule') IS NOT NULL THEN 'pulse.mail_rule'
            WHEN json_type(e.json, '$.arrivalId') IS NOT NULL OR json_type(e.json, '$.outside') IS NOT NULL
              THEN 'pulse.outside'
            ELSE 'pulse.other' END
          WHEN 'github' THEN CASE
            WHEN json_valid(e.json) THEN CASE
              WHEN json_extract(e.json, '$.eventName') IN ${sql.in(KinGithubTrigger.fields.kind.literals)}
                THEN 'github.' || json_extract(e.json, '$.eventName')
              ELSE 'github' END
            ELSE 'github' END
          ELSE COALESCE(e.tag, 'unknown')
        END AS kind,
        w.status = 'completed' AS counted, w.posted_at IS NULL AS silent,
        json_extract(w.carry_json, '$.sent') AS sent, ${sql.literal(forkMissOf)} AS fork_missed,
        w.model, w.tokens_json
      FROM kin_wakeups w
      -- The queue stores its first claim first, and only appends later steering claims.
      LEFT JOIN kin_events e ON e.org_id = w.org_id
        AND e.event_id = CASE WHEN json_valid(w.event_ids) THEN json_extract(w.event_ids, '$[0]') END
      WHERE w.kind = 'turn' AND ${inDay}
      UNION ALL
      SELECT 'road', 'helpers', 1, 0, NULL, 0, '', tokens_json
      FROM kin_task_charges WHERE org_id = ${orgId} AND day = ${localDate}
      UNION ALL
      SELECT 'road', 'dream', 1, 0, NULL, 0, '', tokens_json
      FROM kin_dream_charges WHERE org_id = ${orgId} AND day = ${localDate}
    ), usage AS (
      SELECT w.scope, w.kind, ${sql.literal(ledgerMetrics)}
      FROM activity w, ${sql.literal(ledgerRows)} WHERE ${sql.literal(meteredLedger)}
    )
    SELECT scope, kind, NULL AS model,
      COUNT(*) FILTER (WHERE counted) AS count,
      COUNT(*) FILTER (WHERE counted AND sent IN ('carried', 'refill', 'fork') AND NOT fork_missed) AS carried,
      COUNT(*) FILTER (WHERE counted AND fork_missed) AS "forkMissed",
      COUNT(*) FILTER (WHERE counted AND sent = 'fresh') AS fresh,
      COUNT(*) FILTER (WHERE counted AND silent) AS "postedNothing",
      COUNT(*) FILTER (WHERE counted AND NOT EXISTS (
        SELECT 1 FROM ${sql.literal(ledgerRows)} WHERE ${sql.literal(meteredLedger)}
      )) AS "withoutUsage",
      0 AS input, 0 AS "cacheRead", 0 AS "cacheWrite", 0 AS "cacheWrite1h", 0 AS output
    FROM activity w GROUP BY scope, kind
    UNION ALL
    SELECT scope, kind, model, 0, 0, 0, 0, 0, 0, ${sql.literal(sumTokens)}
    FROM usage GROUP BY scope, kind, model
    ORDER BY scope, kind, model`;
  return { localDate, counts, metered, breakdown };
});

const priceInput = ({
  model,
  input,
  cacheRead,
  cacheWrite,
  cacheWrite1h,
  output,
  reportedCostUsd,
}: Omit<Metered, "kind">) => ({
  model,
  cacheCreation1hTokens: cacheWrite1h,
  totals: {
    uncachedInputTokens: input,
    cachedInputTokens: cacheRead,
    cacheCreationTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: 0,
  },
  reportedCostUsd,
});

const splitUsage = Effect.fn("KinCacheDaily.splitUsage")(function* (
  usage: UsageService.UsageService["Service"],
  rows: ReadonlyArray<Breakdown>,
) {
  const priceInputs = rows.flatMap((row) =>
    row.model === null || row.model === ""
      ? []
      : [priceInput({ ...row, model: row.model, reportedCostUsd: null })],
  );
  const prices = yield* usage
    .priceAggregatedUsage(priceInputs)
    .pipe(Effect.orElseSucceed(() => []));
  let nextPrice = 0;
  const wakes = new Map<string, WakeUsage>();
  const emptyRoad = (kind: RoadUsage["kind"]): RoadUsage => ({
    kind,
    threads: 0,
    tokens: zeroTokens(),
    costUsd: 0,
  });
  const roads = { helpers: emptyRoad("helpers"), dream: emptyRoad("dream") };
  for (const row of rows) {
    // NULL marks the count row; an empty model marks metered tokens that can't be priced.
    const costUsd =
      row.model === null
        ? row.withoutUsage > 0
          ? null
          : 0
        : row.model === ""
          ? null
          : (prices[nextPrice++] ?? null);
    if (row.scope === "wake") {
      const prior = wakes.get(row.kind);
      const forkMissed = (prior?.forkMissed ?? 0) + row.forkMissed;
      wakes.set(row.kind, {
        kind: row.kind,
        turns: (prior?.turns ?? 0) + row.count,
        carried: (prior?.carried ?? 0) + row.carried,
        ...(forkMissed === 0 ? {} : { forkMissed }),
        fresh: (prior?.fresh ?? 0) + row.fresh,
        postedNothing: (prior?.postedNothing ?? 0) + row.postedNothing,
        tokens: addTokens(prior?.tokens ?? zeroTokens(), row),
        costUsd: addCost(prior === undefined ? 0 : prior.costUsd, costUsd),
      });
    } else if (row.kind === "helpers" || row.kind === "dream") {
      const prior = roads[row.kind];
      roads[row.kind] = {
        ...prior,
        threads: prior.threads + row.count,
        tokens: addTokens(prior.tokens, row),
        costUsd: addCost(prior.costUsd, costUsd),
      };
    }
  }
  return { byWake: [...wakes.values()], otherRoads: [roads.helpers, roads.dream] };
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const usage = yield* UsageService.UsageService;
  const day: KinCacheDaily["Service"]["day"] = Effect.fn("KinCacheDaily.day")(function* ({
    orgId,
    localDate: requested,
  }) {
    const now = yield* Clock.currentTimeMillis;
    const { localDate, counts, metered, breakdown } = yield* NodeSqliteClient.readOnly(
      sql.withTransaction(
        readDay(orgId, requested, now).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
      ),
    );
    // Keep road-only models from refreshing the rate card before the legacy figure is priced.
    const prices = yield* usage
      .priceAggregatedUsage(metered.map(priceInput))
      .pipe(Effect.orElseSucceed(() => metered.map(() => null)));

    const byKind = new Map<string, UsageByKind>([["turn", empty()]]);
    const reasons = new Map<string, number>();
    let carried = 0;
    let fresh = 0;
    let forked = 0;
    let forkMissed = 0;
    let throwaway = 0;
    let turnsWithoutUsage = 0;
    for (const row of counts) {
      const prior = byKind.get(row.kind) ?? empty();
      if (row.counted === 0) {
        byKind.set(row.kind, { ...prior, budgetUnits: prior.budgetUnits + row.budgetUnits });
        continue;
      }
      byKind.set(row.kind, {
        ...prior,
        count: prior.count + row.count,
        failedOrWithoutUsage: prior.failedOrWithoutUsage + row.failedOrWithoutUsage,
        budgetUnits: prior.budgetUnits + row.budgetUnits,
      });
      if (row.kind !== "turn") continue;
      turnsWithoutUsage += row.withoutUsage;
      if (row.sent === "carried" || row.sent === "refill" || row.sent === "fork")
        carried += row.count - row.forkMissed;
      if (row.sent === "fork") forked += row.count;
      forkMissed += row.forkMissed;
      throwaway += row.throwaway;
      if (row.sent !== "fresh") continue;
      fresh += row.count;
      if (row.reason !== null) reasons.set(row.reason, (reasons.get(row.reason) ?? 0) + row.count);
    }
    for (const [index, row] of metered.entries()) {
      const prior = byKind.get(row.kind) ?? empty();
      byKind.set(row.kind, {
        ...prior,
        tokens: addTokens(prior.tokens, row),
        costUsd: addCost(prior.costUsd, prices[index] ?? null),
      });
    }
    const turn = byKind.get("turn") ?? empty();
    byKind.delete("turn");
    const kinds = Array.from(byKind, ([kind, totals]) => ({ kind, ...totals }));
    const upkeep = kinds.reduce<UsageByKind>(
      (acc, row) => ({
        count: acc.count + row.count,
        failedOrWithoutUsage: acc.failedOrWithoutUsage + row.failedOrWithoutUsage,
        budgetUnits: acc.budgetUnits + row.budgetUnits,
        tokens: addTokens(acc.tokens, row.tokens),
        costUsd: addCost(acc.costUsd, row.costUsd),
      }),
      empty(),
    );
    const { input, cacheRead, cacheWrite } = turn.tokens;
    const incoming = input + cacheRead + cacheWrite;
    const turnCostUsd = turnsWithoutUsage > 0 ? null : turn.costUsd;
    const combined = addCost(turnCostUsd, upkeep.costUsd);
    return {
      localDate,
      turns: turn.count,
      turnsWithoutUsage,
      tokens: turn.tokens,
      readShare: incoming === 0 ? null : cacheRead / incoming,
      carried,
      fresh,
      freshByReason: Object.fromEntries(reasons),
      ...(forked === 0 ? {} : { forked }),
      ...(forkMissed === 0 ? {} : { forkMissed }),
      ...(throwaway === 0 ? {} : { throwaway }),
      turnBudgetUnits: turn.budgetUnits,
      turnCostUsd,
      costPerTurnUsd: turn.count === 0 || combined === null ? null : combined / turn.count,
      upkeep: { ...upkeep, byKind: kinds },
      ...(yield* splitUsage(usage, breakdown)),
    };
  });
  return KinCacheDaily.of({ day });
});

export const layer = Layer.effect(KinCacheDaily, make);

const LOG_DELAY_MS = 5 * 60_000;

export const job = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const cache = yield* KinCacheDaily;
    const marks = yield* KeyValueStore.KeyValueStore;
    const scheduler = yield* Scheduler.Scheduler;
    const seen = new Map<KinOrgId, string>();
    let nextCheck = 0;
    const logOrg = Effect.fn("KinCacheDaily.logOrg")(function* (orgId: KinOrgId, now: number) {
      const zone = yield* ownerZone(orgId);
      const today = dayIn(now, zone);
      const midnight = startOfDay(today, zone);
      if (now < midnight + LOG_DELAY_MS) return;
      const yesterday = DateTime.formatIsoDate(
        DateTime.subtract(DateTime.makeUnsafe(today), { days: 1 }),
      );
      const logged = seen.get(orgId) ?? (yield* marks.get(orgId));
      if (logged !== undefined && logged >= yesterday) {
        seen.set(orgId, logged);
        return;
      }
      const figure = yield* cache.day({ orgId, localDate: yesterday });
      // The scheduler serializes this source. Remember the day before emitting so restarts don't replay it.
      yield* marks
        .set(orgId, yesterday)
        .pipe(
          Effect.andThen(
            Effect.logInfo("kin.cache.daily", figure).pipe(Effect.annotateLogs({ orgId })),
          ),
          Effect.uninterruptible,
        );
    });
    yield* scheduler.register(
      "kin-cache-daily",
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (now < nextCheck) return;
        nextCheck = now + 60_000;
        const orgs = yield* sql<{
          orgId: KinOrgId;
        }>`SELECT org_id AS "orgId" FROM kin_orgs ORDER BY org_id`;
        for (const { orgId } of orgs) {
          yield* logOrg(orgId, now).pipe(
            Effect.catch(() => Effect.logWarning("Kin daily cache figure failed", { orgId })),
          );
        }
      }),
    );
  }),
);

export const jobLayer = job.pipe(
  Layer.provide(layer),
  Layer.provide(
    Layer.unwrap(
      Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig;
        const path = yield* Path.Path;
        return KeyValueStore.layerFileSystem(path.join(stateDir, "kin-cache-daily"));
      }),
    ),
  ),
  Layer.catch(() =>
    Layer.effectDiscard(Effect.logWarning("Kin daily cache figure could not be scheduled")),
  ),
);
