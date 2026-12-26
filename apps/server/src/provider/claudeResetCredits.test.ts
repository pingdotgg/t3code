import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as ClaudeResetCredits from "./claudeResetCredits.ts";
import * as ResetCreditCoordinator from "./resetCreditCoordinator.ts";

const NOW = Date.parse("2026-09-22T12:00:00.000Z");
const grant = (overrides: Record<string, unknown>) => ({
  id: "grant_a",
  resets_left: 1,
  usable_now: true,
  ...overrides,
});

const writeLogin = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  yield* fs.writeFileString(
    path.join(directory, ".credentials.json"),
    '{"claudeAiOauth":{"accessToken":"oauth-token"}}',
  );
  const accountConfigPath = path.join(directory, ".claude.json");
  yield* fs.writeFileString(accountConfigPath, '{"oauthAccount":{"organizationUuid":"org-1"}}');
  return { configDir: directory, accountConfigPath };
});

const respond = (status: number, body: unknown) =>
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status }))),
  );

const usage = (cedarEmber: unknown) => ({ status: 200, body: { cedar_ember: cedarEmber } });
const rateLimited = { status: 429, body: {} };

/** A reader whose requests are answered by `answers` in turn, the last one repeating. */
const makeReader = Effect.fn(function* (
  answers: ReadonlyArray<{
    status: number;
    body: unknown;
    after?: Duration.Input;
    retryAfter?: string;
  }>,
  redemptionAttempts: Effect.Effect<number> = Effect.succeed(0),
) {
  const { configDir } = yield* writeLogin;
  const requests = yield* Ref.make(0);
  const sent = yield* Queue.unbounded<void>();
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const index = yield* Ref.getAndUpdate(requests, (count) => count + 1);
      yield* Queue.offer(sent, undefined);
      const answer = answers[Math.min(index, answers.length - 1)]!;
      if (answer.after) yield* Effect.sleep(answer.after);
      return HttpClientResponse.fromWeb(
        request,
        Response.json(answer.body, {
          status: answer.status,
          ...(answer.retryAfter ? { headers: { "retry-after": answer.retryAfter } } : {}),
        }),
      );
    }),
  );
  const read = yield* ClaudeResetCredits.makeClaudeResetCreditsReader(
    configDir,
    redemptionAttempts,
  );
  return {
    configDir,
    /** The sign-in is read from disk first, so time may only move once the request is out. */
    requestSent: Queue.take(sent),
    requestCount: Ref.get(requests),
    read: () =>
      read("2.1.0").pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HttpClient.HttpClient, client),
      ),
  };
});

