// oxlint-disable effecttsgo/node-builtin-import -- Test harness loads the SQL migration and exercises it against node:sqlite.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { assert, describe, it } from "vite-plus/test";

import {
  handleRequest,
  type D1Database,
  type D1PreparedStatement,
  type StatsEnv,
} from "./worker.ts";

const MIGRATION_PATH = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../migrations/0001_installs.sql",
);
const MIGRATION_SQL = NodeFS.readFileSync(MIGRATION_PATH, "utf8");

function makeTestDb(): D1Database {
  const sqlite = new NodeSqlite.DatabaseSync(":memory:");
  sqlite.exec(MIGRATION_SQL);

  const wrap = (
    query: string,
    params: ReadonlyArray<NodeSqlite.SQLInputValue> = [],
  ): D1PreparedStatement => ({
    bind(...values: ReadonlyArray<unknown>) {
      return wrap(query, values as ReadonlyArray<NodeSqlite.SQLInputValue>);
    },
    async run() {
      return sqlite.prepare(query).run(...params);
    },
    async first<T = Record<string, unknown>>() {
      const row = sqlite.prepare(query).get(...params);
      return row === undefined ? null : ({ ...row } as T);
    },
    async all<T = Record<string, unknown>>() {
      const rows = sqlite.prepare(query).all(...params);
      return { results: rows.map((row) => ({ ...row }) as T) };
    },
  });

  return {
    prepare(query: string) {
      return wrap(query);
    },
  };
}

const makeEnv = (token: string | null = "test-secret-token"): StatsEnv => ({
  DB: makeTestDb(),
  ...(token === null ? {} : { STATS_READ_TOKEN: token }),
});

const shaHex = (fill: string) => fill.repeat(64).slice(0, 64);

