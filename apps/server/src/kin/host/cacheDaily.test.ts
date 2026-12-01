import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import { KinOrgId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as UsageService from "../../usage/UsageService.ts";
import { runKinMigrations } from "../persistence/KinMigrations.ts";
import * as CacheDaily from "./cacheDaily.ts";

const orgId = KinOrgId.make("tidewater");
const localDate = "2026-11-28";
const at = Date.parse("2026-11-28T12:00:00Z");
const ledger = (input = 100, cacheRead = 9800, cacheWrite = 100, output = 40, oneHour = false) =>
  JSON.stringify([
    {
      providerTurnId: "test-ledger",
      // Claude's adapter records the lifetime its request wrote; Kin's owner seat asks for an hour.
      ...(oneHour
        ? { tokenUsage: { usedTokens: 0, promptCacheTtlMs: 3_600_000, updatedAt: "" } }
        : {}),
      turnTokenUsage: {
        usageStatus: "complete",
        inputTokens: input + cacheRead + cacheWrite,
        cachedInputTokens: cacheRead,
        cacheCreationTokens: cacheWrite,
        outputTokens: output,
        models: ["fixture-native"],
      },
    },
  ]);

const seed = Effect.gen(function* () {
  yield* runKinMigrations();
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Tidewater Freight', '2026-11-15T00:00:00.000Z')`;
  yield* sql`INSERT INTO kin_trigger_settings VALUES (${orgId}, 'Asia/Kolkata', '08:00', '18:00',
    '02:00', 0, 1, '09:00', '{}')`;
  yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, access, created_at)
      VALUES ('rhea', ${orgId}, 'rhea', 'Rhea', 'owner', '2026-11-15T00:00:00.000Z')`;
  yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
    VALUES ('dispatch', ${orgId}, 'Dispatch', 'lead', 'rhea', '2026-11-15T00:00:00.000Z')`;
  yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
    VALUES ('rhea-dispatch', ${orgId}, 'direct', 'rhea-dispatch', 0, '2026-11-15T00:00:00.000Z')`;
  yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
    VALUES ('dispatch', ${orgId}, 'Dispatch', 0, '{}', '[]', 'rhea-dispatch')`;
});

const wake = Effect.fn("CacheDailyTest.wake")(function* (
  id: string,
  options: {
    readonly at?: number;
    readonly kind?: string;
    readonly status?: string;
    readonly tokens?: string | null;
    readonly sent?: "fresh" | "carried" | "refill";
    readonly reason?: string;
    /** Raw `carry_json`, as the compaction writer stores it. */
    readonly carry?: string;
    readonly units?: number;
    readonly eventIds?: readonly string[];
    readonly posted?: boolean;
    /** A wake-up that never started a model run has none. */
    readonly run?: string | null;
  } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const start = options.at ?? at;
  const status = options.status ?? "completed";
  const carry =
    options.carry ??
    (options.sent === undefined
      ? null
      : JSON.stringify({ sent: options.sent, reason: options.reason }));
  const kind = options.kind ?? "turn";
  const run = options.run === undefined ? (kind === "turn" ? `run-${id}` : null) : options.run;
  yield* sql`INSERT INTO kin_wakeups (org_id, wakeup_id, agent_id, model, started_at, ended_at,
    status, event_ids, kind, tokens_json, carry_json, run_id, posted_at)
    VALUES (${orgId}, ${id}, 'dispatch', 'fixture', ${start}, ${status === "running" ? null : start + 1000},
      ${status}, ${JSON.stringify(options.eventIds ?? [])}, ${kind},
      ${options.tokens === undefined ? ledger() : options.tokens}, ${carry}, ${run},
      ${options.posted === true ? start + 900 : null})`;
  if (options.units !== undefined) {
    yield* sql`INSERT INTO kin_budget (org_id, day) VALUES (${orgId}, ${localDate}) ON CONFLICT DO NOTHING`;
    yield* sql`INSERT INTO kin_budget_charges (org_id, wakeup_id, day, units, tokens_json)
      VALUES (${orgId}, ${id}, ${localDate}, ${options.units}, '[]')`;
  }
});

