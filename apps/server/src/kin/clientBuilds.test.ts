import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import { DAY_MS } from "./durations.ts";
import * as ClientBuilds from "./clientBuilds.ts";
import { runKinMigrations } from "./persistence/KinMigrations.ts";

it.effect("a session seen twice keeps its first time and its latest build", () =>
  Effect.gen(function* () {
    yield* runKinMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* ClientBuilds.seen({
      sessionId: "session-a",
      surface: "unknown",
      build: "unknown",
      at: 100,
    });
    yield* ClientBuilds.seen({
      sessionId: "session-a",
      surface: "desktop",
      build: "v1.2.3+42",
      at: 200,
    });
    assert.deepStrictEqual(yield* sql`SELECT * FROM kin_client_builds`, [
      {
        session_id: "session-a",
        surface: "desktop",
        build: "v1.2.3+42",
        first_seen_at: 100,
        last_seen_at: 200,
      },
    ]);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect(
  "finds old and unversioned builds only on the requested surface and within the window",
  () =>
    Effect.gen(function* () {
      yield* runKinMigrations();
      yield* ClientBuilds.seen({ sessionId: "expired", surface: "web", build: "0.1.0", at: 0 });
      yield* TestClock.adjust("31 days");
      const at = (yield* Clock.currentTimeMillis) - 1;
      const read = ClientBuilds.olderThan({ surface: "web", build: "1.10.0" });
      for (const [sessionId, surface, build] of [
        ["newer", "web", "1.11.0"],
        ["equal", "web", "v1.10.0+42"],
        ["other-surface", "mobile", "0.1.0"],
      ] as const) {
        yield* ClientBuilds.seen({ sessionId, surface, build, at });
      }
      assert.deepStrictEqual(yield* read, { older: false, sessions: 2, oldest: "v1.10.0+42" });
      for (const [build, older, oldest] of [
        ["1.9.0", true, "1.9.0"],
        ["unknown", true, "v1.10.0+42"],
        ["not-a-version", true, "v1.10.0+42"],
        ["1.11.0", false, "v1.10.0+42"],
      ] as const) {
        yield* ClientBuilds.seen({ sessionId: "probe", surface: "web", build, at });
        assert.deepStrictEqual(yield* read, { older, sessions: 3, oldest }, build);
      }
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_client_builds (session_id, surface, build, first_seen_at, last_seen_at)
        VALUES ('prunable', 'web', '0.1.0', ${at - 100 * DAY_MS}, ${at - 91 * DAY_MS})`;
      const beforePruning = yield* read;
      yield* ClientBuilds.seen({ sessionId: "probe", surface: "web", build: "1.11.0", at });
      assert.deepStrictEqual(yield* read, beforePruning);
      assert.deepStrictEqual(
        yield* sql`SELECT session_id FROM kin_client_builds WHERE session_id IN ('expired', 'prunable')`,
        [{ session_id: "expired" }],
      );
      assert.deepStrictEqual(
        yield* ClientBuilds.olderThan({ surface: "web", build: "1.10.0", withinDays: 0 }),
        { older: false, sessions: 0, oldest: null },
      );
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);
