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
  readonly os?: string;
  readonly kinLevel?: number;
  readonly at: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const os = input.os ?? null;
  const kinLevel = input.kinLevel ?? null;
  yield* sql`INSERT INTO kin_client_builds
    (session_id, surface, build, os, kin_level, first_seen_at, last_seen_at)
    VALUES (${input.sessionId}, ${input.surface}, ${input.build}, ${os}, ${kinLevel}, ${input.at},
      ${input.at})
    ON CONFLICT (session_id) DO UPDATE SET
      surface = excluded.surface, build = excluded.build, os = excluded.os,
      kin_level = excluded.kin_level, last_seen_at = excluded.last_seen_at`;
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

/** Whether a phone seen in the window runs below `level`; one from before levels counts as below. */
export const belowLevel = Effect.fn("KinClientBuilds.belowLevel")(function* ({
  level,
  withinDays = 30,
}: {
  readonly level: number;
  readonly withinDays?: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const cutoff = (yield* Clock.currentTimeMillis) - withinDays * DAY_MS;
  const rows = yield* sql<{ kin_level: number | null }>`SELECT kin_level FROM kin_client_builds
    WHERE surface = 'mobile' AND last_seen_at >= ${cutoff}`;
  return {
    below: rows.some((row) => row.kin_level === null || row.kin_level < level),
    sessions: rows.length,
  };
});

/** Phones seen in the window, newest first, each with its person's name. No session id leaves. */
export const phones = Effect.fn("KinClientBuilds.phones")(function* ({
  orgId,
  withinDays = 30,
}: {
  readonly orgId: string;
  readonly withinDays?: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const cutoff = (yield* Clock.currentTimeMillis) - withinDays * DAY_MS;
  return yield* sql<{
    person: string | null;
    os: string | null;
    build: string;
    kin_level: number | null;
    last_seen_at: number;
  }>`SELECT (SELECT p.display_name FROM kin_session_bindings b
        JOIN kin_people p ON p.org_id = b.org_id AND p.person_id = b.person_id
        WHERE b.org_id = ${orgId} AND b.session_id = c.session_id
        ORDER BY b.bound_at, b.person_id LIMIT 1) AS person,
      c.os, c.build, c.kin_level, c.last_seen_at
    FROM kin_client_builds c
    WHERE c.surface = 'mobile' AND c.last_seen_at >= ${cutoff}
    ORDER BY c.last_seen_at DESC, c.session_id`;
});