effectIt.layer(NodeServices.layer)("makeClaudeResetCreditsReader", (it) => {
  it.effect("reads the grants with the CLI's request", () =>
    Effect.gen(function* () {
      const { configDir } = yield* writeLogin;
      const client = HttpClient.make((request) => {
        expect(request.method).toBe("GET");
        expect(request.url).toBe("https://api.anthropic.com/api/oauth/usage");
        expect(UrlParams.toString(request.urlParams)).toBe("cedar_ember=1&skip_spend=1");
        expect(request.headers.authorization).toBe("Bearer oauth-token");
        expect(request.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
        expect(request.headers["user-agent"]).toBe("claude-cli/2.1.0 (external, cli)");
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              cedar_ember: { eligible: true, next_grant_id: "grant_a", grants: [grant({})] },
            }),
          ),
        );
      });
      const read = yield* ClaudeResetCredits.makeClaudeResetCreditsReader(
        configDir,
        Effect.succeed(0),
      );
      yield* TestClock.setTime(NOW);
      const reading = yield* read("2.1.0").pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HttpClient.HttpClient, client),
      );
      expect(reading).toEqual({
        resetCredits: expect.objectContaining({ availableCount: 1, nextCreditId: "grant_a" }),
        resetCreditsReadAt: "2026-09-22T12:00:00.000Z",
      });
    }),
  );

  it.effect("offers each kind of reset by its own grant", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const { read } = yield* makeReader([
        usage({
          eligible: true,
          next_grant_id: "weekly_a",
          grants: [
            grant({ id: "weekly_a", clears: ["seven_day"], ends_at: "2026-12-10T22:00:00Z" }),
            grant({
              id: "fable_a",
              clears: ["seven_day_overage_included"],
              gives_back_weekly: true,
              ends_at: "2027-03-09T07:59:00Z",
            }),
            grant({ id: "fable_b", gives_back_weekly: true, type: "weekly" }),
            grant({ id: "session_a", type: "session" }),
            grant({ id: "spent", clears: ["seven_day"], resets_left: 0 }),
          ],
        }),
      ]);
      const credits = (yield* read())?.resetCredits;
      expect(
        credits?.options?.map(({ creditId, label, availableCount }) => [
          creditId,
          label,
          availableCount,
        ]),
      ).toEqual([
        ["session_a", "5-hour reset", 1],
        ["weekly_a", "Weekly reset", 1],
        ["fable_a", "Fable reset", 2],
      ]);
      expect(credits).toMatchObject({ availableCount: 4, nextCreditId: "weekly_a" });
    }),
  );

  it.effect("keeps the other resets on offer when the next one expires while rate limited", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const { read } = yield* makeReader([
        usage({
          eligible: true,
          next_grant_id: "session_a",
          grants: [
            grant({ id: "session_a", type: "session", ends_at: "2026-09-22T12:02:00Z" }),
            grant({ id: "weekly_b", type: "weekly", ends_at: "2026-09-23T12:00:00Z" }),
          ],
        }),
        rateLimited,
      ]);
      yield* read();

      yield* TestClock.adjust("1 minute");
      expect(yield* read()).toMatchObject({
        resetCredits: { availableCount: 2, nextCreditId: "session_a" },
        resetCreditsReadAt: "2026-09-22T12:00:00.000Z",
      });

      yield* TestClock.adjust("2 minutes");
      const kept = yield* read();
      expect(kept).toMatchObject({
        resetCredits: { availableCount: 1, nextCreditId: "weekly_b" },
        resetCreditsReadAt: "2026-09-22T12:00:00.000Z",
      });
      expect(kept?.resetCredits?.options?.map((option) => option.creditId)).toEqual(["weekly_b"]);

      yield* TestClock.adjust("1 day");
      expect((yield* read())?.resetCredits).toMatchObject({ availableCount: 0 });
    }),
  );

  it.effect("keeps an answer of no resets through a rate limit, with the time it was given", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const attempts = yield* Ref.make(0);
      const { read } = yield* makeReader(
        [
          usage({ eligible: true, next_grant_id: "grant_a", grants: [grant({})] }),
          usage({ eligible: false }),
          rateLimited,
        ],
        Ref.get(attempts),
      );
      yield* read();
      yield* TestClock.adjust("1 minute");
      const none = { noResetCredits: true, resetCreditsReadAt: "2026-09-22T12:01:00.000Z" };
      expect(yield* read()).toEqual(none);
      yield* TestClock.adjust("1 minute");
      expect(yield* read()).toEqual(none);
      yield* Ref.set(attempts, 1);
      expect(yield* read()).toBeUndefined();
    }),
  );

  it.effect("waits as long as Claude asks after a 429, five minutes to an hour", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const one = usage({ eligible: true, next_grant_id: "grant_a", grants: [grant({})] });
      const { read, requestCount } = yield* makeReader([
        one,
        rateLimited,
        { ...rateLimited, retryAfter: "7200" },
        one,
      ]);
      yield* read();
      yield* read();
      expect(yield* requestCount).toBe(2);

      yield* TestClock.adjust("4 minutes");
      expect((yield* read())?.resetCredits?.availableCount).toBe(1);
      expect(yield* requestCount).toBe(2);

      yield* TestClock.adjust("1 minute");
      yield* read();
      expect(yield* requestCount).toBe(3);

      yield* TestClock.adjust("59 minutes");
      yield* read();
      expect(yield* requestCount).toBe(3);

      yield* TestClock.adjust("1 minute");
      // A read is dated when Claude answers it, whatever the age of the usage windows beside it.
      expect(yield* read()).toEqual({
        resetCredits: expect.objectContaining({ availableCount: 1 }),
        resetCreditsReadAt: "2026-09-22T13:05:00.000Z",
      });
      expect(yield* requestCount).toBe(4);
    }),
  );

  it.effect("drops the kept resets once a redemption starts or the sign-in changes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const one = usage({ eligible: true, next_grant_id: "grant_a", grants: [grant({})] });

      const attempts = yield* Ref.make(0);
      const redeemed = yield* makeReader([one, rateLimited], Ref.get(attempts));
      yield* redeemed.read();
      expect((yield* redeemed.read())?.resetCredits?.availableCount).toBe(1);
      yield* Ref.set(attempts, 1);
      expect(yield* redeemed.read()).toBeUndefined();

      const switched = yield* makeReader([one, rateLimited]);
      yield* switched.read();
      yield* fs.writeFileString(
        path.join(switched.configDir, ".credentials.json"),
        '{"claudeAiOauth":{"accessToken":"another-token"}}',
      );
      expect(yield* switched.read()).toBeUndefined();

      const revoked = yield* makeReader([one, { status: 401, body: {} }, rateLimited]);
      yield* revoked.read();
      expect(yield* revoked.read()).toBeUndefined();
      expect(yield* revoked.read()).toBeUndefined();
    }),
  );

  it.effect("drops a balance read while a redemption was under way", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const coordinator = yield* ResetCreditCoordinator.ResetCreditCoordinator;
      const { read } = yield* makeReader(
        [usage({ eligible: true, next_grant_id: "grant_a", grants: [grant({})] }), rateLimited],
        coordinator.attempts("login"),
      );
      const claiming = yield* Deferred.make<void>();
      const claimed = yield* Deferred.make<void>();
      const redemption = yield* coordinator
        .redeem("login", () =>
          Deferred.succeed(claiming, undefined).pipe(
            Effect.andThen(Deferred.await(claimed)),
            Effect.as("reset" as const),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(claiming);
      expect((yield* read())?.resetCredits?.availableCount).toBe(1);
      yield* Deferred.succeed(claimed, undefined);
      yield* Fiber.join(redemption);
      expect(yield* read()).toBeUndefined();
    }).pipe(Effect.provide(ResetCreditCoordinator.layerTest)),
  );

  it.effect("takes an answer inside ten seconds and falls back to the kept resets after", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const one = usage({ eligible: true, next_grant_id: "grant_a", grants: [grant({})] });
      const { read, requestSent } = yield* makeReader([
        { ...one, after: "9500 millis" },
        { ...one, after: "10500 millis" },
      ]);

      const answered = yield* read().pipe(Effect.forkChild);
      yield* requestSent;
      yield* TestClock.adjust("9500 millis");
      expect((yield* Fiber.join(answered))?.resetCredits).toMatchObject({ availableCount: 1 });

      const late = yield* read().pipe(Effect.forkChild);
      yield* requestSent;
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(late)).toMatchObject({
        resetCredits: { availableCount: 1 },
        resetCreditsReadAt: "2026-09-22T12:00:09.500Z",
      });
    }),
  );
});

