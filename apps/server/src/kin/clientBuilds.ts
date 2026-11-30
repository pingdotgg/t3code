import type { ClientSurface } from "@t3tools/contracts";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { DAY_MS } from "./durations.ts";

type Surface = Exclude<ClientSurface, "cli"> | "unknown";

export const seen = Effect.fn("KinClientBuilds.seen")(function* (input: {
  readonly sessionId: string;
  readonly surface: Surface;
  readonly build: string;
  readonly at: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_client_builds (session_id, surface, build, first_seen_at, last_seen_at)
    VALUES (${input.sessionId}, ${input.surface}, ${input.build}, ${input.at}, ${input.at})
    ON CONFLICT (session_id) DO UPDATE SET
      surface = excluded.surface, build = excluded.build, last_seen_at = excluded.last_seen_at`;
  yield* sql`DELETE FROM kin_client_builds WHERE last_seen_at < ${input.at - 90 * DAY_MS}`;
});

export const olderThan = Effect.fn("KinClientBuilds.olderThan")(function* ({
  surface,
  build,
  withinDays = 30,
}: {
  readonly surface: Surface;
  readonly build: string;
  readonly withinDays?: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const cutoff = (yield* Clock.currentTimeMillis) - withinDays * DAY_MS;
  const rows = yield* sql<{ build: string }>`SELECT build FROM kin_client_builds
    WHERE surface = ${surface} AND last_seen_at >= ${cutoff}`;
  const validFloor = parseSemver(build) !== null;
  let older = false;
  let oldest: string | null = null;
  for (const row of rows) {
    // Unversioned clients block removal but don't have a version to rank.
    if (parseSemver(row.build) === null) {
      older = true;
      continue;
    }
    if (!validFloor || compareSemverVersions(row.build, build) < 0) older = true;
    if (oldest === null || compareSemverVersions(row.build, oldest) < 0) oldest = row.build;
  }
  return { older, sessions: rows.length, oldest };
});