const event = Effect.fn("CacheDailyTest.event")(function* (
  id: string,
  tag: string,
  metadata: object = {},
  priority = "P2",
  receivedAt = at,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_events
      (org_id, event_id, agent_id, tag, priority, json, received_at, queued_at, state)
    VALUES (${orgId}, ${id}, 'dispatch', ${tag}, ${priority}, ${JSON.stringify(metadata)},
      ${receivedAt}, ${at}, 'done')`;
});

const services = CacheDaily.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  Layer.provide(
    Layer.mock(UsageService.UsageService)({
      priceAggregatedUsage: (rows) =>
        Effect.succeed(
          rows.map(
            ({ totals, cacheCreation1hTokens, reportedCostUsd }) =>
              reportedCostUsd ??
              (totals.uncachedInputTokens +
                totals.cacheCreationTokens +
                // An hour's write costs 1.6 times a five-minute one, as Claude's prices do.
                0.6 * (cacheCreation1hTokens ?? 0) +
                totals.outputTokens +
                totals.cachedInputTokens * 0.1) /
                100_000,
          ),
        ),
    }),
  ),
);

const figure = CacheDaily.KinCacheDaily.pipe(
  Effect.flatMap((cache) => cache.day({ orgId, localDate })),
);
const withFixture = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  seed.pipe(Effect.andThen(effect), Effect.provide(services));

it.effect("counts fork turns as carried and forked, disposable turns as fresh and throwaway", () =>
  withFixture(
    Effect.gen(function* () {
      yield* event("fork-trigger", "github");
      yield* wake("fork", { carry: '{"sent":"fork"}', eventIds: ["fork-trigger"] });
      yield* wake("missed", { carry: '{"sent":"fork","missed":true}', eventIds: ["fork-trigger"] });
      const disposable = '{"sent":"fresh","reason":"fork_large","throwaway":true}';
      yield* wake("disposable", { carry: disposable, eventIds: ["fork-trigger"] });
      yield* wake("failed", { carry: disposable, status: "failed" });
      const day = yield* figure;
      assert.include(day, { carried: 1, forked: 2, forkMissed: 1, fresh: 1, throwaway: 1 });
      assert.deepEqual(day.freshByReason, { fork_large: 1 });
      assert.include(day.byWake?.[0], { carried: 1, fresh: 1, forkMissed: 1 });
    }),
  ),
);

it.effect("read share, carried and fresh counts and reasons for a fixed day of rows", () =>
  withFixture(
    Effect.gen(function* () {
      yield* event("message", "chat.message");
      yield* event("reminder", "deferral.due");
      yield* wake("carried", { sent: "carried", units: 100, eventIds: ["message"], posted: true });
      yield* wake("refill", { sent: "refill", eventIds: ["reminder"] });
      yield* wake("outside", { sent: "fresh", reason: "outside_read" });
      yield* wake("first", { sent: "fresh", reason: "new_chat" });
      yield* wake("new-reason", { sent: "fresh", reason: "a_future_reason" });
      yield* wake("outside-again", { sent: "fresh", reason: "outside_read" });
      yield* wake("shadow-mode", { sent: "fresh" });
      yield* wake("before-stamps");
      yield* wake("failed-turn", { status: "failed", sent: "fresh", units: 999 });
      yield* wake("running", { status: "running", tokens: null });
      const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
      const capture: Statement.Transformer = (statement) => {
        const compiled = statement.compile();
        if (compiled[0].includes("LEFT JOIN kin_events")) statements.push(compiled);
        return Effect.succeed(statement);
      };
      const day = yield* figure.pipe(Effect.provideService(Statement.CurrentTransformer, capture));
      assert.strictEqual(day.turns, 8);
      // The failed turn is not a turn, but what it read and spent still counts.
      assert.deepStrictEqual(day.tokens, {
        input: 900,
        cacheRead: 88200,
        cacheWrite: 900,
        output: 360,
      });
      assert.strictEqual(day.readShare, 0.98);
      assert.strictEqual(day.carried, 2);
      assert.strictEqual(day.fresh, 5);
      assert.deepStrictEqual(day.freshByReason, {
        outside_read: 2,
        new_chat: 1,
        a_future_reason: 1,
      });
      assert.strictEqual(day.turnBudgetUnits, 1099);
      assert.closeTo(day.costPerTurnUsd!, (0.0122 * 9) / 8, 1e-12);
      const rows = day.byWake ?? [];
      assert.deepStrictEqual(
        rows.map(({ kind, turns, carried, fresh, postedNothing }) => ({
          kind,
          turns,
          carried,
          fresh,
          postedNothing,
        })),
        [
          { kind: "chat.message", turns: 1, carried: 1, fresh: 0, postedNothing: 0 },
          { kind: "deferral.due", turns: 1, carried: 1, fresh: 0, postedNothing: 1 },
          { kind: "unknown", turns: 6, carried: 0, fresh: 5, postedNothing: 6 },
        ],
        "a day's turns are split by what woke them",
      );
      for (const key of ["turns", "carried", "fresh"] as const)
        assert.strictEqual(
          rows.reduce((sum, row) => sum + row[key], 0),
          day[key],
        );
      for (const key of ["input", "cacheRead", "cacheWrite", "output"] as const)
        assert.strictEqual(
          rows.reduce((sum, row) => sum + row.tokens[key], 0),
          day.tokens[key],
        );
      assert.closeTo(
        rows.reduce((sum, row) => sum + (row.costUsd ?? NaN), 0),
        day.turnCostUsd!,
        1e-12,
      );
      assert.lengthOf(statements, 1);
      const sql = yield* SqlClient.SqlClient;
      for (const [query, params] of statements) {
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
        const detail = plan.map((step) => step.detail).join("\n");
        assert.include(
          detail,
          "SEARCH w USING INDEX idx_kin_wakeups_started (org_id=? AND started_at>? AND started_at<?)",
        );
        assert.match(detail, /SEARCH e USING INDEX .* \(event_id=\?\) LEFT-JOIN/);
        assert.notMatch(detail, /SCAN (?:e|kin_events)\b/);
      }
    }),
  ),
);

it.effect("a wake with two different events is counted once, under its first claim", () =>
  withFixture(
    Effect.gen(function* () {
      yield* event("z-first", "deferral.due", {}, "P3", at);
      // A later steering claim is appended even if it now sorts ahead of the first.
      yield* event("a-steered", "chat.message", {}, "P1", at - 1000);
      yield* wake("mixed", { eventIds: ["z-first", "a-steered"] });
      assert.deepStrictEqual(
        (yield* figure).byWake?.map(({ kind, turns }) => [kind, turns]),
        [["deferral.due", 1]],
      );
    }),
  ),
);

it.effect.each([
  ["a check-in (with outside metadata)", { checkIn: {}, outside: [] }, "pulse.check_in"],
  ["an outside arrival by ID", { arrivalId: "juniper" }, "pulse.outside"],
  ["an outside arrival by metadata", { outside: [] }, "pulse.outside"],
  [
    "a mail rule (with arrival metadata)",
    { rule: {}, arrivalId: "juniper", outside: [] },
    "pulse.mail_rule",
  ],
  ["another pulse", {}, "pulse.other"],
] as const)("%s is a distinct pulse kind", ([, metadata, expected]) =>
  withFixture(
    Effect.gen(function* () {
      yield* event("pulse", "pulse", metadata);
      yield* wake("pulse", { eventIds: ["pulse"] });
      assert.deepStrictEqual(
        (yield* figure).byWake?.map(({ kind }) => kind),
        [expected],
      );
    }),
  ),
);

it.effect("a GitHub wake uses the event name, and no repository or person name appears", () =>
  withFixture(
    Effect.gen(function* () {
      const repo = "tidewater/dispatch";
      yield* event("review", "github", { eventName: "review", repo, author: "zoya" });
      yield* event("request", "github", { eventName: "review_request", repo, author: "arjun" });
      yield* event("invalid", "github", { eventName: repo, repo });
      for (const id of ["review", "request", "invalid"]) yield* wake(id, { eventIds: [id] });
      const day = yield* figure;
      assert.deepStrictEqual(
        day.byWake?.map(({ kind }) => kind),
        ["github", "github.review", "github.review_request"],
      );
      for (const text of [repo, "zoya", "arjun"]) assert.notInclude(JSON.stringify(day), text);
    }),
  ),
);

it.effect("a wake whose first event row is gone is counted as unknown", () =>
  withFixture(
    Effect.gen(function* () {
      yield* event("later", "chat.message");
      yield* wake("pruned", { eventIds: ["pruned-event", "later"], tokens: null });
      assert.deepStrictEqual((yield* figure).byWake, [
        {
          kind: "unknown",
          turns: 1,
          carried: 0,
          fresh: 0,
          postedNothing: 1,
          tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
          costUsd: null,
        },
      ]);
    }),
  ),
);

it.effect(
  "a reviewer's day: no-op wake-ups aren't turns, failed spend counts, an hour's writes cost an hour's price",
  () =>
    withFixture(
      Effect.gen(function* () {
        // Tidewater's day 2026-11-28 in Asia/Kolkata runs 2026-11-27T18:30Z to 2026-11-28T18:30Z.
        yield* wake("warm", {
          sent: "carried",
          units: 500,
          tokens: ledger(200, 19_000, 800, 100, true),
        });
        yield* wake("cold", {
          sent: "fresh",
          reason: "cold_large",
          units: 2000,
          tokens: ledger(500, 0, 20_000, 300, true),
        });
        yield* wake("crashed", { status: "failed", units: 300, tokens: ledger(100, 5000, 0, 50) });
        // Routine content with nothing new: finished before any run, nothing sent, nothing charged.
        yield* wake("nothing-new", { run: null, tokens: null });
        yield* wake("last-ms", { sent: "carried", at: Date.parse("2026-11-28T18:29:59.999Z") });
        yield* wake("next-day", { sent: "carried", at: Date.parse("2026-11-28T18:30:00.000Z") });
        yield* wake("ping", {
          kind: "upkeep",
          units: 30,
          tokens: '{"input":5,"read":20000,"written":0,"output":1,"cost":0.003}',
        });
        yield* wake("ping-lost", { kind: "upkeep", status: "failed", tokens: null });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO kin_budget (org_id, day) VALUES (${orgId}, '2026-11-29')`;
        yield* sql`INSERT INTO kin_task_charges (org_id, thread_id, day, units, tokens_json) VALUES
          (${orgId}, 'helper-a', ${localDate}, 700, ${ledger(20, 300, 400, 50, true)}),
          (${orgId}, 'helper-b', ${localDate}, 123, ${ledger(11, 9, 10, 5)}),
          (${orgId}, 'tomorrow', '2026-11-29', 999, ${ledger()})`;
        yield* sql`INSERT INTO kin_dream_charges (org_id, thread_id, day, units, tokens_json) VALUES
          (${orgId}, 'dream', ${localDate}, 800, ${ledger(7, 8, 9, 10)})`;
        const { byWake: _byWake, otherRoads, ...legacy } = yield* figure;
        assert.strictEqual(
          JSON.stringify(legacy),
          JSON.stringify({
            localDate,
            turns: 3,
            turnsWithoutUsage: 0,
            tokens: { input: 900, cacheRead: 33_800, cacheWrite: 20_900, output: 490 },
            readShare: 33_800 / 55_600,
            carried: 2,
            fresh: 1,
            freshByReason: { cold_large: 1 },
            turnBudgetUnits: 2800,
            turnCostUsd: 0.3815,
            costPerTurnUsd: (0.3815 + 0.003) / 3,
            upkeep: {
              count: 2,
              failedOrWithoutUsage: 1,
              budgetUnits: 30,
              tokens: { input: 5, cacheRead: 20_000, cacheWrite: 0, output: 1 },
              costUsd: 0.003,
              byKind: [
                {
                  kind: "upkeep",
                  count: 2,
                  failedOrWithoutUsage: 1,
                  tokens: { input: 5, cacheRead: 20_000, cacheWrite: 0, output: 1 },
                  budgetUnits: 30,
                  costUsd: 0.003,
                },
              ],
            },
          }),
        );
        assert.deepStrictEqual(
          otherRoads,
          [
            {
              kind: "helpers",
              threads: 2,
              tokens: { input: 31, cacheRead: 309, cacheWrite: 410, output: 55 },
              costUsd: 766.9 / 100_000,
            },
            {
              kind: "dream",
              threads: 1,
              tokens: { input: 7, cacheRead: 8, cacheWrite: 9, output: 10 },
              costUsd: 26.8 / 100_000,
            },
          ],
          "helpers and dream appear beside the totals and do not change them",
        );
      }),
    ),
);