const ClaimBody = Schema.fromJsonString(
  Schema.Struct({ program: Schema.String, grant_id: Schema.String, request_id: Schema.String }),
);
const decodeClaimBody = Schema.decodeEffect(ClaimBody);

const consume = (client: HttpClient.HttpClient, ids = { grantId: "grant_a", requestId: "r-1" }) =>
  Effect.gen(function* () {
    const login = yield* writeLogin;
    return yield* ClaudeResetCredits.consumeClaudeResetCredit({
      ...login,
      version: "2.1.0",
      ...ids,
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.result,
    );
  });

effectIt.layer(NodeServices.layer)("consumeClaudeResetCredit", (it) => {
  it.effect("claims the grant for the organization", () =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          expect(request.method).toBe("POST");
          expect(request.url).toBe(
            "https://api.anthropic.com/api/organizations/org-1/reset_rate_limits",
          );
          expect(request.headers.authorization).toBe("Bearer oauth-token");
          const body =
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
          expect(yield* decodeClaimBody(body)).toEqual({
            program: "cedar_ember",
            grant_id: "grant_a",
            request_id: "r-1",
          });
          return HttpClientResponse.fromWeb(request, Response.json({ result: "reset" }));
        }).pipe(Effect.orDie),
      );
      expect(yield* consume(client)).toMatchObject({ _tag: "Success", success: "reset" });
    }),
  );

  it.effect("maps each answer to an outcome or a failure", () =>
    Effect.gen(function* () {
      for (const [result, outcome] of [
        ["not_limited", "nothingToReset"],
        ["already_used", "alreadyRedeemed"],
        ["ineligible", "noCredit"],
      ] as const) {
        expect(yield* consume(respond(200, { result }))).toMatchObject({ success: outcome });
      }
      for (const client of [
        respond(200, { result: "cooldown" }),
        respond(429, {}),
        respond(401, {}),
      ]) {
        const result = yield* consume(client);
        expect(result).toMatchObject({ _tag: "Failure" });
        if (result._tag === "Failure") {
          expect(ClaudeResetCredits.isSettledClaudeResetCreditFailure(result.failure)).toBe(true);
        }
      }
      for (const client of [respond(500, {}), respond(200, { result: "unavailable" })]) {
        const unanswered = yield* consume(client);
        expect(unanswered).toMatchObject({ _tag: "Failure" });
        if (unanswered._tag === "Failure") {
          expect(ClaudeResetCredits.isSettledClaudeResetCreditFailure(unanswered.failure)).toBe(
            false,
          );
        }
      }
    }),
  );
});
