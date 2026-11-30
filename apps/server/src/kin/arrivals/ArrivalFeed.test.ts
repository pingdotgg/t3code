import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { KinChatError, KinOrgId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as Hub from "../chat/KinChatHub.ts";
import * as Repository from "../chat/KinChatRepository.ts";
import * as Chat from "../chat/KinChatService.ts";
import { KinRefreshObserver } from "../chat/KinRefreshHub.ts";
import { KinConnections, type KinMailChanges } from "../connections/ConnectionsService.ts";
import { MINUTE_MS } from "../durations.ts";
import { withFixtureClock } from "../fixtureClock.testkit.ts";
import * as KinHostCare from "../host/KinHostCare.ts";
import * as KinEventQueue from "../lead/KinEventQueue.ts";
import { makeMigratedSqliteLayer } from "../persistence/migratedSqlite.testkit.ts";
import * as ArrivalFeed from "./ArrivalFeed.ts";

const orgId = KinOrgId.make("org-tidewater");
const NOW = Date.parse("2026-11-30T10:00:00Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const at = iso(NOW);
const longWait = 30 * MINUTE_MS;

const services = KinHostCare.layer.pipe(
  Layer.provideMerge(Chat.layer),
  Layer.provideMerge(Hub.layer),
  Layer.provideMerge(Repository.layer),
  Layer.provideMerge(KinEventQueue.layer),
  Layer.provideMerge(makeMigratedSqliteLayer()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "kin-arrival-feed-" })),
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
  withFixtureClock(NOW),
);

const fixture = Effect.fn("ArrivalFeedTest.fixture")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Tidewater Freight', ${at})`;
  yield* sql`INSERT INTO kin_people (org_id, person_id, handle, display_name, created_at, access)
    VALUES (${orgId}, 'rhea', 'rhea', 'Rhea', ${at}, 'owner')`;
  yield* sql`INSERT INTO kin_agents (org_id, agent_id, display_name, role, owner_person_id, created_at)
    VALUES (${orgId}, 'chief', 'Chief of staff', 'lead', 'rhea', ${at})`;
  yield* sql`INSERT INTO kin_chats (org_id, chat_id, kind, direct_key, last_seq, created_at)
    VALUES (${orgId}, 'owner-inbox', 'direct', 'rhea:chief', 0, ${at})`;
  yield* sql`INSERT INTO kin_chat_members (org_id, chat_id, member_id, principal_kind, person_id, role, joined_at)
    VALUES (${orgId}, 'owner-inbox', 'rhea-owner-inbox', 'person', 'rhea', 'owner', ${at})`;
  yield* sql`INSERT INTO kin_leads (org_id, agent_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
    VALUES (${orgId}, 'chief', 'Chief of staff', 0, '{}', '[]', 'owner-inbox')`;

  const add = (
    id: string,
    state: "active" | "needs_sign_in",
    opts: {
      readonly person?: string;
      readonly paused?: number;
      readonly removed?: number;
      readonly lastOk?: number;
    } = {},
  ) => sql`INSERT INTO kin_connections (org_id, connection_id, preset, label, kind, url_host, auth,
      reach, state, created_at, updated_at, person_id, paused_at, removed_at, last_ok_at)
    VALUES (${orgId}, ${id}, 'google', ${id}, 'builtin', 'gmail.googleapis.com', 'oauth', 'closed',
      ${state}, ${NOW - 2 * longWait}, ${NOW}, ${opts.person ?? null}, ${opts.paused ?? null},
      ${opts.removed ?? null}, ${opts.lastOk ?? null})`;
  const lastOk = (id: string) =>
    sql<{ at: number | null }>`SELECT last_ok_at AS at FROM kin_connections
      WHERE org_id = ${orgId} AND connection_id = ${id}`.pipe(Effect.map(([row]) => row?.at));
  const open = sql<{ connection: string; more: number; since: string }>`SELECT
    json_extract(w.state_json, '$.connection.connectionId') AS connection,
    json_extract(w.state_json, '$.connection.more') AS more,
    json_extract(w.state_json, '$.connection.since') AS since
    FROM kin_widgets w WHERE w.org_id = ${orgId} AND w.type = 'host_trouble' AND w.closed_at IS NULL`;
  const calls: string[] = [];
  const failing = new Set<string>();
  const connections = Layer.mock(KinConnections)({
    changes: (_orgId, id) =>
      Effect.gen(function* () {
        calls.push(id);
        if (failing.has(id))
          return yield* new KinChatError({
            reason: "unavailable",
            message: "Mailbox unavailable.",
          });
        const now = yield* Clock.currentTimeMillis;
        return {
          _tag: "read",
          changes: [],
          addresses: [],
          floor: now,
          ownUntil: null,
          cursor: { position: "fixture", at: now },
          more: false,
          gap: null,
        } satisfies KinMailChanges;
      }),
    changesSeen: () => Effect.void,
  });
  const start = Effect.fn("ArrivalFeedTest.start")(function* () {
    let tick = Effect.void;
    yield* Layer.build(Layer.fresh(ArrivalFeed.liveLayer)).pipe(
      Effect.provideService(Scheduler.Scheduler, {
        register: <E, R>(_name: string, run: Effect.Effect<void, E, R>) =>
          Effect.context<R>().pipe(
            Effect.map((context) => {
              tick = run.pipe(Effect.provideContext(context), Effect.orDie);
            }),
          ),
      }),
      Effect.provideService(KinRefreshObserver, { touch: () => Effect.void }),
      Effect.provide(connections),
    );
    return tick;
  });
  return { sql, add, start, lastOk, open, failing, calls };
});