it.effect("a keep-warm row is not a turn and its spend is counted once", () =>
  withFixture(
    Effect.gen(function* () {
      yield* wake("turn", { units: 100 });
      yield* wake("ping", {
        kind: "upkeep",
        units: 25,
        tokens: '{"input":10,"read":500,"written":50,"output":1,"cost":0.005}',
      });
      yield* wake("failed", {
        kind: "upkeep",
        status: "failed",
        tokens: '{"input":0,"read":100,"written":0,"output":1,"cost":0.001}',
      });
      yield* wake("no-usage", { kind: "upkeep", tokens: null });
      // A compaction shares the upkeep kind (sessionCompaction.ts); it is never a failed ping.
      yield* wake("compacted", {
        kind: "upkeep",
        status: "failed",
        carry: '{"action":"compaction","cachePart":"part-1"}',
        tokens: '{"input":2,"read":1000,"written":0,"output":3,"cost":0.002}',
      });
      const day = yield* figure;
      assert.strictEqual(day.turns, 1);
      assert.strictEqual(day.turnBudgetUnits, 100);
      assert.deepStrictEqual(day.upkeep.tokens, {
        input: 12,
        cacheRead: 1600,
        cacheWrite: 50,
        output: 5,
      });
      assert.strictEqual(day.upkeep.count, 4);
      assert.strictEqual(day.upkeep.failedOrWithoutUsage, 3);
      assert.strictEqual(day.upkeep.budgetUnits, 25);
      assert.strictEqual(day.upkeep.costUsd, 0.008);
      assert.deepStrictEqual(
        day.upkeep.byKind.map(({ kind, count, failedOrWithoutUsage }) => ({
          kind,
          count,
          failedOrWithoutUsage,
        })),
        [
          { kind: "compaction", count: 1, failedOrWithoutUsage: 1 },
          { kind: "upkeep", count: 3, failedOrWithoutUsage: 2 },
        ],
      );
      assert.closeTo(day.costPerTurnUsd!, 0.0202, 1e-12);
    }),
  ),
);

