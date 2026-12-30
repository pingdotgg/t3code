// oxlint-disable-next-line effecttsgo/node-builtin-import -- the fake D1 loads its schema synchronously.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import type * as Workers from "@cloudflare/workers-types";
import * as D1Client from "@effect/sql-d1/D1Client";
import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as TestClock from "effect/testing/TestClock";

import * as AdminSite from "./adminSite.ts";
import * as Checks from "./Checks.ts";
import * as Incidents from "./Incidents.ts";
import * as PageCache from "./PageCache.ts";
import * as PublicSite from "./publicSite.ts";
import * as Uptime from "./Uptime.ts";

const ADMIN = "https://status-admin.t3.codes";
const PUBLIC = "https://status.t3.codes";
const AUTHOR = "maintainer@example.com";

/** The real schema and SQL on SQLite, which is what D1 runs. */
const database = () => {
  const sqlite = new NodeSqlite.DatabaseSync(":memory:");
  const migrations = new URL("../migrations/", import.meta.url);
  for (const file of NodeFS.readdirSync(migrations).toSorted()) {
    sqlite.exec(NodeFS.readFileSync(new URL(file, migrations), "utf8"));
  }
  const prepare = (sql: string, values: ReadonlyArray<NodeSqlite.SQLInputValue> = []) => ({
    bind: (...bound: ReadonlyArray<NodeSqlite.SQLInputValue>) => prepare(sql, bound),
    all: async () => prepare(sql, values).run(),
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

/** Seconds each URL takes to answer 200; one that is missing answers 503. */
let answers: Record<string, number> = {};
const client = HttpClient.make((request) => {
  const seconds = answers[new URL(request.url).hostname];
  return Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      new Response("", { status: seconds === undefined ? 503 : 200 }),
    ),
  ).pipe(Effect.delay(Duration.seconds(seconds ?? 0)));
});

const layerWith = (db: Workers.D1Database) =>
  Layer.mergeAll(Incidents.layer, Uptime.layer, Checks.layer).pipe(
    Layer.provide([D1Client.layer({ db }), Layer.succeed(HttpClient.HttpClient, client)]),
  );

const get = (url: string) => HttpServerRequest.fromWeb(new Request(url));
const submit = (path: string, fields: Record<string, string>, origin = ADMIN) =>
  HttpServerRequest.fromWeb(
    new Request(ADMIN + path, {
      method: "POST",
      headers: { origin },
      body: new URLSearchParams(fields),
    }),
  );

/** What the browser gets back from the admin. */
const admin = (request: HttpServerRequest.HttpServerRequest) =>
  AdminSite.handle(AUTHOR).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    Effect.map((response) => HttpServerResponse.toWeb(response)),
  );

const anonymous = (request: HttpServerRequest.HttpServerRequest) =>
  AdminSite.handle(undefined).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    Effect.map((response) => HttpServerResponse.toWeb(response)),
  );

const noCache = PageCache.PageCache.of({
  get: () => Effect.succeedNone,
  set: () => Effect.void,
});
const visit = (path: string) =>
  PublicSite.handle({ adminUrl: `${ADMIN}/` }).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, get(PUBLIC + path)),
    Effect.provideService(PageCache.PageCache, noCache),
    Effect.flatMap((response) => Effect.promise(() => HttpServerResponse.toWeb(response).text())),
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

      // The past incidents that migrations added are not news.
      expect(yield* visit("/feed.xml")).not.toContain("<entry>");

      const report = { service: "connect", level: "problems", title: "", body: "" };
      expect((yield* admin(submit("/report", report))).status).toBe(303);
      const second = yield* admin(
        submit("/report", { ...report, level: "down", body: "Reported twice." }),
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

      const update = { incidentId: "5", level: "down", body: "<b>Found</b> the cause." };
      yield* admin(submit("/post", update));
      const page = yield* visit("/");
      expect(page).toContain("T3 Connect is down");
      expect(page).toContain("&lt;b&gt;Found&lt;/b&gt; the cause.");
      expect(page).not.toContain(AUTHOR);

      yield* admin(submit("/resolve", { incidentId: "5", body: "" }));
      expect((yield* admin(submit("/post", update))).status).toBe(409);
      expect(yield* status).toMatchObject({ connect: { state: "unknown" }, incidents: [] });
      const feed = yield* visit("/feed.xml");
      expect([...feed.matchAll(/<title>(.*?)<\/title>/g)].map(([, title]) => title)).toEqual([
        "T3 Code Status",
        "Resolved: T3 Connect was down",
        "T3 Connect is down",
        "T3 Connect is down",
      ]);
      expect(feed).toContain("&lt;b&gt;Found&lt;/b&gt; the cause.");
      expect(feed).not.toContain(AUTHOR);
      expect(yield* visit("/")).toMatch(
        /Past incidents[\s\S]*T3 Connect was down[\s\S]*the cause\./,
      );
    }).pipe(Effect.provide(layerWith(database()))),
);

