// oxlint-disable-next-line effecttsgo/node-builtin-import -- the fake D1 loads its schema synchronously.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import type * as Workers from "@cloudflare/workers-types";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AdminSite from "./adminSite.ts";
import * as Incidents from "./Incidents.ts";
import * as PublicSite from "./publicSite.ts";

const ADMIN = "https://status-admin.t3.codes";
const PUBLIC = "https://status.t3.codes";
const AUTHOR = "maintainer@example.com";

/** The real schema and SQL on SQLite, which is what D1 runs. */
const database = () => {
  const sqlite = new NodeSqlite.DatabaseSync(":memory:");
  sqlite.exec(
    NodeFS.readFileSync(new URL("../migrations/0001_incidents.sql", import.meta.url), "utf8"),
  );
  const prepare = (sql: string, values: ReadonlyArray<NodeSqlite.SQLInputValue> = []) => ({
    bind: (...bound: ReadonlyArray<NodeSqlite.SQLInputValue>) => prepare(sql, bound),
    run: () => {
      const statement = sqlite.prepare(sql);
      if (statement.columns().length > 0) return { results: statement.all(...values), meta: {} };
      return { results: [], meta: { changes: Number(statement.run(...values).changes) } };
    },
  });
  return {
    prepare,
    batch: async (statements: ReadonlyArray<ReturnType<typeof prepare>>) =>
      statements.map((statement) => statement.run()),
  } as unknown as Workers.D1Database;
};

const layerWith = (db: Workers.D1Database) =>
  Incidents.layer.pipe(Layer.provide(Layer.succeed(Incidents.Database, db)));

const submit = (path: string, fields: Record<string, string>, origin = ADMIN) =>
  new Request(ADMIN + path, {
    method: "POST",
    headers: { origin },
    body: new URLSearchParams(fields),
  });

const noCache = { match: async () => undefined, put: async () => {} };
const visit = (path: string) =>
  PublicSite.handle(new Request(PUBLIC + path), { cache: noCache, adminUrl: `${ADMIN}/` }).pipe(
    Effect.flatMap((response) => Effect.promise(() => response.text())),
  );
const status = visit("/status.json").pipe(Effect.map((body): unknown => JSON.parse(body)));

it.effect(
  "a maintainer opens, updates and resolves an outage that the page and the apps show",
  () =>
    Effect.gen(function* () {
      expect(yield* status).toEqual({
        connect: { state: "unknown", since: null, checkedAt: null },
        incidents: [],
      });

      const report = { service: "connect", level: "problems", title: "", body: "" };
      expect((yield* AdminSite.handle(submit("/report", report), AUTHOR)).status).toBe(303);
      const second = yield* AdminSite.handle(
        submit("/report", { ...report, level: "down", body: "Reported twice." }),
        AUTHOR,
      );
      expect(second.status).toBe(409);
      // The text and level move to the open incident's update form, not to a report about something else.
      expect(yield* Effect.promise(() => second.text())).toMatch(
        /action="\/post"[\s\S]*value="down"\s+checked[\s\S]*>\n?Reported twice\.<\/textarea[\s\S]*action="\/resolve"/,
      );
      expect(yield* status).toMatchObject({
        connect: { state: "problems" },
        incidents: [{ title: "T3 Connect is having problems" }],
      });

      const update = { incidentId: "1", level: "down", body: "<b>Found</b> the cause." };
      yield* AdminSite.handle(submit("/post", update), AUTHOR);
      const page = yield* visit("/");
      expect(page).toContain("T3 Connect is down");
      expect(page).toContain("&lt;b&gt;Found&lt;/b&gt; the cause.");
      expect(page).not.toContain(AUTHOR);

      yield* AdminSite.handle(submit("/resolve", { incidentId: "1", body: "" }), AUTHOR);
      expect((yield* AdminSite.handle(submit("/post", update), AUTHOR)).status).toBe(409);
      expect(yield* status).toMatchObject({ connect: { state: "unknown" }, incidents: [] });
      expect(yield* visit("/")).toContain("Past incidents");
    }).pipe(Effect.provide(layerWith(database()))),
);

it.effect("a problem elsewhere never reads as a T3 Connect outage", () =>
  Effect.gen(function* () {
    const report = { service: "other", level: "down", title: "", body: "Downloads fail." };
    const refused = yield* AdminSite.handle(submit("/report", report), AUTHOR);
    expect(refused.status).toBe(400);
    expect(yield* Effect.promise(() => refused.text())).toMatch(/>\n?Downloads fail\.<\/textarea/);
    yield* AdminSite.handle(submit("/report", { ...report, title: "Downloads fail" }), AUTHOR);
    expect(yield* status).toMatchObject({
      connect: { state: "unknown" },
      incidents: [{ service: "other", title: "Downloads fail" }],
    });
  }).pipe(Effect.provide(layerWith(database()))),
);

it.effect("refuses requests that skipped the sign-in or came from another site", () =>
  Effect.gen(function* () {
    const report = { service: "connect", level: "down", title: "", body: "" };
    const refused = [
      yield* AdminSite.handle(new Request(`${ADMIN}/`), undefined),
      yield* AdminSite.handle(submit("/report", report), undefined),
      yield* AdminSite.handle(submit("/report", report, "https://evil.example"), AUTHOR),
      yield* AdminSite.handle(submit("/report", report, "null"), AUTHOR),
    ];
    expect(refused.map((response) => response.status)).toEqual([403, 403, 403, 403]);
    expect(yield* status).toMatchObject({ incidents: [] });
  }).pipe(Effect.provide(layerWith(database()))),
);

it.effect("says it doesn't know when the database is down", () =>
  Effect.gen(function* () {
    expect(yield* visit("/")).toContain("We can't confirm the current status");
    expect(yield* status).toMatchObject({ connect: { state: "unknown" } });
  }).pipe(
    Effect.provide(
      layerWith({
        prepare: () => ({}),
        batch: () => Promise.reject(new Error("D1_ERROR")),
      } as unknown as Workers.D1Database),
    ),
  ),
);