it.effect("an unknown kind is counted under its own name", () =>
  withFixture(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // The next kind needs its own migration; only this fixture admits it on K245.
      yield* sql`PRAGMA ignore_check_constraints = ON`;

      yield* wake("compact", { kind: "a_future_kind", units: 50, tokens: ledger(7, 9, 11, 4) });
      yield* sql`PRAGMA ignore_check_constraints = OFF`;

      const day = yield* figure;
      assert.strictEqual(day.turns, 0);
      assert.strictEqual(day.upkeep.count, 1);
      assert.closeTo(day.upkeep.byKind[0]?.costUsd ?? -1, 0.000229, 1e-12);
      assert.deepStrictEqual(
        day.upkeep.byKind.map(({ costUsd: _, ...row }) => row),
        [
          {
            kind: "a_future_kind",
            count: 1,
            failedOrWithoutUsage: 0,
            budgetUnits: 50,
            tokens: { input: 7, cacheRead: 9, cacheWrite: 11, output: 4 },
          },
        ],
      );
      assert.isNull(day.costPerTurnUsd);
    }),
  ),
);

it.effect(
  "the day's bounds follow the owner's zone, including a zone change and both DST transitions",
  () =>
    withFixture(
      Effect.gen(function* () {
        const cache = yield* CacheDaily.KinCacheDaily;
        const sql = yield* SqlClient.SqlClient;
        yield* wake("23:59", { at: Date.parse("2026-11-28T18:29:00Z") });
        yield* wake("00:01", { at: Date.parse("2026-11-28T18:31:00Z") });
        assert.strictEqual((yield* figure).turns, 1);
        yield* TestClock.setTime(Date.parse("2026-11-28T18:35:00Z"));
        const today = yield* cache.day({ orgId });
        assert.strictEqual(today.localDate, "2026-11-29");
        assert.strictEqual(today.turns, 1);
        yield* sql`UPDATE kin_trigger_settings SET time_zone = 'America/New_York' WHERE org_id = ${orgId}`;
        assert.strictEqual((yield* cache.day({ orgId })).turns, 2);
        yield* wake("fall-last", { at: Date.parse("2026-11-02T04:59:59Z") });
        yield* wake("fall-next", { at: Date.parse("2026-11-02T05:00:00Z") });
        assert.strictEqual((yield* cache.day({ orgId, localDate: "2026-11-01" })).turns, 1);
        yield* wake("spring-last", { at: Date.parse("2026-03-09T03:59:59Z") });
        yield* wake("spring-next", { at: Date.parse("2026-03-09T04:00:00Z") });
        assert.strictEqual((yield* cache.day({ orgId, localDate: "2026-03-08" })).turns, 1);
        // Santiago's clocks skip from 00:00 to 01:00 on 2026-09-06: that day has 23 hours, and
        // 00:30 the next morning belongs to the 7th alone.
        yield* sql`UPDATE kin_trigger_settings SET time_zone = 'America/Santiago' WHERE org_id = ${orgId}`;
        yield* wake("after-short-day", { at: Date.parse("2026-09-07T03:30:00Z") });
        assert.strictEqual((yield* cache.day({ orgId, localDate: "2026-09-06" })).turns, 0);
        assert.strictEqual((yield* cache.day({ orgId, localDate: "2026-09-07" })).turns, 1);
      }),
    ),
);