it.effect("a problem elsewhere never reads as a T3 Connect outage", () =>
  Effect.gen(function* () {
    const report = { service: "other", level: "down", title: "", body: "Downloads fail." };
    const refused = yield* admin(submit("/report", report));
    expect(refused.status).toBe(400);
    expect(yield* Effect.promise(() => refused.text())).toMatch(/>\n?Downloads fail\.<\/textarea/);
    yield* admin(submit("/report", { ...report, title: "Downloads fail" }));
    expect(yield* status).toMatchObject({
      connect: { state: "unknown" },
      incidents: [{ service: "other", title: "Downloads fail" }],
    });
  }).pipe(Effect.provide(layerWith(database()))),
);

it.effect("a check needs several bad minutes in a row, and a gap never clears trouble", () =>
  Effect.gen(function* () {
    const checks = yield* Checks.Checks;
    const start = Date.UTC(2026, 11, 28, 2);
    yield* TestClock.setTime(start);
    const fine = { "relay.t3.codes": 0.2, "app.t3.codes": 0.2, "t3.codes": 0.2 };
    /** One check at each of these minutes, then what the page shows for T3 Connect. */
    const check = Effect.fnUntraced(function* (relay: number, ...minutes: ReadonlyArray<number>) {
      answers = { ...fine, "relay.t3.codes": relay };
      for (const minute of minutes) {
        yield* TestClock.setTime(start + minute * 60_000);
        const running = yield* Effect.forkChild(checks.run(start + minute * 60_000 + 40));
        yield* TestClock.adjust("8 seconds");
        yield* Fiber.join(running);
      }
      const [connect] = yield* (yield* Uptime.Uptime).list;
      const { problems = 0, down = 0, checks: counted = 0 } = connect?.days.at(-1) ?? {};
      return [connect?.state, counted, problems, down];
    });

    expect(yield* check(0.2, 0)).toEqual(["working", 1, 0, 0]);
    expect(yield* visit("/")).toContain("All systems working");
    // As on 27 December: the relay answers 200, but too slowly to connect.
    expect(yield* check(4.8, 1)).toEqual(["working", 2, 0, 0]);
    expect(yield* check(4.8, 2, 3)).toEqual(["down", 4, 1, 1]);
    // Cloudflare may run the same minute twice.
    expect(yield* check(4.8, 3)).toEqual(["down", 4, 1, 1]);

    // Nobody has reported it, so the page doesn't call it an outage, but it can't look fine either.
    const page = yield* visit("/");
    expect(page).toContain("No problems reported");
    expect(page).toContain("Since 4 Oct");
    expect(yield* status).toMatchObject({ connect: { state: "unknown" }, incidents: [] });

    expect(yield* check(0.2, 4, 5, 6, 7, 20)).toEqual(["down", 9, 1, 6]);
    expect(yield* check(0.2, 21, 22, 23, 24)).toEqual(["working", 13, 1, 9]);
    yield* TestClock.adjust("4 minutes");
    expect(yield* status).toMatchObject({ connect: { state: "unknown" } });

    // The percentage waits for the first full 90 days, which start on 4 October.
    yield* TestClock.setTime(Date.UTC(2026, 11, 31, 12));
    expect(yield* visit("/")).not.toContain("% uptime");
    yield* TestClock.setTime(Date.UTC(2027, 0, 1, 12));
    expect(yield* visit("/")).toContain("99.87% uptime over 90 days");
  }).pipe(Effect.provide(layerWith(database()))),
);

it.effect("refuses requests that skipped the sign-in or came from another site", () =>
  Effect.gen(function* () {
    const report = { service: "connect", level: "down", title: "", body: "" };
    const refused = [
      yield* anonymous(get(`${ADMIN}/`)),
      yield* anonymous(submit("/report", report)),
      yield* admin(submit("/report", report, "https://evil.example")),
      yield* admin(submit("/report", report, "null")),
    ];
    expect(refused.map((response) => response.status)).toEqual([403, 403, 403, 403]);
    expect(yield* status).toMatchObject({ incidents: [] });
  }).pipe(Effect.provide(layerWith(database()))),
);

it.effect("says it doesn't know when the database is down", () =>
  Effect.gen(function* () {
    expect(yield* visit("/")).toContain("confirm the current status");
    expect(yield* visit("/feed.xml")).not.toContain("<feed");
    expect(yield* status).toMatchObject({ connect: { state: "unknown" } });
  }).pipe(
    Effect.provide(
      layerWith({
        prepare: () => ({ bind: () => ({}) }),
        batch: () => Promise.reject(new Error("D1_ERROR")),
      } as unknown as Workers.D1Database),
    ),
  ),
);

it.effect("browsers never keep a cached page", () =>
  Effect.gen(function* () {
    // What Cloudflare returns for a page stored with `max-age=0`.
    const stored = new Response("stored", {
      headers: { "cache-control": "public, max-age=14400, s-maxage=15" },
    });
    const response = yield* PublicSite.handle({ adminUrl: `${ADMIN}/` }).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, get(`${PUBLIC}/`)),
      Effect.provideService(PageCache.PageCache, {
        get: () => Effect.succeedSome(HttpServerResponse.fromWeb(stored)),
        set: () => Effect.void,
      }),
      Effect.map((served) => HttpServerResponse.toWeb(served)),
    );
    expect(response.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=15");
    expect(yield* Effect.promise(() => response.text())).toBe("stored");
  }).pipe(Effect.provide(layerWith(database()))),
);
