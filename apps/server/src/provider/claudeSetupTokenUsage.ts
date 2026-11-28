import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpClient, HttpClientRequest } from "effect/http";

import type { ClaudeCapabilitiesProbe } from "./ClaudeProvider.ts";

type ClaudeUsageResponse = Pick<
  SDKControlGetUsageResponse,
  "rate_limits_available" | "rate_limits"
>;

const MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const PROBE_MODEL = "claude-haiku-5-5";
// Subscription OAuth tokens only accept inference that identifies as Claude Code.
const CLAUDE_CODE_SYSTEM = "You are Claude Code, Anthropic's official CLI for Claude.";

function headerWindow(
  headers: Readonly<Record<string, string | undefined>>,
  window: "5h" | "7d",
): { readonly utilization: number; readonly resets_at: string | null } | null {
  const rawUtilization = headers[`anthropic-ratelimit-unified-${window}-utilization`]?.trim();
  const utilization = rawUtilization ? Number(rawUtilization) : NaN;
  if (!Number.isFinite(utilization) || utilization < 0) return null;
  const resetSeconds = Number(headers[`anthropic-ratelimit-unified-${window}-reset`]);
  const reset =
    Number.isFinite(resetSeconds) && resetSeconds > 0
      ? DateTime.make(resetSeconds * 1000)
      : Option.none();
  return {
    // Headers carry 0-1; get_usage reports percentages.
    utilization: utilization * 100,
    resets_at: Option.isSome(reset) ? DateTime.formatIso(reset.value) : null,
  };
}

/** Reads the unified subscription windows Anthropic attaches to every inference response. */
function claudeUnifiedHeadersToUsage(
  headers: Readonly<Record<string, string | undefined>>,
): ClaudeUsageResponse | undefined {
  const five_hour = headerWindow(headers, "5h");
  const seven_day = headerWindow(headers, "7d");
  if (!five_hour && !seven_day) return undefined;
  return { rate_limits_available: true, rate_limits: { five_hour, seven_day } };
}

/**
 * `claude setup-token` grants only `user:inference`, so get_usage and the OAuth usage endpoint
 * refuse it. A one-token Haiku request returns the same windows in its response headers.
 */
const readClaudeSetupTokenUsage = Effect.fn("readClaudeSetupTokenUsage")(
  function* (token: string) {
    const client = yield* HttpClient.HttpClient;
    const response = yield* HttpClientRequest.post(MESSAGES_URL).pipe(
      HttpClientRequest.setHeaders({
        authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "anthropic-version": "2023-06-01",
      }),
      HttpClientRequest.bodyJsonUnsafe({
        model: PROBE_MODEL,
        max_tokens: 1,
        system: CLAUDE_CODE_SYSTEM,
        messages: [{ role: "user", content: "." }],
      }),
      client.execute,
    );
    // A rejected request at the limit still carries the headers, so the status is not checked.
    return claudeUnifiedHeadersToUsage(response.headers);
  },
  Effect.timeout("10 seconds"),
  Effect.orElseSucceed(() => undefined),
);

/** Fills in the limits get_usage withholds from first-party setup-token sessions. */
export const withClaudeSetupTokenUsage = Effect.fn("withClaudeSetupTokenUsage")(function* (
  capabilities: ClaudeCapabilitiesProbe,
  environment: NodeJS.ProcessEnv,
) {
  const token = environment.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  if (
    !token ||
    capabilities.tokenSource !== "CLAUDE_CODE_OAUTH_TOKEN" ||
    capabilities.apiProvider !== "firstParty" ||
    environment.ANTHROPIC_BASE_URL?.trim() ||
    capabilities.usage?.rate_limits_available !== false
  ) {
    return capabilities;
  }
  const usage = yield* readClaudeSetupTokenUsage(token);
  if (!usage) return capabilities;
  return { ...capabilities, usage, usageCheckedAt: DateTime.formatIso(yield* DateTime.now) };
});
