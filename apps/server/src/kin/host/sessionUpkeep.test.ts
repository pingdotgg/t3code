import { assert, it } from "@effect/vitest";
import { KinAgentId, KinChatId, KinOrgId, KinWakeupId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { KinChatRepository, layer as repositoryLayer } from "../chat/KinChatRepository.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as CacheParts from "./cacheParts.ts";
import * as Upkeep from "./sessionUpkeep.ts";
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

const layer = makeMigratedSqliteLayer();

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
          return { status: "completed", usage } as const;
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
    const history = gaps.map((gap, i) => (i === 0 ? 10 : gap));
    yield* seed(history);
    assert.deepEqual(yield* run(options), due ? [part.fingerprint] : []);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "writes a detached upkeep row only for the active company, and leaves history and the queue unchanged",
  () =>
    Effect.gen(function* () {
      yield* seed([10, ...Array<number>(19).fill(65)]);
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
    yield* seed([10, ...Array<number>(19).fill(65)]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE kin_wakeups SET cache_part = 'old-part' WHERE cache_part = ${part.fingerprint} AND wakeup_id = 'turn-0'`;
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
    yield* seed([10, ...Array<number>(19).fill(65)]);
    const sql = yield* SqlClient.SqlClient;
    const missed = JSON.stringify({ read: 16_000, written: 19_000, input: 4, output: 1, cost: 0.16 });
    yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at,
        status, event_ids, kind, tokens_json, last_request_at, cache_part, cache_request_started_at)
      VALUES ('kin-upkeep:missed', ${orgId}, ${agentId}, ${model}, ${now - 2 * 60 * minute},
        ${now - 2 * 60 * minute}, 'completed', '[]', 'upkeep', ${missed}, ${now - 2 * 60 * minute},
        ${part.fingerprint}, ${now - 2 * 60 * minute})`;
    assert.deepEqual(yield* run(), []);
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

it.effect("keeps the exact block and denies native, MCP, new tools and tool discovery", () =>
  Effect.gen(function* () {
    const block = {
      type: "text",
      text: "Exact shared bytes\n",
      cache_control: { type: "ephemeral", ttl: "1h" },
    } as const;
    const request = Upkeep.makePingRequest(
      {
        block,
        options: {
          model,
          tools: ["Read"],
          permissionMode: "bypassPermissions",
          sessionId: "previous",
        },
      },
      "new-session",
    );
    const [first] = request.message.message.content;
    assert.deepEqual(first, block);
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
