import type { SDKMessage, SDKResultSuccess } from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import { KinAgentId, KinChatId, KinOrgId, KinWakeupId, ThreadId } from "@t3tools/contracts";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { KinChatRepository, layer as repositoryLayer } from "../chat/KinChatRepository.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Budget from "../lead/KinBudget.ts";
import * as Queue from "../lead/KinEventQueue.ts";
import * as Hub from "../chat/KinChatHub.ts";
import * as MemoryCache from "../memory/MemoryCache.ts";
import * as CacheParts from "./cacheParts.ts";
import * as Upkeep from "./sessionUpkeep.ts";
import { collectPing, makeCompactionRequest, makePingRequest } from "./sessionUpkeepQuery.ts";
import { makeMigratedSqliteLayer } from "../persistence/migratedSqlite.testkit.ts";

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
    const wakeupId = KinWakeupId.make(`turn-${i}`);
    yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at, status, event_ids, thread_id, last_request_at)
      VALUES (${wakeupId}, ${orgId}, ${agentId}, ${model}, ${atMs}, ${atMs}, 'completed', '[]', ${threadId}, ${atMs})`;
    yield* CacheParts.recordUse(part, {
      wakeupId,
      startedAt: atMs,
      lastRequestAt: atMs,
      freshUsage: {
        read: gap >= 60 ? 16_000 : 31_000,
        written: gap >= 60 ? 19_000 : 4_000,
      },
    });
  }
});

const usage = { read: 31_000, written: 100, input: 4, output: 1, cost: 0.008 };
const run = (
  overrides: {
    fingerprint?: string;
    placement?: "leadingBlock" | "system";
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
      placement: overrides.placement ?? "leadingBlock",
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
  ["fewer than 20 gaps", Array<number>(19).fill(65), {}, false],
  ["50 minutes idle above threshold", Array<number>(20).fill(65), {}, true],
  ["changed fingerprint", Array<number>(20).fill(65), { fingerprint: "another-part" }, false],
  ["system placement", Array<number>(20).fill(65), { placement: "system" as const }, false],
  ["host switch off", Array<number>(20).fill(65), { enabled: false }, false],
  ["daily use with too few observations", Array<number>(20).fill(24 * 60), {}, false],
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
  "writes a detached upkeep row only for the active company, and leaves history and the queue unchanged",
  () =>
    Effect.gen(function* () {
      yield* seed([10, ...Array<number>(20).fill(65)]);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_org_state (org_id, paused, paused_at, paused_by)
      VALUES (${orgId}, 1, ${now}, 'rhea')`;
      assert.deepEqual(yield* run(), []);
      yield* sql`DELETE FROM kin_org_state WHERE org_id = ${orgId}`;
      yield* sql`UPDATE kin_agents SET retired_at = '2026-11-09T00:00:00.000Z' WHERE agent_id = ${agentId}`;
      assert.deepEqual(yield* run(), []);
      yield* sql`UPDATE kin_agents SET retired_at = NULL WHERE agent_id = ${agentId}`;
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

it.effect("does not use another fingerprint's traffic and does not rewrite a dead cache", () =>
  Effect.gen(function* () {
    yield* seed([10, ...Array<number>(20).fill(65)]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE kin_wakeups SET cache_part = 'old-part' WHERE cache_part = ${part.fingerprint} AND wakeup_id = 'turn-21'`;
    assert.deepEqual(yield* run(), []);
    yield* sql`UPDATE kin_wakeups SET cache_part = ${part.fingerprint} WHERE cache_part = 'old-part'`;
    yield* TestClock.adjust("9 minutes");
    assert.deepEqual(yield* run(), [part.fingerprint]);
    yield* sql`UPDATE kin_cache_parts SET last_request_at = ${now - 50 * minute}`;
    yield* TestClock.adjust("1 minute");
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

it.effect("a ping that rewrote the block prices the next one", () =>
  Effect.gen(function* () {
    yield* seed([10, ...Array<number>(20).fill(65)]);
    const sql = yield* SqlClient.SqlClient;
    const missed = JSON.stringify({
      read: 16_000,
      written: 19_000,
      input: 4,
      output: 1,
      cost: 0.16,
    });
    yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at,
        status, event_ids, kind, tokens_json, last_request_at, cache_part, cache_request_started_at)
      VALUES ('kin-upkeep:missed', ${orgId}, ${agentId}, ${model}, ${now - 2 * 60 * minute},
        ${now - 2 * 60 * minute}, 'completed', '[]', 'upkeep', ${missed}, ${now - 2 * 60 * minute},
        ${part.fingerprint}, ${now - 2 * 60 * minute})`;
    assert.deepEqual(yield* run(), []);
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
      inputTokens: 31104,
      cachedInputTokens: 31000,
    });
    assert.deepEqual((yield* budget.get(orgId)).leads, [
      { agentId, name: "Zoya", leadUnits: 3208 },
    ]);
    assert.lengthOf(yield* sql`SELECT 1 FROM kin_messages WHERE body LIKE '%80%'`, 1);
    yield* run();
    assert.deepEqual(yield* sql`SELECT units FROM kin_budget_charges`, [{ units: 3208 }]);
    assert.equal((yield* budget.get(orgId)).leadUnits, 3208);
  }).pipe(Effect.provide(layer)),
);

