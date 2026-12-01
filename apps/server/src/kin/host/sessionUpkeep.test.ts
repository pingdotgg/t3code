import type { SDKMessage, SDKResultSuccess } from "@anthropic-ai/claude-agent-sdk";
import { assert, it, vi } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  KinAgentId,
  KinChatId,
  KinOrgId,
  KinWakeupId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import type { ClaudeAgentSdkQuerySession } from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { Scheduler } from "../../scheduling/Scheduler.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as Hub from "../chat/KinChatHub.ts";
import { KinChatRepository, layer as repositoryLayer } from "../chat/KinChatRepository.ts";
import * as Budget from "../lead/KinBudget.ts";
import * as Queue from "../lead/KinEventQueue.ts";
import { KEEP_WARM_PROMPT, KinLeadPrompt } from "../lead/LeadPrompt.ts";
import * as MemoryCache from "../memory/MemoryCache.ts";
import { makeMigratedSqliteLayer } from "../persistence/migratedSqlite.testkit.ts";
import * as CacheParts from "./cacheParts.ts";
import { KinCacheSessions, recordCopyRequest } from "./cacheSessions.ts";
import * as Compaction from "./sessionCompaction.ts";
import * as Upkeep from "./sessionUpkeep.ts";
import * as Query from "./sessionUpkeepQuery.ts";

const minute = 60_000;
const now = 1_794_009_600_000;
const orgId = KinOrgId.make("tidewater");
const agentId = KinAgentId.make("zoya");
const threadId = ThreadId.make("kin:tidewater");
const model = "claude-haiku-5-5";
const part = {
  orgId,
  agentId,
  seat: "owner" as const,
  model,
  fingerprint: "fixture-part",
};

const layer = Budget.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(Queue.layer, MemoryCache.layer, Hub.layer).pipe(
      Layer.provideMerge(repositoryLayer),
    ),
  ),
  Layer.provideMerge(makeMigratedSqliteLayer()),
);

const seed = Effect.fn("UpkeepTest.seed")(function* (gaps: ReadonlyArray<number>) {
  yield* TestClock.setTime(now);
  const sql = yield* SqlClient.SqlClient;
  const at = "1970-01-01T00:00:00.000Z";
  yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Tidewater Freight', ${at})`;
  yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, access, created_at)
    VALUES ('rhea', ${orgId}, 'rhea', 'Rhea', 'owner', ${at})`;
  yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
    VALUES (${agentId}, ${orgId}, 'Zoya', 'lead', 'rhea', ${at})`;
  yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
    VALUES ('rhea-zoya', ${orgId}, 'direct', 'rhea-zoya', 0, ${at})`;
  yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
    VALUES (${agentId}, ${orgId}, 'Zoya', 0, '{}', '[]', 'rhea-zoya')`;
  yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
    VALUES ('rhea-member', ${orgId}, 'rhea-zoya', 'person', 'rhea', 'owner', ${at})`;
  let atMs = now - gaps.reduce((total, gap) => total + gap, 50) * minute;
  for (const [i, gap] of [0, ...gaps].entries()) {
    atMs += gap * minute;
    yield* recordTurn(KinWakeupId.make(`turn-${i}`), atMs, part, {
      read: gap >= 60 ? 16_000 : 31_000,
      written: gap >= 60 ? 19_000 : 4_000,
    });
  }
});

const recordTurn = Effect.fn("UpkeepTest.recordTurn")(function* (
  wakeupId: KinWakeupId,
  at: number,
  cachePart: CacheParts.CachePart,
  freshUsage: CacheParts.CacheUsage,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at, status, event_ids, thread_id, last_request_at)
    VALUES (${wakeupId}, ${orgId}, ${agentId}, ${model}, ${at}, ${at}, 'completed', '[]', ${threadId}, ${at})`;
  yield* CacheParts.recordUse(cachePart, {
    wakeupId,
    startedAt: at,
    lastRequestAt: at,
    freshUsage,
  });
});

const usage = { read: 31_000, written: 100, input: 4, output: 1, cost: 0.008 };
const miss = { read: 16_000, written: 19_000, input: 4, output: 1, cost: 0.16 };
const run = (
  overrides: {
    fingerprint?: string;
    placement?: "first_block" | "system";
    enabled?: boolean;
    outcome?: {
      status: "failed" | "completed";
      usage: (Omit<typeof usage, "cost"> & { cost: number | null }) | null;
    };
  } = {},
) =>
  Effect.gen(function* () {
    const seen: string[] = [];
    yield* Upkeep.check({
      enabled: overrides.enabled ?? true,
      placement: overrides.placement ?? "first_block",
      current: () => overrides.fingerprint ?? part.fingerprint,
      ping: (due) =>
        Effect.sync(() => {
          seen.push(due.fingerprint);
          return overrides.outcome ?? ({ status: "completed", usage } as const);
        }),
    });
    return seen;
  });