it.effect("an empty day returns zeros and a null read share", () =>
  withFixture(
    Effect.gen(function* () {
      const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
      assert.deepStrictEqual(yield* figure, {
        localDate,
        turns: 0,
        turnsWithoutUsage: 0,
        tokens: zero,
        readShare: null,
        carried: 0,
        fresh: 0,
        freshByReason: {},
        turnBudgetUnits: 0,
        turnCostUsd: 0,
        costPerTurnUsd: null,
        upkeep: {
          count: 0,
          failedOrWithoutUsage: 0,
          budgetUnits: 0,
          tokens: zero,
          costUsd: 0,
          byKind: [],
        },
        byWake: [],
        otherRoads: [
          { kind: "helpers", threads: 0, tokens: zero, costUsd: 0 },
          { kind: "dream", threads: 0, tokens: zero, costUsd: 0 },
        ],
      });
    }),
  ),
);

it.effect("the daily log line carries yesterday's figure, once, even when paused", () =>
  withFixture(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_org_state (org_id, paused, paused_at, paused_by)
      VALUES (${orgId}, 1, ${at}, 'rhea')`;
      yield* wake("yesterday");
      yield* wake("today", { at: Date.parse("2026-11-28T18:31:00Z") });
      const logs: unknown[] = [];
      const logger = Logger.make(({ message }) => {
        if (Array.isArray(message) && message[0] === "kin.cache.daily") logs.push(message[1]);
      });
      const jobs: Effect.Effect<void>[] = [];
      const scheduler = Scheduler.Scheduler.of({
        register: <E, R>(_name: string, run: Effect.Effect<void, E, R>) =>
          Effect.context<R>().pipe(
            Effect.tap((context) =>
              Effect.sync(() => {
                jobs.push(run.pipe(Effect.provideContext(context), Effect.orDie));
              }),
            ),
            Effect.asVoid,
          ),
      });
      const store = yield* KeyValueStore.KeyValueStore;
      const tick = Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(CacheDaily.job);
          const run = jobs.pop();
          if (run === undefined) return yield* Effect.die("The daily figure was not registered");
          yield* run;
        }),
      ).pipe(
        Effect.provideService(Scheduler.Scheduler, scheduler),
        Effect.provideService(KeyValueStore.KeyValueStore, store),
        Effect.provide(Logger.layer([logger])),
      );
      yield* TestClock.setTime(Date.parse("2026-11-28T18:34:59Z"));
      yield* tick;
      assert.deepStrictEqual(logs, []);
      yield* TestClock.adjust(1000);
      yield* tick;
      yield* tick; // Rebuilds the job with the same marker, as on a restart.
      assert.deepStrictEqual(logs, [yield* figure]);
      yield* TestClock.adjust(24 * 3_600_000);
      yield* tick;
      yield* TestClock.adjust(24 * 3_600_000);
      yield* tick;
      assert.include(logs[2], { localDate: "2026-11-30", turns: 0, turnBudgetUnits: 0 });
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  ),
);
