import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Queue from "effect/Queue";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as CursorAccountReader from "./CursorAccountReader.ts";

import { makeCursorAccountUsageReader } from "./accountUsage.ts";
import type { CursorCredentialSource } from "./accountCache.ts";

interface DashboardRequest {
  readonly url: string;
  readonly init: RequestInit;
  readonly page: number;
  readonly headers: Headers;
}

const dashboard = (
  answer: (request: DashboardRequest) => Response | Promise<Response>,
  membership = { userId: 1, teamIds: [] as number[] },
) =>
  HttpClient.make((request, url, signal, fiber) =>
    Effect.tryPromise({
      try: async () => {
        const init = Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit);
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        if (
          url.pathname === "/auth/exchange_user_api_key" &&
          request.headers.authorization?.startsWith("Bearer header.")
        ) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ accessToken: request.headers.authorization.slice(7) }),
          );
        }
        if (url.pathname.endsWith("/GetMe")) {
          return HttpClientResponse.fromWeb(request, Response.json({ userId: membership.userId }));
        }
        if (url.pathname.endsWith("/GetTeams")) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ teams: membership.teamIds.map((id) => ({ id })) }),
          );
        }
        const response = await answer({
          url: url.toString(),
          init: { ...init, signal, body },
          page: JSON.parse(body).page,
          headers: new Headers(request.headers),
        });
        return HttpClientResponse.fromWeb(request, response);
      },
      catch: (cause) =>
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, cause }),
        }),
    }),
  );

const readAccountUsage = (
  credentialSource: CursorCredentialSource,
  sinceMs: number,
  endDate: number,
  answer: (request: DashboardRequest) => Response | Promise<Response>,
  membership?: { userId: number; teamIds: number[] },
) =>
  makeCursorAccountUsageReader.pipe(
    Effect.flatMap((read) => read(credentialSource, sinceMs, endDate)),
    Effect.provideService(HttpClient.HttpClient, dashboard(answer, membership)),
  );

