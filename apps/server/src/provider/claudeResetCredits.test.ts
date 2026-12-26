import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as ClaudeResetCredits from "./claudeResetCredits.ts";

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
  yield* fs.writeFileString(
    accountConfigPath,
    '{"oauthAccount":{"organizationUuid":"org-1","accountUuid":"user-1"}}',
  );
  return { configDir: directory, accountConfigPath };
});

const respond = (status: number, body: unknown) =>
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status }))),
  );

describe("claudeResetCreditsToContract", () => {
  it("offers each kind of reset by its own grant", () => {
    const credits = ClaudeResetCredits.claudeResetCreditsToContract(
      {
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
      },
      NOW,
    );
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
  });
});

effectIt.layer(NodeServices.layer)("readClaudeResetCredits", (it) => {
  it.effect("reads the grants with the CLI's request", () =>
    Effect.gen(function* () {
      const login = yield* writeLogin;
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
      const reader = yield* ClaudeResetCredits.makeClaudeResetCreditsReader;
      const credits = yield* reader
        .read({ ...login, version: "2.1.0" })
        .pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HttpClient.HttpClient, client),
        );
      expect(credits).toMatchObject({ availableCount: 1, nextCreditId: "grant_a" });
    }),
  );

  it.effect("keeps the last credits through failed reads and backs off after a 429", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const login = yield* writeLogin;
      const fs = yield* FileSystem.FileSystem;
      const credits = {
        cedar_ember: {
          eligible: true,
          next_grant_id: "grant_a",
          grants: [grant({ ends_at: "2026-09-22T12:12:00Z" })],
        },
      };
      let answer = { status: 200, body: credits as unknown };
      let requests = 0;
      const client = HttpClient.make((request) => {
        requests += 1;
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(answer.body, { status: answer.status, headers: { "retry-after": "0" } }),
          ),
        );
      });
      const reader = yield* ClaudeResetCredits.makeClaudeResetCreditsReader;
      const read = reader.read({ ...login, version: "2.1.0" }).pipe(
        Effect.map((result) => result?.nextCreditId),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HttpClient.HttpClient, client),
      );
      expect(yield* read).toBe("grant_a");

      answer = { status: 500, body: {} };
      expect(yield* read).toBe("grant_a");
      answer = { status: 429, body: {} };
      expect(yield* read).toBe("grant_a");
      expect(requests).toBe(3);
      yield* TestClock.adjust("4 minutes");
      expect(yield* read).toBe("grant_a");
      expect(requests).toBe(3);
      yield* TestClock.adjust("1 minute");
      expect(yield* read).toBe("grant_a");
      expect(requests).toBe(4);

      // Claude Code rewrites the account file while it runs.
      yield* fs.writeFileString(login.accountConfigPath, "{");
      expect(yield* read).toBe("grant_a");
      expect(requests).toBe(4);

      // Another account neither sees these credits nor waits for this account's limit.
      yield* fs.writeFileString(
        login.accountConfigPath,
        '{"oauthAccount":{"organizationUuid":"org-1","accountUuid":"user-2"}}',
      );
      expect(yield* read).toBeUndefined();
      expect(requests).toBe(5);

      // Without an account ID, a new token in the same organization may be another account.
      yield* fs.writeFileString(
        login.accountConfigPath,
        '{"oauthAccount":{"organizationUuid":"org-1"}}',
      );
      yield* reader.forget;
      answer = { status: 200, body: credits };
      expect(yield* read).toBe("grant_a");
      yield* fs.writeFileString(
        `${login.configDir}/.credentials.json`,
        '{"claudeAiOauth":{"accessToken":"other-token"}}',
      );
      answer = { status: 429, body: {} };
      expect(yield* read).toBeUndefined();

      // A spent credit stays gone, even if Claude refuses the next read.
      answer = { status: 200, body: credits };
      yield* TestClock.adjust("5 minutes");
      expect(yield* read).toBe("grant_a");
      yield* reader.forget;
      answer = { status: 429, body: {} };
      expect(yield* read).toBeUndefined();

      // Answers that do speak for the credits replace them.
      yield* reader.forget;
      for (const cleared of [
        { status: 200, body: { cedar_ember: { eligible: false } } },
        { status: 401, body: {} },
      ]) {
        answer = { status: 200, body: credits };
        expect(yield* read).toBe("grant_a");
        answer = cleared;
        expect(yield* read).toBeUndefined();
      }

      answer = { status: 200, body: credits };
      expect(yield* read).toBe("grant_a");
      answer = { status: 429, body: {} };
      yield* read;
      yield* TestClock.adjust("3 minutes");
      expect(yield* read).toBeUndefined();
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