it.effect("a successful read records the last good read, and a restart doesn't reset it", () =>
  Effect.gen(function* () {
    const { add, start, lastOk, failing } = yield* fixture();
    yield* add("Dispatch", "active");
    yield* yield* start();
    assert.strictEqual(yield* lastOk("Dispatch"), NOW);
    yield* TestClock.adjust(2 * MINUTE_MS);
    yield* yield* start();
    assert.strictEqual(yield* lastOk("Dispatch"), NOW);
    failing.add("Dispatch");
    yield* yield* start();
    assert.strictEqual(yield* lastOk("Dispatch"), NOW);
  }).pipe(Effect.provide(services)),
);

it.effect("a company mailbox needing sign-in opens one trouble", () =>
  Effect.gen(function* () {
    const { add, start, open, calls } = yield* fixture();
    yield* add("Dispatch", "needs_sign_in");
    yield* add("Shipping", "needs_sign_in");
    const tick = yield* start();
    yield* tick;
    yield* tick;
    assert.deepStrictEqual(yield* open, [{ connection: "Dispatch", more: 1, since: at }]);
    assert.deepStrictEqual(calls, []);
  }).pipe(Effect.provide(services)),
);

it.effect("an active mailbox failing for the longest wait since its last good read opens it", () =>
  Effect.gen(function* () {
    const { add, start, open, failing } = yield* fixture();
    yield* add("Dispatch", "active", { lastOk: NOW - longWait + 1 });
    failing.add("Dispatch");
    const tick = yield* start();
    yield* tick;
    assert.deepStrictEqual(yield* open, []);
    yield* TestClock.adjust(2 * MINUTE_MS);
    yield* tick;
    const stopped = [{ connection: "Dispatch", more: 0, since: iso(NOW - longWait + 1) }];
    assert.deepStrictEqual(yield* open, stopped);
    yield* TestClock.adjust(MINUTE_MS);
    yield* tick;
    assert.deepStrictEqual(yield* open, stopped, "back-off isn't a good read");
  }).pipe(Effect.provide(services)),
);

it.effect("a person's own mailbox opens none", () =>
  Effect.gen(function* () {
    const { add, start, open, calls } = yield* fixture();
    yield* add("Mine", "needs_sign_in", { person: "rhea" });
    yield* add("Paused", "needs_sign_in", { paused: NOW });
    yield* add("Removed", "needs_sign_in", { removed: NOW });
    yield* add("Dispatch", "needs_sign_in");
    yield* yield* start();
    assert.deepStrictEqual(yield* open, [{ connection: "Dispatch", more: 0, since: at }]);
    assert.deepStrictEqual(calls, []);
  }).pipe(Effect.provide(services)),
);

it.effect("the next good read of every stopped mailbox closes it", () =>
  Effect.gen(function* () {
    const { sql, add, start, open, failing } = yield* fixture();
    yield* add("Dispatch", "active");
    yield* add("Shipping", "needs_sign_in");
    failing.add("Dispatch");
    const tick = yield* start();
    yield* tick;
    assert.strictEqual((yield* open)[0]?.more, 1);
    yield* sql`UPDATE kin_connections SET state = 'active' WHERE connection_id = 'Shipping'`;
    yield* tick;
    assert.strictEqual((yield* open)[0]?.connection, "Dispatch");
    assert.strictEqual((yield* open)[0]?.more, 0);
    failing.clear();
    yield* TestClock.adjust(2 * MINUTE_MS);
    yield* tick;
    assert.deepStrictEqual(yield* open, []);
    assert.deepStrictEqual(
      yield* sql`SELECT closed_at IS NOT NULL AS closed FROM kin_troubles WHERE cause = 'connection'`,
      [{ closed: 1 }],
    );
  }).pipe(Effect.provide(services)),
);