it.effect("does not send while the owner's lead limit is reached", () =>
  Effect.gen(function* () {
    yield* seed([10, ...Array<number>(20).fill(65)]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_budget_limits (org_id, limits_json) VALUES (${orgId}, '{"leadUnits":100,"workerUnits":null}')`;
    const budget = yield* Budget.KinBudget;
    const { day } = yield* budget.get(orgId);
    yield* sql`UPDATE kin_budget SET lead_units = 100 WHERE org_id = ${orgId} AND day = ${day}`;
    assert.deepEqual(yield* run(), []);
  }).pipe(Effect.provide(layer)),
);

it.effect("rechecks spend if the budget fills while the ping is preparing", () =>
  Effect.gen(function* () {
    yield* seed([10, ...Array<number>(20).fill(65)]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_budget_limits (org_id, limits_json) VALUES (${orgId}, '{"leadUnits":100,"workerUnits":null}')`;
    const budget = yield* Budget.KinBudget;
    const { day } = yield* budget.get(orgId);
    let prepared = false;
    yield* Upkeep.check({
      enabled: true,
      placement: "leadingBlock",
      current: () => part.fingerprint,
      ping: Effect.fn("UpkeepTest.prepareAtLimit")(function* (_, stillDue) {
        prepared = true;
        yield* sql`UPDATE kin_budget SET lead_units = 100 WHERE org_id = ${orgId} AND day = ${day}`.pipe(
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

it.effect("does not estimate from just three at-risk gaps even with 25 total", () =>
  Effect.gen(function* () {
    yield* seed([...Array<number>(22).fill(10), 65, 65, 65]);
    assert.deepEqual(yield* run(), []);
  }).pipe(Effect.provide(layer)),
);

it.effect("treats a failed ping without usage as a miss until newer real demand", () =>
  Effect.gen(function* () {
    yield* seed([10, ...Array<number>(20).fill(65)]);
    assert.deepEqual(yield* run({ outcome: { status: "failed", usage: null } }), [
      part.fingerprint,
    ]);
    yield* TestClock.adjust("5 minutes");
    assert.deepEqual(yield* run(), []);
    const sql = yield* SqlClient.SqlClient;
    assert.isEmpty(yield* sql`SELECT * FROM kin_budget_charges`);
    yield* sql`UPDATE kin_cache_parts SET last_turn_at = ${now + 15 * minute}, last_request_at = ${now + 15 * minute}`;
    yield* TestClock.adjust("60 minutes");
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
    const billed = yield* collectPing(interrupted());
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
      const outcome = yield* collectPing(compacted(), {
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
    const collecting = yield* collectPing(stalled()).pipe(Effect.forkChild);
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
      yield* sql`SELECT units FROM kin_budget_charges`,
      known ? [{ units: 3208 }] : [],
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
    const result = yield* collectPing(firstResponse());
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

it.effect("a quiet company sends no pings for a week", () =>
  Effect.gen(function* () {
    yield* seed([]);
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
          ? makePingRequest(input, "new-session")
          : makeCompactionRequest(input, "new-session", (text) => summaries.push(text));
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
        assert.deepEqual(request.message.message.content[0], block);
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
