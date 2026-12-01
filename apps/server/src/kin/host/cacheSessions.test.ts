import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  KinAgentId,
  KinOrgId,
  KinWakeupId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { ClaudeAgentSdkQuerySession } from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { makeMigratedSqliteLayer } from "../persistence/migratedSqlite.testkit.ts";
import { KinCacheSessions } from "./cacheSessions.ts";
import type { CachePart } from "./cacheParts.ts";

const orgId = KinOrgId.make("tidewater");
const agentId = KinAgentId.make("zoya");
const threadId = ThreadId.make("kin:tidewater");
const model = "claude-haiku-5-5";
const headers = { Authorization: "Bearer invented-fixture" };

const layer = Layer.merge(KinCacheSessions.layer, makeMigratedSqliteLayer());

it.effect.each([
  [
    "keeps the normal queue acknowledgement, live observations and selected model distinct",
    threadId,
  ],
  ["a fork turn records no keep-warm template", ThreadId.make("kin:owner-fork:tidewater")],
] as const)("%s", ([, threadId]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const cache = yield* KinCacheSessions;
    const at = "1970-01-01T00:00:00.000Z";
    const disposable = threadId.startsWith("kin:owner-fork:");
    yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Tidewater Freight', ${at})`;
    yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, access, created_at)
      VALUES ('rhea', ${orgId}, 'rhea', 'Rhea', 'owner', ${at})`;
    yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
      VALUES (${agentId}, ${orgId}, 'Zoya', 'lead', 'rhea', ${at})`;
    yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
      VALUES ('rhea-zoya', ${orgId}, 'direct', 'rhea-zoya', 0, ${at})`;
    yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
      VALUES (${agentId}, ${orgId}, 'Zoya', 0, '{}', '[]', 'rhea-zoya')`;

    const message = {
      type: "stream_event",
      event: {
        type: "message_start",
        message: { usage: { input_tokens: 1, cache_read_input_tokens: 31_000 } },
      },
      session_id: "native",
      parent_tool_use_id: null,
    } as SDKMessage;
    const unused = Effect.die("not used by this test");
    const query = yield* cache.observeQuery(
      {
        options: {
          sessionId: "native",
          ...(disposable ? { resume: "clean", forkSession: true as const } : {}),
          model,
          permissionMode: "default",
          tools: [],
          mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/kin/mcp", headers } },
        },
        threadId,
        seat: "owner",
        block: {
          type: "text",
          text: "Fixture instructions",
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      },
      DEFAULT_SERVER_SETTINGS,
      {
        offer: (_message, queued) => Effect.sync(() => queued?.()),
        messages: Stream.make(
          { ...message, event: { type: "message_start" } } as SDKMessage,
          message,
        ),
        setModel: () => Effect.void,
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
          providerSessionId: "provider-fixture",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        },
      },
      headers.Authorization,
      "fixture-roster",
    );
    const request = Effect.fn("CacheSessionsTest.offer")(function* (wakeupId: KinWakeupId) {
      const timestamp = yield* Clock.currentTimeMillis;
      yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at, status, event_ids, thread_id)
        VALUES (${wakeupId}, ${orgId}, ${agentId}, ${model}, ${timestamp}, ${timestamp}, 'completed', '[]', ${threadId})`;
      let queued = false;
      yield* query.offer(
        {
          type: "user",
          message: { role: "user", content: "Ready?" },
          session_id: "native",
          parent_tool_use_id: null,
        },
        () => {
          queued = true;
        },
      );
      yield* Stream.runDrain(query.messages);
      const firstRead = yield* cache.recordTurn({
        orgId,
        agentId,
        wakeupId,
        threadId,
        lastRequestAt: timestamp,
      });
      assert.strictEqual(firstRead, disposable ? 31_000 : undefined);
      return queued;
    });
    assert.isTrue(yield* request(KinWakeupId.make("first")));
    if (disposable) {
      assert.deepStrictEqual(yield* sql`SELECT * FROM kin_cache_parts`, []);
      return;
    }
    yield* TestClock.adjust("50 minutes");
    yield* request(KinWakeupId.make("second"));
    yield* TestClock.adjust("15 minutes");
    cache.prune(yield* Clock.currentTimeMillis);
    yield* request(KinWakeupId.make("third"));
    const [part] = yield* sql<
      CachePart & { at: number }
    >`SELECT fingerprint, org_id AS "orgId", agent_id AS "agentId",
      model, seat, last_request_at AS at FROM kin_cache_parts`;
    assert.isDefined(part);
    assert.equal(part!.at, yield* Clock.currentTimeMillis);
    assert.isDefined(cache.current(part!, "{}", DEFAULT_SERVER_SETTINGS));
    yield* query.setModel("another-claude-model");
    assert.isUndefined(cache.current(part!, "{}", DEFAULT_SERVER_SETTINGS));
    yield* request(KinWakeupId.make("different-model"));
    const rows = yield* sql<{ model: string }>`SELECT model FROM kin_cache_parts ORDER BY model`;
    assert.deepEqual(
      rows.map((row) => row.model),
      ["another-claude-model", model],
    );
  }).pipe(Effect.provide(layer)),
);
