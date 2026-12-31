import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Digest from "effect/crypto/Digest";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";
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
  yield* fs.writeFileString(accountConfigPath, '{"oauthAccount":{"organizationUuid":"org-1"}}');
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

const readUsage = (configDir: string) =>
  ClaudeResetCredits.readLoginFingerprint(configDir).pipe(
    Effect.flatMap((expected) =>
      ClaudeResetCredits.readClaudeOAuthUsage(configDir, "2.1.0", expected),
    ),
    Effect.provide(Digest.layerWebCrypto),
  );

effectIt.layer(NodeServices.layer)("readClaudeOAuthUsage", (it) => {
  it.effect("skips the request if the saved login changed during the probe", () =>
    Effect.gen(function* () {
      const { configDir } = yield* writeLogin;
      const expected = yield* ClaudeResetCredits.readLoginFingerprint(configDir);
      expect(expected).toBeDefined();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.writeFileString(
        path.join(configDir, ".credentials.json"),
        '{"claudeAiOauth":{"accessToken":"other"}}',
      );
      const result = yield* ClaudeResetCredits.readClaudeOAuthUsage(configDir, "2.1.0", expected);
      expect(result).toBeUndefined();
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unexpected OAuth request")),
      ),
      Effect.provide(Digest.layerWebCrypto),
    ),
  );

  it.effect("follows a token refresh but rejects another account or organization", () =>
    Effect.gen(function* () {
      const { configDir } = yield* writeLogin;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const save = (accessToken: string, accountUuid: string, organizationUuid: string) =>
        fs.writeFileString(
          path.join(configDir, ".credentials.json"),
          `{"claudeAiOauth":{"accessToken":"${accessToken}","accountUuid":"${accountUuid}","organizationUuid":"${organizationUuid}"}}`,
        );
      const sent: Array<string | undefined> = [];
      const client = HttpClient.make((request) => {
        sent.push(request.headers.authorization);
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ five_hour: { utilization: 42, resets_at: null } }),
          ),
        );
      });
      yield* save("before", "account-1", "org-1");
      const expected = yield* ClaudeResetCredits.readLoginFingerprint(configDir);
      const read = ClaudeResetCredits.readClaudeOAuthUsage(configDir, "2.1.0", expected).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      yield* save("refreshed", "account-1", "org-1");
      expect((yield* read)?.rateLimits?.five_hour?.utilization).toBe(42);
      yield* save("other", "account-2", "org-1");
      expect(yield* read).toBeUndefined();
      yield* save("other", "account-1", "org-2");
      expect(yield* read).toBeUndefined();
      expect(sent).toEqual(["Bearer refreshed"]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(Digest.layerWebCrypto),
    ),
  );

  it.effect("keeps missing limits unavailable and accepts zero usage", () =>
    Effect.gen(function* () {
      const { configDir } = yield* writeLogin;
      const read = (body: unknown) =>
        readUsage(configDir).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HttpClient.HttpClient, respond(200, body)),
        );
      expect((yield* read({}))?.rateLimits).toBeNull();
      expect(
        (yield* read({ five_hour: null, seven_day: { utilization: null, resets_at: null } }))
          ?.rateLimits,
      ).toBeNull();
      expect(
        (yield* read({ seven_day: { utilization: 0, resets_at: null } }))?.rateLimits?.seven_day
          ?.utilization,
      ).toBe(0);
    }),
  );

  it.effect("timestamps usage before a delayed OAuth response", () =>
    Effect.gen(function* () {
      const { configDir } = yield* writeLogin;
      yield* TestClock.setTime(NOW);
      const client = HttpClient.make((request) =>
        TestClock.adjust("2 seconds").pipe(
          Effect.as(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ five_hour: { utilization: 42, resets_at: null } }),
            ),
          ),
        ),
      );
      const usage = yield* readUsage(configDir).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HttpClient.HttpClient, client),
      );
      expect(usage?.checkedAt).toBe("2026-09-22T12:00:00.000Z");
    }),
  );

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
              five_hour: { utilization: 42, resets_at: null },
              cedar_ember: { eligible: true, next_grant_id: "grant_a", grants: [grant({})] },
            }),
          ),
        );
      });
      const credits = yield* readUsage(configDir).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HttpClient.HttpClient, client),
      );
      expect(credits?.rateLimits?.five_hour?.utilization).toBe(42);
      expect(credits?.resetCredits).toMatchObject({ availableCount: 1, nextCreditId: "grant_a" });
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