describe("Cursor account history", () => {
  it.effect(
    "reads paginated Cursor account history including headless calls with separate cache tokens",
    () =>
      Effect.gen(function* () {
        const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|demo", exp: 4102444800 })).toString("base64url")}.signature`;
        const credential = { kind: "apiKey", apiKey: accessToken } as const;
        const pages: number[] = [];
        const signals: AbortSignal[] = [];
        const request = ({ url, init, headers, page }: DashboardRequest) => {
          assert.strictEqual(
            url,
            "https://api2.cursor.sh/aiserver.v1.DashboardService/GetFilteredUsageEvents",
          );
          assert.strictEqual(init.redirect, "error");
          assert.strictEqual(headers.get("connect-protocol-version"), "1");
          assert.strictEqual(headers.get("content-type"), "application/json");
          assert.strictEqual(headers.get("authorization"), `Bearer ${accessToken}`);
          const body = { page };
          pages.push(body.page);
          if (init.signal) signals.push(init.signal);
          return Response.json({
            totalUsageEventsCount: 1001,
            usageEventsDisplay: Array.from({ length: body.page === 1 ? 1000 : 1 }, (_, index) => ({
              timestamp: String(1780000000000 + ((body.page - 1) * 1000 + index) * 1000),
              model: "claude-sonnet-4-5",
              conversationId: `conversation-${body.page}`,
              isHeadless: body.page === 2,
              chargedCents: 0,
              tokenUsage: {
                inputTokens: 10,
                outputTokens: 5,
                cacheReadTokens: 30,
                cacheWriteTokens: 2,
                totalCents: 25,
              },
            })),
          });
        };
        const result = yield* readAccountUsage(credential, 0, 1781000000000, request);
        assert.isNull(result.error);
        assert.deepStrictEqual(pages, [1, 2]);
        assert.lengthOf(signals, 2);
        assert.notStrictEqual(signals[0], signals[1]);
        assert.strictEqual(result.records.length, 1001);
        assert.strictEqual(result.records.at(-1)?.sessionId, "conversation-2");
        assert.deepStrictEqual(result.records[0]?.totals, {
          uncachedInputTokens: 10,
          cachedInputTokens: 30,
          cacheCreationTokens: 2,
          outputTokens: 5,
          reasoningTokens: 0,
        });
        assert.strictEqual(result.records[0]?.reportedCostUsd, 0.25);
        assert.strictEqual(
          result.records[0]?.dedupeKey,
          "cursor-account:2188c26da759c4fae3aa0252fc6d725eff0922ef0b022551e6f0987d02bfab33:3149aaf8419ad6b66ef7330853d8fe85e6f2e9876e2ad5e85f88bee8c8d6d133:0",
        );
        assert.isFalse(result.accountKey?.includes("demo") ?? true);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("includes each team's own-user history alongside personal history", () =>
    Effect.gen(function* () {
      const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|demo" })).toString("base64url")}.signature`;
      const scopes: unknown[] = [];
      const result = yield* readAccountUsage(
        { kind: "apiKey", apiKey: accessToken },
        0,
        1781000000000,
        async ({ init }) => {
          const body = JSON.parse(String(init.body));
          scopes.push([body.teamId, body.userId]);
          const team = body.teamId !== undefined;
          return Response.json({
            totalUsageEventsCount: 1,
            usageEventsDisplay: [
              {
                timestamp: "1780000000000",
                model: "gpt-5",
                conversationId: "same-conversation",
                tokenUsage: { cacheReadTokens: team ? 5_000_000 : 10 },
              },
            ],
          });
        },
        { userId: 42, teamIds: [7, 8, 7] },
      );
      assert.isNull(result.error);
      assert.deepStrictEqual(scopes, [
        [undefined, undefined],
        [7, 42],
        [8, 42],
      ]);
      assert.strictEqual(
        result.records.reduce((sum, row) => sum + row.totals.cachedInputTokens, 0),
        10_000_010,
      );
      assert.strictEqual(new Set(result.records.map((row) => row.dedupeKey)).size, 3);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("counts events once when account and team history overlap", () =>
    Effect.gen(function* () {
      const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|demo" })).toString("base64url")}.signature`;
      const event = (conversationId: string) => ({
        timestamp: "1780000000000",
        model: "grok-4.7-high",
        conversationId,
        tokenUsage: { inputTokens: 10, totalCents: 25 },
      });
      const shared = event("shared");
      const repeated = event("repeated");
      const eventsByTeam = new Map<number | undefined, unknown[]>([
        [undefined, [shared, repeated, repeated, event("account-only")]],
        [7, [shared, repeated, event("team-only")]],
      ]);
      const result = yield* readAccountUsage(
        { kind: "apiKey", apiKey: accessToken },
        0,
        1781000000000,
        ({ init }) => {
          const events = eventsByTeam.get(JSON.parse(String(init.body)).teamId) ?? [];
          return Response.json({
            totalUsageEventsCount: events.length,
            usageEventsDisplay: events,
          });
        },
        { userId: 42, teamIds: [7] },
      );
      assert.isNull(result.error);
      assert.deepStrictEqual(result.records.map((row) => row.sessionId).sort(), [
        "account-only",
        "repeated",
        "repeated",
        "shared",
        "team-only",
      ]);
      assert.strictEqual(new Set(result.records.map((row) => row.dedupeKey)).size, 5);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("skips a team that denies its history but not a rejected sign-in", () =>
    Effect.gen(function* () {
      const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|demo" })).toString("base64url")}.signature`;
      const read = (message: string) =>
        readAccountUsage(
          { kind: "apiKey", apiKey: accessToken },
          0,
          1781000000000,
          ({ init }) => {
            const { teamId } = JSON.parse(String(init.body));
            return teamId === 8
              ? Response.json({ code: "unauthenticated", message }, { status: 401 })
              : Response.json({
                  totalUsageEventsCount: 1,
                  usageEventsDisplay: [
                    {
                      timestamp: "1780000000000",
                      model: "grok-4.7-high",
                      conversationId: `conversation-${teamId ?? "account"}`,
                      tokenUsage: { inputTokens: 10 },
                    },
                  ],
                });
          },
          { userId: 42, teamIds: [7, 8] },
        );
      for (const message of [
        "User is not a member of this team",
        "User not authorized for this team",
      ]) {
        const result = yield* read(message);
        assert.isNull(result.error);
        assert.deepStrictEqual(
          result.records.map((row) => row.sessionId),
          ["conversation-account", "conversation-7"],
        );
      }
      const rejected = yield* read("Error");
      assert.isNotNull(rejected.error);
      assert.deepStrictEqual(rejected.records, []);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.each([{ exp: undefined, lifetime: "5 minutes" }] as const)(
    "reuses discovery for $lifetime, invalidates rejected auth, and isolates API keys",
    ({ exp, lifetime }) =>
      Effect.gen(function* () {
        const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|demo", exp })).toString("base64url")}.signature`;
        const requests: string[] = [];
        let rejected = false;
        const client = dashboard(
          () => (rejected ? new Response(null, { status: 401 }) : Response.json({})),
          { userId: 42, teamIds: [7] },
        ).pipe(
          HttpClient.mapRequest((request) => {
            requests.push(request.url.split("/").at(-1)!);
            return request;
          }),
        );
        yield* Effect.gen(function* () {
          const reader = yield* CursorAccountReader.CursorAccountReader;
          const credential = { kind: "apiKey", apiKey: accessToken } as const;
          assert.isNull((yield* reader.read(credential, 0, 1781000000000)).error);
          requests.length = 0;
          assert.isNull((yield* reader.read(credential, 0, 1781000000000)).error);
          assert.deepStrictEqual(requests, ["GetFilteredUsageEvents", "GetFilteredUsageEvents"]);
          rejected = true;
          assert.isNotNull((yield* reader.read(credential, 0, 1781000000000)).error);
          rejected = false;
          requests.length = 0;
          assert.isNull((yield* reader.read(credential, 0, 1781000000000)).error);
          assert.include(requests, "GetTeams");
          requests.length = 0;
          yield* TestClock.adjust(lifetime);
          yield* reader.read(credential, 0, 1781000000000);
          assert.include(requests, "GetTeams");
          requests.length = 0;
          yield* reader.read({ ...credential, apiKey: accessToken + "other" }, 0, 1781000000000);
          assert.include(requests, "GetTeams");
        }).pipe(
          Effect.provide(
            CursorAccountReader.layer.pipe(
              Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
            ),
          ),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("accepts confirmed empty Cursor usage but rejects error envelopes", () =>
    Effect.gen(function* () {
      const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|demo" })).toString("base64url")}.signature`;
      const credential = { kind: "apiKey", apiKey: accessToken } as const;
      for (const body of [
        {},
        { totalUsageEventsCount: 0 },
        { totalUsageEventsCount: 0, usageEventsDisplay: [] },
      ]) {
        const result = yield* readAccountUsage(credential, 0, 1781000000000, async () =>
          Response.json(body),
        );
        assert.isNull(result.error);
        assert.deepStrictEqual(result.records, []);
        assert.isFalse(result.missing);
      }
      for (const body of [
        { error: "upstream error" },
        { detail: "unknown error envelope" },
        { totalUsageEventsCount: 0, error: "upstream error" },
        null,
        [],
        "invalid",
        0,
      ]) {
        const result = yield* readAccountUsage(credential, 0, 1781000000000, async () =>
          Response.json(body),
        );
        assert.isNotNull(result.error);
        assert.deepStrictEqual(result.records, []);
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "does not present truncated Cursor account pages or authentication failures as complete history",
    () =>
      Effect.gen(function* () {
        const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|demo", exp: 4102444800 })).toString("base64url")}.signature`;
        const credential = { kind: "apiKey", apiKey: accessToken } as const;
        const event = {
          timestamp: "1780000000000",
          model: "gpt-5",
          tokenUsage: { inputTokens: 1 },
        };
        for (const listedOnReread of [false, true]) {
          let requests = 0;
          const read = yield* Effect.forkChild(
            readAccountUsage(credential, 0, 1781000000000, () =>
              Response.json({
                totalUsageEventsCount: 2,
                usageEventsDisplay: ++requests > 1 && listedOnReread ? [event, event] : [event],
              }),
            ),
          );
          yield* TestClock.adjust("2 seconds");
          const result = yield* Fiber.join(read);
          assert.strictEqual(requests, 2);
          assert.strictEqual(result.error === null, listedOnReread);
          assert.lengthOf(result.records, listedOnReread ? 2 : 0);
        }
        const denied = yield* readAccountUsage(
          credential,
          0,
          1781000000000,
          async () => new Response(accessToken, { status: 401 }),
        );
        assert.isNotNull(denied.error);
        assert.isFalse(denied.error?.includes(accessToken) ?? true);
        assert.deepStrictEqual(denied.records, []);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("readCursorAccountUsage", () => {
  it.effect("reads an API key's account history through Cursor's API", () =>
    Effect.gen(function* () {
      const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|demo" })).toString("base64url")}.signature`;
      const requests: Array<readonly [string, string | null]> = [];
      const result = yield* readAccountUsage(
        { kind: "apiKey", apiKey: "api-key" },
        0,
        1781000000000,
        ({ url, headers }) => {
          requests.push([url, headers.get("authorization")]);
          return url.endsWith("/auth/exchange_user_api_key")
            ? Response.json({ accessToken })
            : Response.json({
                totalUsageEventsCount: 1,
                usageEventsDisplay: [
                  { timestamp: "1780000000000", model: "gpt-5", tokenUsage: { outputTokens: 4 } },
                ],
              });
        },
      );
      assert.isNull(result.error);
      assert.deepStrictEqual(requests, [
        ["https://api2.cursor.sh/auth/exchange_user_api_key", "Bearer api-key"],
        [
          "https://api2.cursor.sh/aiserver.v1.DashboardService/GetFilteredUsageEvents",
          `Bearer ${accessToken}`,
        ],
      ]);
      assert.strictEqual(result.records[0]?.totals.outputTokens, 4);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("stops waiting for an API key exchange that never answers", () =>
    Effect.gen(function* () {
      const read = yield* Effect.forkChild(
        readAccountUsage(
          { kind: "apiKey", apiKey: "api-key" },
          0,
          1781000000000,
          () => new Promise<Response>(() => {}),
        ),
      );
      yield* TestClock.adjust("10 seconds");
      const result = yield* Fiber.join(read);
      assert.strictEqual(result.error, "Cursor account usage could not be read.");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.each([{ queued: false }])(
    "reads concurrent pages in order with a full request deadline after queuing: $queued",
    ({ queued }) =>
      Effect.gen(function* () {
        const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|demo" })).toString("base64url")}.signature`;
        const started = yield* Queue.unbounded<void>();
        const firstBatch = yield* Deferred.make<void>();
        const secondBatch = yield* Deferred.make<void>();
        let delayedRequests = 0;
        let inFlight = 0;
        let mostInFlight = 0;
        const client = dashboard(
          async ({ page }) => {
            inFlight++;
            mostInFlight = Math.max(mostInFlight, inFlight);
            for (let turn = page; turn < 9; turn++) await Promise.resolve();
            inFlight--;
            return Response.json({
              totalUsageEventsCount: 8001,
              usageEventsDisplay: Array.from({ length: page === 9 ? 1 : 1000 }, (_, index) => ({
                timestamp: String(1780000000000 + (page - 1) * 1000 + index),
                model: "gpt-5",
                tokenUsage: { inputTokens: 1 },
              })),
            });
          },
          { userId: 42, teamIds: queued ? [7] : [] },
        ).pipe(
          HttpClient.transform((response, request) => {
            if (!queued || !request.url.endsWith("/GetFilteredUsageEvents")) return response;
            const body =
              request.body._tag === "Uint8Array"
                ? JSON.parse(new TextDecoder().decode(request.body.body))
                : {};
            if (body.page === 1) return response;
            return Effect.gen(function* () {
              const batch = delayedRequests++ < 6 ? firstBatch : secondBatch;
              yield* Queue.offer(started, undefined);
              yield* Deferred.await(batch);
              return yield* response;
            });
          }),
        );
        const read = yield* Effect.forkChild(
          makeCursorAccountUsageReader.pipe(
            Effect.flatMap((reader) =>
              reader({ kind: "apiKey", apiKey: accessToken }, 0, 1781000000000),
            ),
            Effect.provideService(HttpClient.HttpClient, client),
          ),
        );
        if (queued) {
          yield* Effect.all(Array.from({ length: 6 }, () => Queue.take(started)));
          yield* TestClock.adjust("6 seconds");
          yield* Deferred.succeed(firstBatch, undefined);
          yield* Effect.all(Array.from({ length: 6 }, () => Queue.take(started)));
          yield* TestClock.adjust("6 seconds");
          yield* Deferred.succeed(secondBatch, undefined);
        }
        const result = yield* Fiber.join(read);
        assert.isNull(result.error);
        assert.strictEqual(mostInFlight, 6);
        assert.deepStrictEqual(
          result.records.map((record) => record.timestampMs),
          Array.from({ length: 8001 }, (_, index) => 1780000000000 + index),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