it.effect.each([
  ["fewer than 20 gaps use startup windows", Array<number>(19).fill(65), {}, true],
  ["50 minutes idle above threshold", Array<number>(20).fill(65), {}, true],
  ["changed fingerprint", Array<number>(20).fill(65), { fingerprint: "another-part" }, false],
  ["system placement before enough history", [], { placement: "system" as const }, false],
  ["host switch off before enough history", [], { enabled: false }, false],
  ["daily use with too few observations", Array<number>(20).fill(24 * 60), {}, true],
  [
    "no demand in the next 50 minutes despite enough samples",
    Array<number>(20).fill(180),
    {},
    false,
  ],
] as const)("uses only eligible gaps: %s", ([, gaps, options, due]) =>
  Effect.gen(function* () {
    // A short sample supplies a measured warm read without reaching the 50-minute risk set.
    const history = [10, ...gaps];
    yield* seed(history);
    assert.deepEqual(yield* run(options), due ? [part.fingerprint] : []);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "a first real turn gets three startup pings, then another turn restarts the windows",
  () =>
    Effect.gen(function* () {
      yield* seed([]);
      const sql = yield* SqlClient.SqlClient;
      // Maintenance extends the cache clock but is not a ping or a predecessor.
      yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at,
        status, event_ids, kind, carry_json, last_request_at, cache_part, cache_request_started_at)
      VALUES ('first-compaction', ${orgId}, ${agentId}, ${model}, ${now - minute},
        ${now - minute}, 'completed', '[]', 'upkeep', '{"action":"compaction"}',
        ${now - minute}, ${part.fingerprint}, ${now - minute})`;
      for (let window = 0; window < 3; window++) {
        assert.deepEqual(yield* run(), [part.fingerprint], `startup window ${window + 1}`);
        yield* TestClock.adjust("50 minutes");
      }
      assert.deepEqual(yield* run(), []);
      assert.deepEqual(yield* sql`SELECT last_turn_at FROM kin_cache_parts`, [
        { last_turn_at: now - 50 * minute },
      ]);
      const realAt = now + 150 * minute;
      yield* recordTurn(KinWakeupId.make("turn-after-startup"), realAt, part, usage);
      yield* TestClock.adjust("50 minutes");
      assert.deepEqual(yield* run(), [part.fingerprint]);
    }).pipe(Effect.provide(layer)),
);

it.effect("maintenance does not open a late startup window", () =>
  Effect.gen(function* () {
    yield* seed([]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE kin_cache_parts SET last_request_at = ${now + 130 * minute}`;
    yield* TestClock.adjust("180 minutes");
    assert.deepEqual(yield* run(), []);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  ["regular returns", "owner", 65, true],
  ["rare returns", "owner", 180, false],
  ["a different seat does not supply the demand", "confined", 180, true],
] as const)("a new fingerprint follows the seat history: %s", ([, seat, gap, due]) =>
  Effect.gen(function* () {
    yield* seed([10, ...Array<number>(20).fill(gap)]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE kin_cache_parts SET seat = ${seat} WHERE fingerprint = ${part.fingerprint}`;
    const releasePart = { ...part, fingerprint: "release-part" };
    yield* recordTurn(KinWakeupId.make("first-after-release"), now, releasePart, miss);
    yield* TestClock.adjust("50 minutes");
    assert.deepEqual(
      yield* run({ fingerprint: releasePart.fingerprint }),
      due ? [releasePart.fingerprint] : [],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("a new part waits after one measured miss and two misses stop across a newer turn", () =>
  Effect.gen(function* () {
    yield* seed([]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE kin_wakeups SET cache_measurement = ${JSON.stringify(miss)} WHERE wakeup_id = 'turn-0'`;
    assert.deepEqual(yield* run({ outcome: { status: "completed", usage: miss } }), [
      part.fingerprint,
    ]);
    yield* TestClock.adjust("50 minutes");
    assert.deepEqual(yield* run(), [], "a lone miss waits");
    yield* recordTurn(KinWakeupId.make("turn-after-miss"), now + 50 * minute, part, miss);
    yield* TestClock.adjust("50 minutes");
    assert.deepEqual(yield* run({ outcome: { status: "completed", usage: miss } }), [
      part.fingerprint,
    ]);
    yield* recordTurn(KinWakeupId.make("turn-after-second-miss"), now + 101 * minute, part, miss);
    yield* TestClock.adjust("51 minutes");
    assert.deepEqual(yield* run(), [], "a second miss stops even after a real turn");
  }).pipe(Effect.provide(layer)),
);

it.effect("a missed ping that rewrites only the prefix still counts as a miss on a new part", () =>
  Effect.gen(function* () {
    yield* seed([]);
    const sql = yield* SqlClient.SqlClient;
    // The opening also wrote its first message; a missed ping rewrites only the shared prefix.
    const opening = { read: 0, written: 39_672, input: 3 };
    const prefixMiss = { read: 0, written: 31_000, input: 4, output: 1, cost: 0.19 };
    yield* sql`UPDATE kin_wakeups SET cache_measurement = ${JSON.stringify(opening)} WHERE wakeup_id = 'turn-0'`;
    assert.deepEqual(yield* run({ outcome: { status: "completed", usage: prefixMiss } }), [
      part.fingerprint,
    ]);
    yield* TestClock.adjust("50 minutes");
    assert.deepEqual(yield* run(), [], "a lone miss waits");
    yield* recordTurn(KinWakeupId.make("turn-after-miss"), now + 50 * minute, part, opening);
    yield* TestClock.adjust("50 minutes");
    assert.deepEqual(yield* run({ outcome: { status: "completed", usage: prefixMiss } }), [
      part.fingerprint,
    ]);
    yield* recordTurn(
      KinWakeupId.make("turn-after-second-miss"),
      now + 101 * minute,
      part,
      opening,
    );
    yield* TestClock.adjust("51 minutes");
    assert.deepEqual(yield* run(), [], "a second miss stops even after a real turn");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "writes a detached upkeep row only for the active company, and leaves history and the queue unchanged",
  () =>
    Effect.gen(function* () {
      yield* seed([]);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_org_state (org_id, paused, paused_at, paused_by)
      VALUES (${orgId}, 1, ${now}, 'rhea')`;
      assert.deepEqual(yield* run(), []);
      yield* sql`DELETE FROM kin_org_state WHERE org_id = ${orgId}`;
      yield* sql`UPDATE kin_agents SET retired_at = '2026-11-09T00:00:00.000Z' WHERE agent_id = ${agentId}`;
      assert.deepEqual(yield* run(), []);
      yield* sql`UPDATE kin_agents SET retired_at = NULL, paused_at = '2026-11-09T00:00:00.000Z' WHERE agent_id = ${agentId}`;
      assert.deepEqual(yield* run(), []);
      yield* sql`UPDATE kin_agents SET paused_at = NULL WHERE agent_id = ${agentId}`;
      yield* sql`UPDATE kin_wakeups SET status = 'running' WHERE wakeup_id = 'turn-0'`;
      assert.deepEqual(yield* run(), []);
      yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE wakeup_id = 'turn-0'`;
      assert.deepEqual(yield* run(), [part.fingerprint]);
      const rows = yield* sql`SELECT thread_id, run_id, status, event_ids, tokens_json
      FROM kin_wakeups WHERE kind = 'upkeep'`;
      assert.deepEqual(rows, [
        {
          thread_id: null,
          run_id: null,
          status: "completed",
          event_ids: "[]",
          tokens_json: JSON.stringify(usage),
        },
      ]);
      assert.deepEqual(yield* sql`SELECT last_seq FROM kin_chats`, [{ last_seq: 0 }]);
      const repo = yield* KinChatRepository;
      assert.isEmpty(
        (yield* repo.history({
          orgId,
          chatId: KinChatId.make("rhea-zoya"),
          beforeSeq: 100,
          limit: 30,
        })).messages,
      );
      assert.isEmpty(yield* sql`SELECT * FROM kin_events`);
      assert.deepEqual(yield* run(), []);
    }).pipe(Effect.provide(repositoryLayer.pipe(Layer.provideMerge(layer)))),
);

it.effect("does not try to rewrite a dead cache", () =>
  Effect.gen(function* () {
    yield* seed([]);
    yield* TestClock.adjust("10 minutes");
    assert.deepEqual(yield* run(), []);
  }).pipe(Effect.provide(layer)),
);

it.effect("accepts a measured cost exactly equal to the chance-weighted rewrite", () =>
  Effect.gen(function* () {
    yield* seed([10, ...Array<number>(8).fill(65), ...Array<number>(12).fill(180)]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE kin_wakeups SET cache_measurement = json_set(cache_measurement, '$.written', 4447, '$.input', 1)
      WHERE wakeup_id = 'turn-1'`;
    assert.deepEqual(yield* run(), [part.fingerprint]);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  ["one miss, then a newer real turn", [miss], -2 * 24 * 60, true],
  ["one miss, no newer real turn", [miss], -25, false],
  ["two misses in a row despite newer real turns", [miss, miss], -2 * 24 * 60, false],
  ["two misses outside of fourteen days", [miss, miss], -15 * 24 * 60, true],
  ["a miss, a hit, and a miss, then a newer turn", [miss, usage, miss], -2 * 24 * 60, true],
  ["a real turn between two misses does not break the streak", [miss, miss], null, false],
] as const)("prices recent keep-warm history: %s", ([, pings, minutesAgo, due]) =>
  Effect.gen(function* () {
    yield* seed([10, ...Array<number>(20).fill(65)]);
    const sql = yield* SqlClient.SqlClient;
    const [turn] = yield* sql<{ at: number }>`SELECT cache_request_started_at AS at FROM kin_wakeups
      WHERE wakeup_id = 'turn-10'`;
    for (const [index, ping] of pings.entries()) {
      const at =
        minutesAgo === null
          ? turn!.at + (index === 0 ? -1 : 1)
          : now + (minutesAgo + index) * minute;
      yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at,
        status, event_ids, kind, tokens_json, last_request_at, cache_part, cache_request_started_at)
        VALUES (${`historical-request-${index}`}, ${orgId}, ${agentId}, ${model}, ${at}, ${at},
          'completed', '[]', 'upkeep', ${JSON.stringify(ping)}, ${at},
          ${part.fingerprint}, ${at})`;
    }
    assert.deepEqual(yield* run(), due ? [part.fingerprint] : []);
  }).pipe(Effect.provide(layer)),
);

it.effect("a compaction receipt is neither the last ping sample nor new demand", () =>
  Effect.gen(function* () {
    yield* seed([10, ...Array<number>(20).fill(65)]);
    const sql = yield* SqlClient.SqlClient;
    const expensive = JSON.stringify({ ...usage, read: 40_000, written: 30_000 });
    const at = now - minute;
    // Even a receipt attributed to this part must not be mistaken for its most recent ping.
    yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at,
        status, event_ids, kind, carry_json, tokens_json, last_request_at, cache_part, cache_request_started_at)
      VALUES ('kin-compaction:fixture', ${orgId}, ${agentId}, ${model}, ${at}, ${at}, 'completed',
        '[]', 'upkeep', '{"action":"compaction"}', ${expensive}, ${at}, ${part.fingerprint}, ${at})`;
    assert.deepEqual(yield* run(), [part.fingerprint]);
  }).pipe(Effect.provide(layer)),
);

it.effect("a ping's cost reaches the day's spend exactly once", () =>
  Effect.gen(function* () {
    yield* seed([10, ...Array<number>(20).fill(65)]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_budget_limits (org_id, limits_json) VALUES (${orgId}, '{"leadUnits":4000,"workerUnits":null}')`;
    assert.deepEqual(yield* run(), [part.fingerprint]);
    const [upkeep] = yield* sql<{
      wakeupId: string;
    }>`SELECT wakeup_id AS "wakeupId" FROM kin_wakeups WHERE kind = 'upkeep'`;
    assert.deepEqual(
      yield* sql`SELECT units, teammate FROM kin_budget_charges WHERE wakeup_id = ${upkeep!.wakeupId}`,
      [{ units: 3208, teammate: 0 }],
    );
    const budget = yield* Budget.KinBudget;
    assert.include(yield* budget.get(orgId), {
      leadUnits: 3208,
      ownerUnits: 3208,
      teammateUnits: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
    });
    assert.deepEqual((yield* budget.get(orgId)).leads, [
      { agentId, name: "Zoya", leadUnits: 3208 },
    ]);
    assert.lengthOf(yield* sql`SELECT 1 FROM kin_messages WHERE body LIKE '%80%'`, 1);
    yield* run();
    assert.deepEqual(yield* sql`SELECT units FROM kin_budget_charges`, [{ units: 3208 }]);
    assert.equal((yield* budget.get(orgId)).leadUnits, 3208);
    yield* budget.charge({
      orgId,
      wakeupId: KinWakeupId.make("turn-21"),
      usage: [
        {
          providerTurnId: "turn-21",
          turnTokenUsage: {
            usageStatus: "complete",
            usageScope: "main_agent",
            hasSubagents: false,
            inputTokens: 100,
            cachedInputTokens: 25,
            outputTokens: 0,
          },
        },
      ],
    });
    assert.include(yield* budget.get(orgId), {
      inputTokens: 100,
      cachedInputTokens: 25,
      leadUnits: 3285.5,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("leaves the last sliver for a real turn when lowest priority is refused", () =>
  Effect.gen(function* () {
    yield* seed([]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_budget_limits (org_id, limits_json) VALUES (${orgId}, '{"leadUnits":4000,"workerUnits":null}')`;
    const budget = yield* Budget.KinBudget;
    const { day } = yield* budget.get(orgId);
    yield* sql`UPDATE kin_budget SET lead_units = 3999 WHERE org_id = ${orgId} AND day = ${day}`;
    assert.isTrue((yield* budget.admit(orgId, "P1")).allowed, "a real turn could already run");
    assert.deepEqual(yield* run(), []);
    assert.isTrue((yield* budget.admit(orgId, "P1")).allowed, "the ping must not hold the turn");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "with budget to spare, a full rewrite leaves real turns and scheduled tasks admitted",
  () =>
    Effect.gen(function* () {
      yield* seed([]);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_budget_limits (org_id, limits_json) VALUES (${orgId}, '{"leadUnits":100000,"workerUnits":null}')`;
      const budget = yield* Budget.KinBudget;
      const { day } = yield* budget.get(orgId);
      yield* sql`UPDATE kin_budget SET lead_units = 50000 WHERE org_id = ${orgId} AND day = ${day}`;
      assert.deepEqual(yield* run({ outcome: { status: "completed", usage: miss } }), [
        part.fingerprint,
      ]);
      assert.equal((yield* budget.get(orgId)).leadUnits, 70608);
      assert.isTrue((yield* budget.admit(orgId, "P1")).allowed);
      assert.isTrue((yield* budget.admit(orgId, "P2")).allowed);
    }).pipe(Effect.provide(layer)),
);

it.effect("rechecks lowest priority at exactly 30% left after preparing a ping", () =>
  Effect.gen(function* () {
    yield* seed([]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_budget_limits (org_id, limits_json) VALUES (${orgId}, '{"leadUnits":100,"workerUnits":null}')`;
    const budget = yield* Budget.KinBudget;
    const { day } = yield* budget.get(orgId);
    let prepared = false;
    yield* Upkeep.check({
      enabled: true,
      placement: "first_block",
      current: () => part.fingerprint,
      ping: Effect.fn("UpkeepTest.prepareAtThreshold")(function* (_, stillDue) {
        prepared = true;
        yield* sql`UPDATE kin_budget SET lead_units = 70 WHERE org_id = ${orgId} AND day = ${day}`.pipe(
          Effect.orDie,
        );
        assert.isFalse(yield* stillDue);
        return { status: "skipped" } as const;
      }),
    });
    assert.isTrue(prepared);
    assert.isEmpty(yield* sql`SELECT 1 FROM kin_wakeups WHERE kind = 'upkeep'`);
  }).pipe(Effect.provide(layer)),
);

it.effect("uses the startup windows for just three at-risk gaps even with 25 total", () =>
  Effect.gen(function* () {
    yield* seed([...Array<number>(22).fill(10), 65, 65, 65]);
    assert.deepEqual(yield* run(), [part.fingerprint]);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  ["startup", []],
  ["learned demand", [10, ...Array<number>(20).fill(65)]],
] as const)("an unpriced failure waits for a real turn with %s", ([, gaps]) =>
  Effect.gen(function* () {
    yield* seed(gaps);
    assert.deepEqual(yield* run({ outcome: { status: "failed", usage: null } }), [
      part.fingerprint,
    ]);
    yield* TestClock.adjust("5 minutes");
    assert.deepEqual(yield* run(), []);
    const sql = yield* SqlClient.SqlClient;
    assert.isEmpty(yield* sql`SELECT * FROM kin_budget_charges`);
    yield* TestClock.adjust("10 minutes");
    yield* recordTurn(KinWakeupId.make("after-unpriced-failure"), now + 15 * minute, part, miss);
    yield* TestClock.adjust("50 minutes");
    assert.deepEqual(yield* run(), [part.fingerprint]);
  }).pipe(Effect.provide(layer)),
);

const startFrame = {
  type: "stream_event",
  parent_tool_use_id: null,
  event: {
    type: "message_start",
    message: {
      id: "first",
      usage: {
        cache_read_input_tokens: 31_000,
        cache_creation_input_tokens: 100,
        input_tokens: 4,
        output_tokens: 1,
      },
    },
  },
} as SDKMessage;

it.effect("the registered job gates ticks, orders work and rechecks settings after restart", () =>
  Effect.gen(function* () {
    yield* seed([]);
    const trace: string[] = [];
    const cache = yield* KinCacheSessions;
    let upkeepEnabled = true;
    const hostSettings = () => ({ ...DEFAULT_SERVER_SETTINGS, kinSessionUpkeep: upkeepEnabled });
    const settings = Layer.mock(ServerSettingsService)({
      getSettings: Effect.sync(hostSettings),
    });
    const observed = {
      ...cache,
      prune: (at: number) => {
        trace.push("prune");
        cache.prune(at);
      },
      current: (...args: Parameters<typeof cache.current>) => {
        trace.push("check");
        return cache.current(...args);
      },
      keep: (...args: Parameters<typeof cache.keep>) => {
        trace.push("keep");
        cache.keep(...args);
      },
    };
    using _compaction = vi.spyOn(Compaction, "tick").mockImplementation(() =>
      Effect.sync(() => {
        trace.push("compaction");
      }),
    );
    let releases = 0;
    using _send = vi.spyOn(Query, "send").mockImplementation((_cache, _session, stillDue) =>
      Effect.gen(function* () {
        trace.push("send");
        if (++releases === 1) {
          upkeepEnabled = false;
          assert.isFalse(yield* stillDue);
          return { status: "skipped" } as const;
        }
        assert.isTrue(yield* stillDue);
        return { status: "completed", usage } as const;
      }),
    );
    const jobs: Effect.Effect<void>[] = [];
    const scheduler = Scheduler.of({
      register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
        Effect.context<R>().pipe(
          Effect.tap((context) =>
            Effect.sync(() => {
              assert.equal(name, "kin-session-upkeep");
              jobs.push(work.pipe(Effect.provideContext(context), Effect.orDie));
            }),
          ),
          Effect.asVoid,
        ),
    });
    yield* Layer.build(
      Upkeep.layer.pipe(
        Layer.provide(Layer.succeed(Scheduler, scheduler)),
        Layer.provide(Layer.succeed(KinCacheSessions, observed)),
        Layer.provide(settings),
        Layer.provide(Layer.mock(KinLeadPrompt)({})),
      ),
    );
    assert.lengthOf(jobs, 1);
    const tick = jobs[0]!;
    yield* tick;
    assert.deepEqual(trace.splice(0), ["prune", "compaction", "check"]);
    yield* TestClock.adjust("4 minutes");
    yield* tick;
    assert.isEmpty(trace);
    yield* TestClock.adjust("1 minute");
    yield* tick;
    assert.deepEqual(trace.splice(0), ["prune", "compaction", "check"]);
    assert.equal(releases, 0, "stored rows alone cannot ping after restart");

    const before = hostSettings();
    const unused = Effect.die("unexpected SDK operation");
    const query = yield* cache.observeQuery(
      {
        options: {
          model,
          sessionId: "fixture",
          tools: [],
          permissionMode: "default",
          mcpServers: {
            "t3-code": {
              type: "http",
              url: "http://127.0.0.1/kin/mcp",
              headers: { Authorization: "Bearer invented-fixture" },
            },
          },
        },
        threadId,
        seat: part.seat,
        block: {
          type: "text",
          text: "Fixture instructions",
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      },
      before,
      {
        offer: () => Effect.void,
        messages: Stream.make(startFrame),
        setModel: () => unused,
        applyFlagSettings: () => unused,
        setPermissionMode: () => unused,
        renameSession: () => unused,
        stopTask: () => unused,
        backgroundTasks: () => unused,
        mcpServerStatus: unused,
        readMcpResource: () => unused,
        mcpAuthenticate: () => unused,
        mcpSubmitOAuthCallbackUrl: () => unused,
        reconnectMcpServer: () => unused,
        callMcpTool: () => unused,
        listPermissionRules: unused,
        interrupt: unused,
        close: unused,
      } satisfies ClaudeAgentSdkQuerySession,
    );
    yield* cache.observeList(
      {
        environmentId: EnvironmentId.make("tidewater"),
        requestNamespace: "fixture",
        issuedAt: 0,
        client: undefined,
        capabilities: new Set(),
        thread: {
          threadId,
          providerSessionId: "fixture",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        },
      },
      "Bearer invented-fixture",
      "fixture-roster",
    );
    const at = yield* Clock.currentTimeMillis;
    const sql = yield* SqlClient.SqlClient;
    const wakeupId = KinWakeupId.make("first-after-restart");
    yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at, status, event_ids, thread_id, last_request_at)
      VALUES (${wakeupId}, ${orgId}, ${agentId}, ${model}, ${at}, ${at}, 'completed', '[]', ${threadId}, ${at})`;
    yield* query.offer({
      type: "user",
      message: { role: "user", content: "Ready?" },
      session_id: "fixture",
      parent_tool_use_id: null,
    });
    yield* Stream.runDrain(query.messages);
    yield* cache.recordTurn({ orgId, agentId, threadId, wakeupId, lastRequestAt: at });
    yield* TestClock.adjust("50 minutes");
    yield* tick;
    assert.deepEqual(trace.slice(0, 3), ["prune", "compaction", "check"]);
    assert.equal(trace.at(-1), "send");
    trace.length = 0;
    assert.isEmpty(yield* sql`SELECT 1 FROM kin_wakeups WHERE kind = 'upkeep'`);
    upkeepEnabled = true;
    yield* TestClock.adjust("5 minutes");
    yield* tick;
    assert.equal(releases, 2);
    assert.equal(trace.at(-1), "keep");
    assert.deepEqual(yield* sql`SELECT status FROM kin_wakeups WHERE kind = 'upkeep'`, [
      { status: "completed" },
    ]);
  }).pipe(Effect.provide(Layer.mergeAll(layer, KinCacheSessions.layer))),
);

const deltaFrame = {
  type: "stream_event",
  parent_tool_use_id: null,
  event: { type: "message_delta", usage: { output_tokens: 2 } },
} as SDKMessage;

it.effect("recovers reported usage on stream failure without charging frames twice", () =>
  Effect.gen(function* () {
    async function* interrupted() {
      yield startFrame;
      yield deltaFrame;
      throw new Error("fixture disconnect");
    }
    const billed = yield* Query.collectPing(interrupted());
    assert.deepEqual(billed, { status: "failed", usage: { ...usage, output: 2, cost: null } });
  }),
);

it.effect(
  "charges only the current compact request, even when the SDK omits its stream frames",
  () =>
    Effect.gen(function* () {
      async function* compacted() {
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          total_cost_usd: 0.03125,
          modelUsage: {
            [model]: {
              cacheReadInputTokens: 137_000,
              cacheCreationInputTokens: 6_000,
              inputTokens: 60,
              outputTokens: 1_500,
              webSearchRequests: 0,
              costUSD: 0.03125,
              contextWindow: 100_000,
              maxOutputTokens: 100_000,
            },
          },
          duration_ms: 1,
          duration_api_ms: 1,
          num_turns: 1,
          result: "",
          stop_reason: null,
          usage: {} as SDKResultSuccess["usage"],
          permission_denials: [],
          uuid: "00000000-0000-4000-8000-000000000000",
          session_id: "saved-session",
        } satisfies SDKResultSuccess;
      }
      const outcome = yield* Query.collectPing(compacted(), {
        counts: {
          read: 137_000 - usage.read,
          written: 6_000 - usage.written,
          input: 60 - usage.input,
          output: 1_498,
        },
        cost: 0.015625,
      });
      assert.deepEqual(outcome, {
        status: "completed",
        usage: { ...usage, output: 2, cost: 0.015625 },
      });
    }),
);

it.effect.each([false, true])("keeps exactly the recorded usage at timeout (known=%s)", (known) =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    async function* stalled() {
      if (known) yield startFrame;
      started.resolve();
      await done.promise;
    }
    const collecting = yield* Query.collectPing(stalled()).pipe(Effect.forkChild);
    yield* Effect.promise(() => started.promise);
    yield* TestClock.adjust("90 seconds");
    done.resolve();
    const outcome = yield* Fiber.join(collecting);
    assert.deepEqual(outcome, { status: "failed", usage: known ? { ...usage, cost: null } : null });
    yield* seed([10, ...Array<number>(20).fill(65)]);
    assert.deepEqual(yield* run({ outcome: { status: "failed", usage: outcome.usage } }), [
      part.fingerprint,
    ]);
    const sql = yield* SqlClient.SqlClient;
    assert.deepEqual(
      yield* sql`SELECT units, json_extract(tokens_json, '$[0].turnTokenUsage.usageStatus') AS status
        FROM kin_budget_charges`,
      known ? [{ units: 3208, status: "partial" }] : [],
    );
    yield* TestClock.adjust("5 minutes");
    assert.deepEqual(yield* run(), []);
  }).pipe(Effect.provide(layer)),
);

it.effect("charges a first-response tool-use limit result as one completed ping", () =>
  Effect.gen(function* () {
    let requests = 0;
    async function* firstResponse() {
      requests++;
      yield {
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          content_block: { type: "tool_use", name: "kin_skip" },
        },
      } as SDKMessage;
      yield {
        type: "result",
        subtype: "error_max_turns",
        is_error: true,
        num_turns: 1,
        total_cost_usd: usage.cost,
        usage: {
          cache_read_input_tokens: usage.read,
          cache_creation_input_tokens: usage.written,
          input_tokens: usage.input,
          output_tokens: usage.output,
        },
      } as SDKMessage;
    }
    const result = yield* Query.collectPing(firstResponse());
    assert.equal(requests, 1);
    assert.deepEqual(result, { status: "completed", usage });
    yield* seed([10, ...Array<number>(20).fill(65)]);
    assert.deepEqual(yield* run({ outcome: result }), [part.fingerprint]);
    const sql = yield* SqlClient.SqlClient;
    assert.deepEqual(yield* sql`SELECT status FROM kin_wakeups WHERE kind = 'upkeep'`, [
      { status: "completed" },
    ]);
    assert.deepEqual(yield* sql`SELECT units FROM kin_budget_charges`, [{ units: 3208 }]);
  }).pipe(Effect.provide(layer)),
);

it.effect("a quiet company stops pinging after the startup windows", () =>
  Effect.gen(function* () {
    yield* seed([]);
    for (let window = 0; window < 3; window++) {
      assert.deepEqual(yield* run(), [part.fingerprint]);
      yield* TestClock.adjust("50 minutes");
    }
    for (let day = 0; day < 7; day++) {
      assert.deepEqual(yield* run(), []);
      yield* TestClock.adjust("1 day");
    }
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["ping", "compaction"] as const)(
  "%s preserves its request shape and denies native, MCP, new tools and tool discovery",
  (kind) =>
    Effect.gen(function* () {
      const block = {
        type: "text",
        text: "Exact shared bytes\n",
        cache_control: { type: "ephemeral", ttl: "1h" },
      } as const;
      const input = {
        block,
        options: {
          model,
          tools: ["Read"],
          permissionMode: "bypassPermissions" as const,
          sessionId: "previous",
        },
      };
      const summaries: string[] = [];
      const request =
        kind === "ping"
          ? Query.makePingRequest(input, "new-session")
          : Query.makeCompactionRequest(input, "new-session", (text) => summaries.push(text));
      if ("resume" in request.options && "PostCompact" in request.options.hooks) {
        assert.equal(request.options.resume, "new-session");
        assert.notProperty(request.options, "maxTurns");
        assert.match(request.message.message.content as string, /^\/compact /);
        const matcher = request.options.hooks.PostCompact[0]!;
        for (const session_id of ["another-session", "new-session"]) {
          yield* Effect.promise(() =>
            matcher.hooks[0]!(
              {
                hook_event_name: "PostCompact",
                session_id,
                transcript_path: "",
                cwd: ".",
                trigger: "manual",
                compact_summary: "Dispatch has an open rate question.",
              },
              undefined,
              { signal: new AbortController().signal },
            ),
          );
        }
        assert.deepEqual(summaries, ["Dispatch has an open rate question."]);
      } else {
        assert.deepEqual(request.message.message.content, [
          block,
          { type: "text", text: KEEP_WARM_PROMPT },
        ]);
        assert.include(request.options, { maxTurns: 1 });
      }
      assert.isFalse(request.options.persistSession);
      const matcher = request.options.hooks.PreToolUse[0]!;
      assert.equal(matcher.onFailure, "block");
      assert.notProperty(matcher, "matcher");
      for (const tool_name of [
        "Read",
        "WebSearch",
        "mcp__t3-code__kin_send",
        "ToolSearch",
        "UnknownNewTool",
      ]) {
        const output = yield* Effect.promise(() =>
          matcher.hooks[0]!(
            {
              hook_event_name: "PreToolUse",
              session_id: "new-session",
              transcript_path: "",
              cwd: ".",
              tool_name,
              tool_input: {},
              tool_use_id: "tool-id",
            },
            "tool-id",
            { signal: new AbortController().signal },
          ),
        );
        assert.deepEqual(output, {
          hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" },
        });
      }
    }),
);

it.effect.each(["today's wake on the parent", "a copy that sent its request"] as const)(
  "after %s 30 minutes on, keep-warm still pings the parent's opening, once",
  (road) =>
    Effect.gen(function* () {
      yield* seed([]);
      const cache = yield* KinCacheSessions;
      const settings = Layer.mock(ServerSettingsService)({
        getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, kinSessionUpkeep: true }),
      });
      let sends = 0;
      using _compaction = vi.spyOn(Compaction, "tick").mockImplementation(() => Effect.void);
      using _send = vi.spyOn(Query, "send").mockImplementation((_cache, _session, stillDue) =>
        Effect.gen(function* () {
          assert.isTrue(yield* stillDue);
          sends++;
          return { status: "completed", usage } as const;
        }),
      );
      const jobs: Effect.Effect<void>[] = [];
      const scheduler = Scheduler.of({
        register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
          Effect.context<R>().pipe(
            Effect.tap((context) =>
              Effect.sync(() => {
                jobs.push(work.pipe(Effect.provideContext(context), Effect.orDie));
              }),
            ),
            Effect.asVoid,
          ),
      });
      yield* Layer.build(
        Upkeep.layer.pipe(
          Layer.provide(Layer.succeed(Scheduler, scheduler)),
          Layer.provide(Layer.succeed(KinCacheSessions, cache)),
          Layer.provide(settings),
          Layer.provide(Layer.mock(KinLeadPrompt)({})),
        ),
      );
      const tick = jobs[0]!;
      const unused = Effect.die("unexpected SDK operation");
      const query = yield* cache.observeQuery(
        {
          options: {
            model,
            sessionId: "fixture",
            tools: [],
            permissionMode: "default",
            mcpServers: {
              "t3-code": {
                type: "http",
                url: "http://127.0.0.1/kin/mcp",
                headers: { Authorization: "Bearer invented-fixture" },
              },
            },
          },
          threadId,
          seat: part.seat,
          block: {
            type: "text",
            text: "Fixture instructions",
            cache_control: { type: "ephemeral", ttl: "1h" },
          },
        },
        DEFAULT_SERVER_SETTINGS,
        {
          offer: () => Effect.void,
          messages: Stream.make(startFrame),
          setModel: () => unused,
          applyFlagSettings: () => unused,
          setPermissionMode: () => unused,
          renameSession: () => unused,
          stopTask: () => unused,
          backgroundTasks: () => unused,
          mcpServerStatus: unused,
          readMcpResource: () => unused,
          mcpAuthenticate: () => unused,
          mcpSubmitOAuthCallbackUrl: () => unused,
          reconnectMcpServer: () => unused,
          callMcpTool: () => unused,
          listPermissionRules: unused,
          interrupt: unused,
          close: unused,
        } satisfies ClaudeAgentSdkQuerySession,
      );
      yield* cache.observeList(
        {
          environmentId: EnvironmentId.make("tidewater"),
          requestNamespace: "fixture",
          issuedAt: 0,
          client: undefined,
          capabilities: new Set(),
          thread: {
            threadId,
            providerSessionId: "fixture",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          },
        },
        "Bearer invented-fixture",
        "fixture-roster",
      );
      const sql = yield* SqlClient.SqlClient;
      const turn = Effect.fn("probe.turn")(function* (wakeupId: string, on: ThreadId) {
        const at = yield* Clock.currentTimeMillis;
        yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at, status, event_ids, thread_id, last_request_at)
          VALUES (${wakeupId}, ${orgId}, ${agentId}, ${model}, ${at}, ${at}, 'completed', '[]', ${on}, ${at})`;
        return at;
      });
      const parentAt = yield* turn("parent-turn", threadId);
      yield* query.offer({
        type: "user",
        message: { role: "user", content: "Ready?" },
        session_id: "fixture",
        parent_tool_use_id: null,
      });
      yield* Stream.runDrain(query.messages);
      yield* cache.recordTurn({
        orgId,
        agentId,
        threadId,
        wakeupId: KinWakeupId.make("parent-turn"),
        lastRequestAt: parentAt,
      });
      const [parent] = yield* sql<{ fingerprint: string }>`SELECT cache_part AS fingerprint
        FROM kin_wakeups WHERE wakeup_id = 'parent-turn'`;
      // Thirty minutes later an outside wake runs.
      yield* TestClock.adjust("30 minutes");
      if (road === "today's wake on the parent") {
        const at = yield* turn("outside-wake", threadId);
        yield* query.offer({
          type: "user",
          message: { role: "user", content: "Outside event" },
          session_id: "fixture",
          parent_tool_use_id: null,
        });
        yield* Stream.runDrain(query.messages);
        yield* cache.recordTurn({
          orgId,
          agentId,
          threadId,
          wakeupId: KinWakeupId.make("outside-wake"),
          lastRequestAt: at,
        });
      } else {
        // What WakeupRunner.capture does for a copy whose request was answered.
        const fork = ThreadId.make("kin:owner-fork:probe");
        const at = yield* turn("outside-wake", fork);
        yield* cache.recordTurn({
          orgId,
          agentId,
          threadId: fork,
          wakeupId: KinWakeupId.make("outside-wake"),
          lastRequestAt: at,
        });
        yield* recordCopyRequest(
          { ...part, fingerprint: parent!.fingerprint },
          {
            wakeupId: KinWakeupId.make("outside-wake"),
            startedAt: at,
            lastRequestAt: at,
            read: 31_000,
          },
          fork,
          undefined,
        );
      }
      assert.deepEqual(
        yield* sql`SELECT last_request_at AS at FROM kin_cache_parts WHERE fingerprint = ${parent!.fingerprint}`,
        [{ at: parentAt + 30 * minute }],
      );
      // The scheduler's five-minute ticks through the next hour.
      for (let i = 0; i < 13; i++) {
        yield* tick;
        yield* TestClock.adjust("5 minutes");
      }
      // Today the wake's request keeps the opening warm and the job pings it 50 minutes later.
      assert.equal(sends, 1, `${road}: keep-warm pings`);
    }).pipe(Effect.provide(Layer.mergeAll(layer, KinCacheSessions.layer))),
);

// When the parent has no warm template at the wake, today's wake on the parent builds one from
// its own launch; a copy's answered request must leave keep-warm the same, from the copy's launch
// under the parent's saved roster (the copy's thread ends with its wake).
it.effect.each([
  ["today's wake on the parent", "a host restart"],
  ["a copy that sent its request", "a host restart"],
  ["today's wake on the parent", "a cold small parent"],
  ["a copy that sent its request", "a cold small parent"],
  // Kin's tool list changed since the parent's turn (a host update): carrying refuses, so the
  // outside wake opens fresh under the new list, on the parent today and on a throwaway here.
  ["today's wake on the parent", "a changed tool list"],
  ["a copy that sent its request", "a changed tool list"],
] as const)("after %s following %s, keep-warm pings once", ([road, condition]) =>
  Effect.gen(function* () {
    yield* seed([]);
    const instance = KinCacheSessions.pipe(Effect.provide(Layer.fresh(KinCacheSessions.layer)));
    const before = yield* instance;
    // A restart starts a new in-memory cache over the same database.
    const cache = condition === "a host restart" ? yield* instance : before;
    const settings = Layer.mock(ServerSettingsService)({
      getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, kinSessionUpkeep: true }),
    });
    let sends = 0;
    using _compaction = vi.spyOn(Compaction, "tick").mockImplementation(() => Effect.void);
    using _send = vi.spyOn(Query, "send").mockImplementation((_cache, session, stillDue) =>
      Effect.gen(function* () {
        assert.isTrue(yield* stillDue);
        assert.equal(session.scope.thread.threadId, threadId, "keep-warm leases the parent");
        sends++;
        return { status: "completed", usage } as const;
      }),
    );
    const jobs: Effect.Effect<void>[] = [];
    const scheduler = Scheduler.of({
      register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
        Effect.context<R>().pipe(
          Effect.tap((context) =>
            Effect.sync(() => {
              jobs.push(work.pipe(Effect.provideContext(context), Effect.orDie));
            }),
          ),
          Effect.asVoid,
        ),
    });
    const unused = Effect.die("unexpected SDK operation");
    const sql = yield* SqlClient.SqlClient;
    // The parent's roster as WakeupRunner saves it with the parent's session.
    const scopeOf = (thread: ThreadId) => ({
      environmentId: EnvironmentId.make("tidewater"),
      requestNamespace: "fixture",
      issuedAt: 0,
      client: undefined,
      capabilities: new Set<never>(),
      thread: {
        threadId: thread,
        providerSessionId: "fixture",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      },
    });
    const parentScope = scopeOf(threadId);
    // One provider launch on `thread`, observed as the Claude provider observes it.
    const launch = Effect.fn("UpkeepTest.launch")(function* (
      sessions: typeof cache,
      wakeupId: string,
      thread: ThreadId,
      kind: "fresh" | "resume" | "copy",
      rosterSha = "fixture-roster",
    ) {
      const identity =
        kind === "fresh"
          ? ({ sessionId: "fixture" } as const)
          : kind === "resume"
            ? ({ resume: "fixture" } as const)
            : ({ sessionId: "copy", resume: "fixture", forkSession: true } as const);
      const query = yield* sessions.observeQuery(
        {
          options: {
            model,
            ...identity,
            tools: [],
            permissionMode: "default",
            mcpServers: {
              "t3-code": {
                type: "http",
                url: "http://127.0.0.1/kin/mcp",
                headers: { Authorization: "Bearer invented-fixture" },
              },
            },
          },
          threadId: thread,
          seat: part.seat,
          block: {
            type: "text",
            text: "Fixture instructions",
            cache_control: { type: "ephemeral", ttl: "1h" },
          },
        },
        DEFAULT_SERVER_SETTINGS,
        {
          offer: () => Effect.void,
          messages: Stream.make(startFrame),
          setModel: () => unused,
          applyFlagSettings: () => unused,
          setPermissionMode: () => unused,
          renameSession: () => unused,
          stopTask: () => unused,
          backgroundTasks: () => unused,
          mcpServerStatus: unused,
          readMcpResource: () => unused,
          mcpAuthenticate: () => unused,
          mcpSubmitOAuthCallbackUrl: () => unused,
          reconnectMcpServer: () => unused,
          callMcpTool: () => unused,
          listPermissionRules: unused,
          interrupt: unused,
          close: unused,
        } satisfies ClaudeAgentSdkQuerySession,
      );
      yield* sessions.observeList(
        {
          environmentId: EnvironmentId.make("tidewater"),
          requestNamespace: "fixture",
          issuedAt: 0,
          client: undefined,
          capabilities: new Set(),
          thread: {
            threadId: thread,
            providerSessionId: "fixture",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          },
        },
        "Bearer invented-fixture",
        rosterSha,
      );
      const at = yield* Clock.currentTimeMillis;
      yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at,
          status, event_ids, thread_id, last_request_at)
        VALUES (${wakeupId}, ${orgId}, ${agentId}, ${model}, ${at}, ${at}, 'completed', '[]', ${thread}, ${at})`;
      yield* query.offer({
        type: "user",
        message: { role: "user", content: "Ready?" },
        session_id: "fixture",
        parent_tool_use_id: null,
      });
      yield* Stream.runDrain(query.messages);
      const read = yield* sessions.recordTurn({
        orgId,
        agentId,
        threadId: thread,
        wakeupId: KinWakeupId.make(wakeupId),
        lastRequestAt: at,
      });
      return { at, read };
    });
    const changed = condition === "a changed tool list";
    const wakeRoster = changed ? "new-roster" : "fixture-roster";
    yield* launch(before, "parent-turn", threadId, "fresh");
    const [parent] = yield* sql<{ fingerprint: string }>`SELECT cache_part AS fingerprint
      FROM kin_wakeups WHERE wakeup_id = 'parent-turn'`;
    yield* Layer.build(
      Upkeep.layer.pipe(
        Layer.provide(Layer.succeed(Scheduler, scheduler)),
        Layer.provide(Layer.succeed(KinCacheSessions, cache)),
        Layer.provide(settings),
        Layer.provide(Layer.mock(KinLeadPrompt)({})),
      ),
    );
    const tick = jobs[0]!;
    // Thirty minutes after a restart, or seventy minutes with no ping on a small cold parent.
    const gap = condition === "a host restart" ? 30 : 70;
    yield* TestClock.adjust(`${gap} minutes`);
    if (road === "today's wake on the parent")
      yield* launch(cache, "outside-wake", threadId, changed ? "fresh" : "resume", wakeRoster);
    else {
      // As WakeupRunner.capture records a copy whose request went out.
      const fork = ThreadId.make("kin:owner-fork:probe");
      const { at, read } = yield* launch(
        cache,
        "outside-wake",
        fork,
        changed ? "fresh" : "copy",
        wakeRoster,
      );
      yield* recordCopyRequest(
        { ...part, fingerprint: parent!.fingerprint },
        { wakeupId: KinWakeupId.make("outside-wake"), startedAt: at, lastRequestAt: at, read },
        fork,
        { scope: parentScope, sha: "fixture-roster" },
      ).pipe(Effect.provideService(KinCacheSessions, cache));
    }
    // The wake counts on the opening it read: the parent's, or its own under a newer tool list.
    const [wake] = yield* sql<{ fingerprint: string }>`SELECT cache_part AS fingerprint
      FROM kin_wakeups WHERE wakeup_id = 'outside-wake'`;
    assert.equal(wake!.fingerprint !== parent!.fingerprint, changed, `${road}: the part it read`);
    assert.deepEqual(
      yield* sql`SELECT last_request_at AS at FROM kin_cache_parts WHERE fingerprint = ${wake!.fingerprint}`,
      [{ at: now + gap * minute }],
    );
    // Keep-warm leases the tool list the wake opened with, as today's wake does.
    assert.equal(
      cache.current(part, "{}", DEFAULT_SERVER_SETTINGS)?.sha,
      wakeRoster,
      `${road}: the template's tool list`,
    );
    for (let i = 0; i < 13; i++) {
      yield* tick;
      yield* TestClock.adjust("5 minutes");
    }
    assert.equal(sends, 1, `${road} after ${condition}: keep-warm pings`);
  }).pipe(Effect.provide(Layer.mergeAll(layer, KinCacheSessions.layer))),
);

// The outside wake's request went out but was refused before any frame came back
// (overloaded after the CLI's retries, a refused login). It read nothing, so the parent's opening
// was last read by the parent's own turn. Today's road leaves keep-warm on that turn's clock and
// pings while the opening is still cached; a copy must do the same.
it.effect.each(["today's wake on the parent", "a copy that sent its request"] as const)(
  "after %s refused before any frame, keep-warm pings while the opening is cached",
  (road) =>
    Effect.gen(function* () {
      yield* seed([]);
      const cache = yield* KinCacheSessions;
      const settings = Layer.mock(ServerSettingsService)({
        getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, kinSessionUpkeep: true }),
      });
      const pings: number[] = [];
      using _compaction = vi.spyOn(Compaction, "tick").mockImplementation(() => Effect.void);
      using _send = vi.spyOn(Query, "send").mockImplementation((_cache, _session, stillDue) =>
        Effect.gen(function* () {
          assert.isTrue(yield* stillDue);
          pings.push(yield* Clock.currentTimeMillis);
          return { status: "completed", usage } as const;
        }),
      );
      const jobs: Effect.Effect<void>[] = [];
      const scheduler = Scheduler.of({
        register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
          Effect.context<R>().pipe(
            Effect.tap((context) =>
              Effect.sync(() => {
                jobs.push(work.pipe(Effect.provideContext(context), Effect.orDie));
              }),
            ),
            Effect.asVoid,
          ),
      });
      const unused = Effect.die("unexpected SDK operation");
      const sql = yield* SqlClient.SqlClient;
      // One provider launch on `thread`, observed as the Claude provider observes it.
      const launch = Effect.fn("UpkeepTest.launch")(function* (
        wakeupId: string,
        thread: ThreadId,
        kind: "fresh" | "resume" | "copy",
        answered: boolean,
      ) {
        const identity =
          kind === "fresh"
            ? ({ sessionId: "fixture" } as const)
            : kind === "resume"
              ? ({ resume: "fixture" } as const)
              : ({ sessionId: "copy", resume: "fixture", forkSession: true } as const);
        const query = yield* cache.observeQuery(
          {
            options: {
              model,
              ...identity,
              tools: [],
              permissionMode: "default",
              mcpServers: {
                "t3-code": {
                  type: "http",
                  url: "http://127.0.0.1/kin/mcp",
                  headers: { Authorization: "Bearer invented-fixture" },
                },
              },
            },
            threadId: thread,
            seat: part.seat,
            block: {
              type: "text",
              text: "Fixture instructions",
              cache_control: { type: "ephemeral", ttl: "1h" },
            },
          },
          DEFAULT_SERVER_SETTINGS,
          {
            offer: () => Effect.void,
            // Refused before streaming: no message_start ever arrives.
            messages: answered ? Stream.make(startFrame) : Stream.empty,
            setModel: () => unused,
            applyFlagSettings: () => unused,
            setPermissionMode: () => unused,
            renameSession: () => unused,
            stopTask: () => unused,
            backgroundTasks: () => unused,
            mcpServerStatus: unused,
            readMcpResource: () => unused,
            mcpAuthenticate: () => unused,
            mcpSubmitOAuthCallbackUrl: () => unused,
            reconnectMcpServer: () => unused,
            callMcpTool: () => unused,
            listPermissionRules: unused,
            interrupt: unused,
            close: unused,
          } satisfies ClaudeAgentSdkQuerySession,
        );
        yield* cache.observeList(
          {
            environmentId: EnvironmentId.make("tidewater"),
            requestNamespace: "fixture",
            issuedAt: 0,
            client: undefined,
            capabilities: new Set(),
            thread: {
              threadId: thread,
              providerSessionId: "fixture",
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            },
          },
          "Bearer invented-fixture",
          "fixture-roster",
        );
        const at = yield* Clock.currentTimeMillis;
        // The provider turn has a start and an end, so the wake has a request time either way.
        yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at,
            status, event_ids, thread_id, last_request_at)
          VALUES (${wakeupId}, ${orgId}, ${agentId}, ${model}, ${at}, ${at},
            ${answered ? "completed" : "failed"}, '[]', ${thread}, ${at})`;
        yield* query.offer({
          type: "user",
          message: { role: "user", content: "Ready?" },
          session_id: "fixture",
          parent_tool_use_id: null,
        });
        yield* Stream.runDrain(query.messages);
        const read = yield* cache.recordTurn({
          orgId,
          agentId,
          threadId: thread,
          wakeupId: KinWakeupId.make(wakeupId),
          lastRequestAt: at,
        });
        return { at, read };
      });
      const { at: parentAt } = yield* launch("parent-turn", threadId, "fresh", true);
      const [parent] = yield* sql<{ fingerprint: string }>`SELECT cache_part AS fingerprint
        FROM kin_wakeups WHERE wakeup_id = 'parent-turn'`;
      yield* Layer.build(
        Upkeep.layer.pipe(
          Layer.provide(Layer.succeed(Scheduler, scheduler)),
          Layer.provide(Layer.succeed(KinCacheSessions, cache)),
          Layer.provide(settings),
          Layer.provide(Layer.mock(KinLeadPrompt)({})),
        ),
      );
      const tick = jobs[0]!;
      yield* TestClock.adjust("30 minutes");
      if (road === "today's wake on the parent")
        yield* launch("outside-wake", threadId, "resume", false);
      else {
        // As WakeupRunner.capture records a copy with a request time (sent = 'fork').
        const fork = ThreadId.make("kin:owner-fork:probe");
        const { at, read } = yield* launch("outside-wake", fork, "copy", false);
        yield* recordCopyRequest(
          { ...part, fingerprint: parent!.fingerprint },
          { wakeupId: KinWakeupId.make("outside-wake"), startedAt: at, lastRequestAt: at, read },
          fork,
          undefined,
        );
      }
      for (let i = 0; i < 13; i++) {
        yield* tick;
        yield* TestClock.adjust("5 minutes");
      }
      // Nothing read the opening after the parent's turn, so its cache entry ends an hour after it.
      assert.isAbove(pings.length, 0, `${road}: keep-warm pings`);
      assert.isBelow(
        pings[0]! - parentAt,
        60 * minute,
        `${road}: the first ping comes while the parent's opening is still cached`,
      );
    }).pipe(Effect.provide(Layer.mergeAll(layer, KinCacheSessions.layer))),
);
