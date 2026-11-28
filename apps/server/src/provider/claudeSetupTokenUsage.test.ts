import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vite-plus/test";

import type { ClaudeCapabilitiesProbe } from "./ClaudeProvider.ts";
import { withClaudeSetupTokenUsage } from "./claudeSetupTokenUsage.ts";

const LIMIT_HEADERS = {
  "anthropic-ratelimit-unified-5h-utilization": "0.25",
  "anthropic-ratelimit-unified-5h-reset": "1795913400",
  "anthropic-ratelimit-unified-7d-utilization": "1.0",
  "anthropic-ratelimit-unified-7d-reset": "1796252400",
};

const setupToken: ClaudeCapabilitiesProbe = {
  email: undefined,
  subscriptionType: undefined,
  tokenSource: "CLAUDE_CODE_OAUTH_TOKEN",
  apiKeySource: undefined,
  apiProvider: "firstParty",
  slashCommands: [],
  usage: { rate_limits_available: false, rate_limits: null },
};
const tokenEnv = { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-test" };

const respond = (status: number, headers: Record<string, string>) =>
  HttpClient.make((request) => {
    expect(request.url).toBe("https://api.anthropic.com/v1/messages");
    expect(request.headers.authorization).toBe("Bearer sk-ant-oat-test");
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, Response.json({}, { status, headers })),
    );
  });
const refuseRequests = HttpClient.make(() => Effect.die("must not send a request"));

effectIt.effect("reads both windows from the inference headers, even when rejected", () =>
  Effect.gen(function* () {
    for (const status of [200, 429]) {
      const capabilities = yield* withClaudeSetupTokenUsage(setupToken, tokenEnv).pipe(
        Effect.provideService(HttpClient.HttpClient, respond(status, LIMIT_HEADERS)),
      );
      expect(capabilities.usage).toEqual({
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 25, resets_at: "2026-11-29T00:50:00.000Z" },
          seven_day: { utilization: 100, resets_at: "2026-12-02T23:00:00.000Z" },
        },
      });
      expect(capabilities.usageCheckedAt).toBeDefined();
    }
  }),
);

effectIt.effect("keeps the probe when the headers carry no windows", () =>
  Effect.gen(function* () {
    const capabilities = yield* withClaudeSetupTokenUsage(setupToken, tokenEnv).pipe(
      Effect.provideService(HttpClient.HttpClient, respond(401, {})),
    );
    expect(capabilities).toBe(setupToken);
  }),
);

effectIt.effect("sends nothing unless a first-party setup-token lacks usage", () =>
  Effect.gen(function* () {
    const cases: ReadonlyArray<[ClaudeCapabilitiesProbe, NodeJS.ProcessEnv]> = [
      [{ ...setupToken, tokenSource: "oauth" }, tokenEnv],
      [{ ...setupToken, apiProvider: "bedrock" }, tokenEnv],
      [{ ...setupToken, usage: { rate_limits_available: true, rate_limits: {} } }, tokenEnv],
      [setupToken, {}],
      [setupToken, { ...tokenEnv, ANTHROPIC_BASE_URL: "https://gateway.example.com" }],
    ];
    for (const [capabilities, environment] of cases) {
      const result = yield* withClaudeSetupTokenUsage(capabilities, environment).pipe(
        Effect.provideService(HttpClient.HttpClient, refuseRequests),
      );
      expect(result).toBe(capabilities);
    }
  }),
);