const pingRequest = (body: unknown) =>
  new Request("https://stats.cue.heyparley.app/ping", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const statsRequest = (
  options: { readonly token?: string; readonly includeInternal?: boolean } = {},
) => {
  const url = new URL("https://stats.cue.heyparley.app/stats");
  if (options.includeInternal) url.searchParams.set("includeInternal", "1");
  return new Request(url, {
    method: "GET",
    headers: options.token === undefined ? {} : { authorization: `Bearer ${options.token}` },
  });
};

describe("cue-stats worker", () => {
  it("deduplicates repeat pings per installId and tracks active and new windows", async () => {
    const env = makeEnv();
    const day = 24 * 60 * 60 * 1_000;
    const now = Date.UTC(2026, 11, 5, 7, 0, 0);

    // Install A: first seen 10 days ago, updated today to 0.2.2
    const res1 = await handleRequest(
      pingRequest({
        installId: shaHex("a"),
        version: "0.2.1",
        os: "macOS",
        arch: "arm64",
        mode: "desktop",
        channel: "stable",
        buildKind: "stable",
        internal: false,
      }),
      env,
      now - 10 * day,
    );
    assert.equal(res1.status, 204);

    const res2 = await handleRequest(
      pingRequest({
        installId: shaHex("a"),
        version: "0.2.2",
        os: "macOS",
        arch: "arm64",
        mode: "desktop",
        channel: "stable",
        buildKind: "stable",
        internal: false,
      }),
      env,
      now - 1_000,
    );
    assert.equal(res2.status, 204);

    // Install B: first seen 3 days ago on Linux web server
    const res3 = await handleRequest(
      pingRequest({
        installId: shaHex("b"),
        version: "0.2.1-beta.12",
        os: "Linux",
        arch: "x64",
        mode: "web",
        channel: "preview",
        buildKind: "rc",
        internal: false,
      }),
      env,
      now - 3 * day,
    );
    assert.equal(res3.status, 204);

    // Install C: new today
    const res4 = await handleRequest(
      pingRequest({
        installId: shaHex("c"),
        version: "0.2.2",
        os: "macOS",
        arch: "arm64",
        mode: "desktop",
        channel: "stable",
        buildKind: "stable",
        internal: false,
      }),
      env,
      now - 60_000,
    );
    assert.equal(res4.status, 204);

    // Install D: internal device (excluded by default)
    const res5 = await handleRequest(
      pingRequest({
        installId: shaHex("d"),
        version: "0.2.2",
        os: "macOS",
        arch: "arm64",
        mode: "desktop",
        channel: "stable",
        buildKind: "stable",
        internal: true,
      }),
      env,
      now,
    );
    assert.equal(res5.status, 204);

    const statsRes = await handleRequest(statsRequest({ token: "test-secret-token" }), env, now);
    assert.equal(statsRes.status, 200);
    const stats = (await statsRes.json()) as {
      readonly internalCount: number;
      readonly totals: Record<string, number>;
      readonly byVersion: ReadonlyArray<{ version: string; count: number; active7d: number }>;
      readonly byOs: ReadonlyArray<{ os: string; arch: string; count: number; active7d: number }>;
      readonly byMode: ReadonlyArray<{ mode: string; count: number; active7d: number }>;
    };

    assert.equal(stats.internalCount, 1);
    assert.deepEqual(stats.totals, {
      allTime: 3,
      active24h: 2,
      active7d: 3,
      active30d: 3,
      new24h: 1,
      new7d: 2,
      new30d: 3,
    });
    assert.deepEqual(stats.byVersion, [
      { version: "0.2.2", count: 2, active7d: 2 },
      { version: "0.2.1-beta.12", count: 1, active7d: 1 },
    ]);
    assert.deepEqual(stats.byOs, [
      { os: "macOS", arch: "arm64", count: 2, active7d: 2 },
      { os: "Linux", arch: "x64", count: 1, active7d: 1 },
    ]);
    assert.deepEqual(stats.byMode, [
      { mode: "desktop", count: 2, active7d: 2 },
      { mode: "web", count: 1, active7d: 1 },
    ]);

    const withInternalRes = await handleRequest(
      statsRequest({ token: "test-secret-token", includeInternal: true }),
      env,
      now,
    );
    const withInternal = (await withInternalRes.json()) as {
      readonly totals: Record<string, number>;
    };
    assert.equal(withInternal.totals.allTime, 4);
  });

  it("rejects malformed or oversized ping payloads", async () => {
    const env = makeEnv();
    const badId = await handleRequest(
      pingRequest({
        installId: "not-a-sha256",
        version: "0.2.1",
        os: "macOS",
        arch: "arm64",
        mode: "desktop",
        channel: "stable",
        buildKind: "stable",
      }),
      env,
    );
    assert.equal(badId.status, 400);

    const badOs = await handleRequest(
      pingRequest({
        installId: shaHex("a"),
        version: "0.2.1",
        os: "TempleOS",
        arch: "arm64",
        mode: "desktop",
        channel: "stable",
        buildKind: "stable",
      }),
      env,
    );
    assert.equal(badOs.status, 400);

    const oversized = await handleRequest(pingRequest("x".repeat(2_000)), env);
    assert.equal(oversized.status, 413);
  });

  it("enforces bearer auth on /stats and fails closed when unconfigured", async () => {
    const env = makeEnv("secret-123");
    assert.equal((await handleRequest(statsRequest(), env)).status, 401);
    assert.equal((await handleRequest(statsRequest({ token: "wrong" }), env)).status, 401);
    assert.equal((await handleRequest(statsRequest({ token: "secret-123" }), env)).status, 200);

    const unconfigured = makeEnv(null);
    assert.equal(
      (await handleRequest(statsRequest({ token: "anything" }), unconfigured)).status,
      503,
    );
  });

  it("answers /health and 404s unknown routes", async () => {
    const env = makeEnv();
    const health = await handleRequest(new Request("https://stats.cue.heyparley.app/health"), env);
    assert.equal(health.status, 200);
    assert.equal(await health.text(), "ok");

    const missing = await handleRequest(new Request("https://stats.cue.heyparley.app/nope"), env);
    assert.equal(missing.status, 404);
  });
});
