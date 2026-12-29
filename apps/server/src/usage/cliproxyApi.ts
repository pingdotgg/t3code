import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  UsageLimitSourceError,
  type ProviderConsumeResetCreditResult,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
} from "@t3tools/contracts/providerUsageLimits";
import type { UsageLimitSourceConfig } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { transportErrorCode, UNTRUSTED_CERTIFICATE_CODES } from "../httpClientErrors.ts";
import { codexPlanLabel } from "../provider/CodexProvider.ts";
import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";
import { claudeUsageResponseToLimits } from "../provider/claudeUsageLimits.ts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

/** A hub with its management key already read from wherever the setting keeps it. */
export interface CliproxyHub {
  readonly url: UsageLimitSourceConfig["url"];
  readonly managementKey: string;
}

const AuthTimestamp = Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number])));

const AuthFile = Schema.Struct({
  id: Schema.String,
  auth_index: Schema.String,
  provider: Schema.String,
  email: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  status_message: Schema.optional(Schema.NullOr(Schema.String)),
  unavailable: Schema.optional(Schema.NullOr(Schema.Boolean)),
  last_refresh: AuthTimestamp,
  modtime: AuthTimestamp,
  id_token: Schema.optional(
    Schema.Struct({
      chatgpt_account_id: Schema.optional(Schema.String),
      chatgpt_plan_type: Schema.optional(Schema.String),
      plan_type: Schema.optional(Schema.String),
    }),
  ),
});
const AuthFiles = Schema.Struct({ files: Schema.Array(AuthFile) });
const AuthFileModels = Schema.Struct({
  models: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const ApiResponse = Schema.Struct({
  status_code: Schema.Number,
  header: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  body: Schema.String,
});
const isResetDelay = Schema.is(Schema.Int.check(Schema.isGreaterThan(0)));
const CodexWindow = Schema.Struct({
  used_percent: Schema.Number,
  reset_at: Schema.optional(Schema.NullOr(Schema.Number)),
  reset_after_seconds: Schema.optional(Schema.Unknown),
  limit_window_seconds: Schema.optional(Schema.Number),
});
const CodexUsage = Schema.Struct({
  plan_type: Schema.optional(Schema.String),
  rate_limit: Schema.NullOr(
    Schema.Struct({
      primary_window: Schema.optional(Schema.NullOr(CodexWindow)),
      secondary_window: Schema.optional(Schema.NullOr(CodexWindow)),
    }),
  ),
});
const OPTIONAL_HUB_CALL_TIMEOUT = "2 seconds";
// The usage endpoint can report a window without a utilization, as the CLI's own schema allows.
const ClaudeWindow = Schema.Struct({
  utilization: Schema.NullOr(Schema.Number),
  resets_at: Schema.NullOr(Schema.String),
});
const ClaudeUsage = Schema.Struct({
  five_hour: Schema.optional(Schema.NullOr(ClaudeWindow)),
  seven_day: Schema.optional(Schema.NullOr(ClaudeWindow)),
  spend: Schema.optional(Schema.Unknown),
  extra_usage: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        is_enabled: Schema.Boolean,
        monthly_limit: Schema.NullOr(Schema.Number),
        used_credits: Schema.NullOr(Schema.Number),
        utilization: Schema.NullOr(Schema.Number),
      }),
    ),
  ),
  limits: Schema.optional(
    Schema.Array(
      Schema.Struct({
        kind: Schema.String,
        percent: Schema.optional(Schema.NullOr(Schema.Number)),
        resets_at: Schema.optional(Schema.NullOr(Schema.String)),
        scope: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              model: Schema.optional(Schema.NullOr(Schema.Struct({ display_name: Schema.String }))),
            }),
          ),
        ),
      }),
    ),
  ),
});
const CreditList = Schema.Struct({
  credits: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: Schema.String,
      reset_type: Schema.String,
      expires_at: Schema.String,
    }),
  ),
});

const decodeAuthFiles = Schema.decodeUnknownEffect(AuthFiles);
const decodeAuthFileModels = Schema.decodeUnknownEffect(AuthFileModels);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeApiResponse = Schema.decodeUnknownEffect(ApiResponse);
const decodeCreditList = Schema.decodeUnknownEffect(Schema.fromJsonString(CreditList));
const decodeClaudeUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaudeUsage));
const decodeCodexUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(CodexUsage));
const GROK_USAGE_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const GrokUsageResponse = Schema.Struct({
  config: Schema.optional(
    Schema.Struct({
      creditUsagePercent: Schema.optional(Schema.Number),
      currentPeriod: Schema.optional(
        Schema.Struct({
          type: Schema.optional(Schema.String),
          start: Schema.optional(Schema.Unknown),
          end: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});

function parsePeriodBoundary(value: string | undefined) {
  if (
    !value ||
    value !== value.trim() ||
    !/^(?:\d{4}|[+-]\d{6})-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?|24:00(?::00(?:\.0+)?)?)(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      value,
    )
  ) {
    return Number.NaN;
  }
  // Date parsing can normalize impossible calendar dates instead of rejecting them.
  const datePart = value.slice(0, value.indexOf("T"));
  const date = DateTime.make(`${datePart}T00:00:00.000Z`);
  if (Option.isNone(date)) return Number.NaN;
  const parts = DateTime.toPartsUtc(date.value);
  if (parts.month !== Number(datePart.slice(-5, -3)) || parts.day !== Number(datePart.slice(-2))) {
    return Number.NaN;
  }
  return Date.parse(value);
}

function grokUsageResponseToLimits(response: typeof GrokUsageResponse.Type, checkedAt: string) {
  const period = response.config?.currentPeriod;
  const periodType = period?.type?.replace(/^USAGE_PERIOD_TYPE_/, "");
  const kind = periodType === "WEEKLY" ? "weekly" : periodType === "MONTHLY" ? "monthly" : "other";
  const start = typeof period?.start === "string" ? parsePeriodBoundary(period.start) : NaN;
  const end = parsePeriodBoundary(period?.end);
  const windowDurationMins = Math.round((end - start) / 60_000);
  let usedPercent = response.config?.creditUsagePercent;
  if (usedPercent === undefined && (kind === "weekly" || kind === "monthly") && start < end) {
    // Grok omits a zero percentage while retaining the complete subscription period.
    usedPercent = 0;
  }
  if (usedPercent === undefined || !Number.isFinite(usedPercent)) {
    return makeUsageLimits({ checkedAt, windows: [] });
  }
  const reset = period?.end ? DateTime.make(period.end) : Option.none();
  const window: ServerProviderUsageWindow = {
    id: "subscription",
    kind,
    label: kind === "weekly" ? "Weekly" : kind === "monthly" ? "Monthly" : "Subscription",
    usedPercent: clampPercent(usedPercent),
    ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
    ...(windowDurationMins > 0 ? { windowDurationMins } : {}),
  };
  return makeUsageLimits({ checkedAt, windows: [window] });
}

const decodeGrokUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(GrokUsageResponse));
const isUsageLimitSourceError = Schema.is(UsageLimitSourceError);

const RATE_LIMIT_FALLBACK_BASE_MS = 10 * 60_000;
const RATE_LIMIT_FALLBACK_MAX_MS = 60 * 60_000;
const MAX_RETRY_AFTER_MS = 2 * 60 * 60_000;
const UNAUTHORIZED_NO_METADATA_COOLDOWN_MS = 60 * 60_000;

const RATE_LIMIT_USAGE_DETAIL =
  "The provider is rate-limiting usage checks for this account. T3 Code will retry after the cooldown.";
export const CLIPROXY_AUTH_REAUTH_DETAIL =
  "The hub account's credentials are invalid or expired. Re-authenticate the account in the hub.";
export const CLIPROXY_UPSTREAM_UNAUTHORIZED_DETAIL =
  "The provider refused the hub request (HTTP 401).";

const AUTH_ERROR_STATUSES = new Set([
  "unauthorized",
  "unauthenticated",
  "expired",
  "revoked",
  "invalid",
  "reauth_required",
]);

const AUTH_ERROR_MESSAGE_PATTERN =
  /\b(?:unauthori[sz]ed|unauthenticated|invalid grant|invalid api key|invalid (?:(?:authentication|oauth|refresh|access) )?(?:token|credentials?)|credentials? (?:invalid(?:ated)?|expired|revoked|rejected)|(?:(?:refresh|access|oauth|auth(?:entication)?) )?token\b[^.\n]{0,30}\b(?:invalid(?:ated)?|expired|revoked|reused|rejected|already been used)|(?:expired|revoked|reused|invalidated) (?:(?:refresh|access|oauth|auth(?:entication)?) )?token|re ?auth(?:enticate|orize|entication)?|auth(?:entication)? (?:failed|error)|(?:http|status(?: code)?|code)[\s:=]+401)\b/;

const HTTP_MONTHS: Readonly<Record<string, number>> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

// RFC 9110 §5.6.7 HTTP-date formats (IMF-fixdate, obsolete RFC 850, and ANSI C asctime).
const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE_RE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

function normalizeHubBaseUrl(rawUrl: string): string | undefined {
  const base = URL.parse(rawUrl);
  if (!base || (base.protocol !== "http:" && base.protocol !== "https:")) return undefined;
  // Users often paste the hub's web panel URL, which ends in management.html.
  base.pathname = base.pathname.replace(/(\/management\.html)?\/?$/i, "/");
  base.search = "";
  base.hash = "";
  const normalized = base.toString();
  return URL.parse("v0/management/", normalized) ? normalized : undefined;
}

function parseUtcDateParts(
  year: number,
  monthName: string,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | undefined {
  const month = HTTP_MONTHS[monthName];
  if (month === undefined || hour > 23 || minute > 59 || second > 60) return undefined;
  const clampedSecond = Math.min(second, 59);
  const ms = Date.UTC(year, month, day, hour, minute, clampedSecond);
  const parts = DateTime.toPartsUtc(DateTime.makeUnsafe(ms));
  if (parts.year !== year || parts.month !== month + 1 || parts.day !== day) {
    return undefined;
  }
  return ms;
}

function parseHttpDateMs(value: string, nowMs: number): number | undefined {
  const imf = IMF_FIXDATE_RE.exec(value);
  if (imf) {
    return parseUtcDateParts(
      Number(imf[3]),
      imf[2]!,
      Number(imf[1]),
      Number(imf[4]),
      Number(imf[5]),
      Number(imf[6]),
    );
  }
  const rfc850 = RFC850_DATE_RE.exec(value);
  if (rfc850) {
    const currentYear = DateTime.toPartsUtc(DateTime.makeUnsafe(nowMs)).year;
    const century = Math.floor(currentYear / 100) * 100;
    let year = century + Number(rfc850[3]);
    if (year - currentYear > 50) year -= 100;
    else if (currentYear - year > 50) year += 100;
    return parseUtcDateParts(
      year,
      rfc850[2]!,
      Number(rfc850[1]),
      Number(rfc850[4]),
      Number(rfc850[5]),
      Number(rfc850[6]),
    );
  }
  const asctime = ASCTIME_DATE_RE.exec(value);
  if (asctime) {
    return parseUtcDateParts(
      Number(asctime[6]),
      asctime[1]!,
      Number(asctime[2]!.trim()),
      Number(asctime[3]),
      Number(asctime[4]),
      Number(asctime[5]),
    );
  }
  return undefined;
}

function parseRetryAfterMs(
  header: Readonly<Record<string, unknown>> | null | undefined,
  nowMs: number,
): number | undefined {
  if (!header) return undefined;
  for (const [key, rawValue] of Object.entries(header)) {
    if (key.toLowerCase() !== "retry-after" || rawValue === null || rawValue === undefined) {
      continue;
    }
    const candidates =
      typeof rawValue === "string"
        ? [rawValue]
        : Array.isArray(rawValue)
          ? rawValue.filter((entry): entry is string => typeof entry === "string")
          : [];
    for (const candidate of candidates) {
      const trimmed = candidate.trim();
      if (!trimmed) continue;
      if (/^\d+$/.test(trimmed)) {
        if (/^0+$/.test(trimmed)) continue;
        const ms = Number(trimmed) * 1000;
        return !Number.isFinite(ms) ? MAX_RETRY_AFTER_MS : Math.min(ms, MAX_RETRY_AFTER_MS);
      }
      const targetMs = parseHttpDateMs(trimmed, nowMs);
      if (targetMs !== undefined && targetMs > nowMs) {
        return Math.min(targetMs - nowMs, MAX_RETRY_AFTER_MS);
      }
    }
  }
  return undefined;
}

function fallbackRateLimitDelayMs(consecutiveCount: number): number {
  const step = Math.max(0, Math.min(consecutiveCount - 1, 3));
  return Math.min(RATE_LIMIT_FALLBACK_MAX_MS, RATE_LIMIT_FALLBACK_BASE_MS * 2 ** step);
}

function isAuthErrorAccount(account: AuthFile): boolean {
  const status = account.status?.trim().toLowerCase();
  if (!status) return false;
  if (AUTH_ERROR_STATUSES.has(status)) return true;
  if (status !== "error") return false;
  const message = account.status_message?.trim();
  if (!message) return false;
  const normalized = message.toLowerCase().replace(/[_-]+/g, " ");
  return AUTH_ERROR_MESSAGE_PATTERN.test(normalized);
}

function hasAuthRefreshMetadata(account: AuthFile): boolean {
  return (
    (account.last_refresh !== undefined &&
      account.last_refresh !== null &&
      account.last_refresh !== "") ||
    (account.modtime !== undefined && account.modtime !== null && account.modtime !== "")
  );
}

function accountLoginIdentity(account: AuthFile): string {
  return JSON.stringify([account.email ?? null, account.id_token?.chatgpt_account_id ?? null]);
}

function accountAuthFingerprint(account: AuthFile): string {
  // Exclude mutable status / status_message / updated_at so runtime status churn cannot bypass a 401 hold.
  return JSON.stringify([
    account.auth_index,
    account.last_refresh ?? null,
    account.modtime ?? null,
    account.email ?? null,
    account.id_token?.chatgpt_account_id ?? null,
  ]);
}

class UpstreamHttpFailure extends Schema.TaggedError<UpstreamHttpFailure>()("UpstreamHttpFailure", {
  statusCode: Schema.Number,
  detail: Schema.String,
  retryAfterMs: Schema.optional(Schema.Number),
}) {}
const isUpstreamHttpFailure = Schema.is(UpstreamHttpFailure);

interface RateLimitHold {
  readonly retryUntilMs: number;
  readonly consecutiveCount: number;
  readonly message: string;
}

interface UnauthorizedHold {
  readonly fingerprint: string;
  /** Undefined when the hub provides refresh timestamps; bounded fallback otherwise. */
  readonly retryUntilMs: number | undefined;
  readonly message: string;
}

interface AccountBackoff {
  readonly authIndex: string;
  readonly loginIdentity: string;
  readonly rateLimit?: RateLimitHold;
  readonly unauthorized?: UnauthorizedHold;
}

// Hub responses can contain credentials; expose only failure kind, HTTP status or Node code.
const describeManagementFailure = (error: unknown) => {
  if (Cause.isTimeoutError(error)) return "The hub did not answer within 15 seconds.";
  if (HttpClientError.isHttpClientError(error)) {
    const reason = error.reason;
    if (reason._tag === "StatusCodeError") {
      return `The hub answered with HTTP ${reason.response.status}.`;
    }
    const code = transportErrorCode(error);
    if (code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(code)) {
      return `The hub's TLS certificate is not trusted (${code}). If it comes from a private CA, add that CA to NODE_EXTRA_CA_CERTS.`;
    }
    if (code !== undefined) return `The hub request failed (${code}).`;
  }
  return "The hub management request failed.";
};
const decodeConsumeResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.Literals(["reset", "nothing_to_reset", "no_credit", "already_redeemed"]),
    }),
  ),
);

const CODEX_BASE = "https://chatgpt.com/backend-api/wham";
const CREDIT_URL = `${CODEX_BASE}/rate-limit-reset-credits`;

const CREDIT_REDEEM_NAMESPACE = new Uint8Array([
  0x6f, 0x1c, 0x2a, 0x9e, 0x2d, 0x4b, 0x4c, 0x1e, 0x9a, 0x7f, 0x3b, 0x8d, 0x5e, 0x0c, 0x1a, 0x42,
]);

// UUIDv5 per account and credit also deduplicates retries across T3 environments.
const creditRedeemRequestId = Effect.fn("CliproxyApi.creditRedeemRequestId")(function* (
  accountId: string,
  creditId: string,
) {
  const digest = yield* Digest.Digest;
  const name = new TextEncoder().encode(`${accountId}:${creditId}`);
  const input = new Uint8Array(CREDIT_REDEEM_NAMESPACE.length + name.length);
  input.set(CREDIT_REDEEM_NAMESPACE);
  input.set(name, CREDIT_REDEEM_NAMESPACE.length);
  const bytes = (yield* digest.digest(Digest.sha1, input).pipe(Effect.orDie)).slice(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Hex.encode(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
});

type AuthFile = typeof AuthFile.Type;
/** Sends one upstream request with the account's token, as GET or as a JSON POST of `data`. */
type HubCall = (
  url: string,
  data?: unknown,
) => Effect.Effect<string, UsageLimitSourceError | UpstreamHttpFailure | Schema.SchemaError>;
type HubReading = Omit<UsageLimitSourceAccount, "id" | "driver">;
interface HubProvider {
  readonly driver: ProviderDriverKind;
  readonly header: (account: AuthFile) => Record<string, string>;
  readonly read: (input: {
    readonly account: AuthFile;
    readonly call: HubCall;
    readonly checkedAt: string;
  }) => Effect.Effect<HubReading, UsageLimitSourceError | UpstreamHttpFailure | Schema.SchemaError>;
}

const listedIdentity = (account: AuthFile) => ({
  ...(account.email ? { email: account.email } : {}),
  ...(account.id_token?.chatgpt_account_id?.trim()
    ? { workspaceId: account.id_token.chatgpt_account_id.trim() }
    : {}),
});

const credits = Effect.fn("CliproxyApi.credits")(function* (call: HubCall) {
  const response = yield* decodeCreditList(yield* call(CREDIT_URL));
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  return response.credits
    .filter(
      (credit) =>
        credit.reset_type === "codex_rate_limits" &&
        credit.status === "available" &&
        Date.parse(credit.expires_at) > now,
    )
    .toSorted((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at));
});

const CODEX_HUB: HubProvider = {
  driver: ProviderDriverKind.make("codex"),
  header: (account) => ({
    Authorization: "Bearer $TOKEN$",
    "Content-Type": "application/json",
    "OpenAI-Beta": "codex-1",
    Originator: "Codex Desktop",
    ...(account.id_token?.chatgpt_account_id
      ? { "Chatgpt-Account-Id": account.id_token.chatgpt_account_id }
      : {}),
  }),
  read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
    const [[usage, receivedAtMs], available] = yield* Effect.all(
      [
        call(`${CODEX_BASE}/usage`).pipe(
          Effect.flatMap(decodeCodexUsage),
          Effect.zip(Clock.currentTimeMillis),
        ),
        credits(call).pipe(
          Effect.timeoutOption(OPTIONAL_HUB_CALL_TIMEOUT),
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        ),
      ],
      { concurrency: 2 },
    );
    const toWindow = (window: typeof CodexWindow.Type | null | undefined) =>
      window
        ? {
            usedPercent: window.used_percent,
            resetsAt:
              window.reset_at ??
              (isResetDelay(window.reset_after_seconds)
                ? receivedAtMs / 1000 + window.reset_after_seconds
                : null),
            ...(window.limit_window_seconds === undefined
              ? {}
              : { windowDurationMins: window.limit_window_seconds / 60 }),
          }
        : null;
    const next = available?.[0];
    const planType =
      usage.plan_type ?? account.id_token?.plan_type ?? account.id_token?.chatgpt_plan_type;
    return {
      ...listedIdentity(account),
      plan: codexPlanLabel(planType),
      usageLimits: {
        ...codexRateLimitsToLimits({
          checkedAt,
          snapshot: {
            planType: planType ?? null,
            primary: toWindow(usage.rate_limit?.primary_window),
            secondary: toWindow(usage.rate_limit?.secondary_window),
          },
        }),
        ...(available
          ? {
              resetCredits: {
                availableCount: available.length,
                ...(next
                  ? {
                      nextCreditId: next.id,
                      nextExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(next.expires_at)),
                    }
                  : {}),
              },
            }
          : {}),
      },
    };
  }),
};

const GROK_CLI_VERSION = "1.0.77";

// Keyed by the auth-files `provider`; accounts of any other provider are skipped.
const HUB_PROVIDERS = new Map<string, HubProvider>([
  ["codex", CODEX_HUB],
  [
    "claude",
    {
      driver: ProviderDriverKind.make("claudeAgent"),
      header: () => ({
        Authorization: "Bearer $TOKEN$",
        "anthropic-beta": "oauth-2025-04-20",
        // The OAuth usage endpoint can return 429 without a Claude Code user agent.
        "User-Agent": "claude-code/2.1.273",
      }),
      read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
        const usage = yield* decodeClaudeUsage(
          yield* call("https://api.anthropic.com/api/oauth/usage"),
        );
        const model_scoped = (usage.limits ?? []).flatMap((limit) =>
          limit.kind === "weekly_scoped" && limit.scope?.model && typeof limit.percent === "number"
            ? [
                {
                  display_name: limit.scope.model.display_name,
                  utilization: limit.percent,
                  resets_at: limit.resets_at ?? null,
                },
              ]
            : [],
        );
        const rateLimits = {
          five_hour: usage.five_hour ?? null,
          seven_day: usage.seven_day ?? null,
          model_scoped,
          spend: usage.spend,
          extra_usage: usage.extra_usage ?? null,
        };
        return {
          ...listedIdentity(account),
          plan: "Claude Subscription",
          usageLimits: claudeUsageResponseToLimits({
            checkedAt,
            response: { rate_limits_available: true, rate_limits: rateLimits },
          }).limits,
        };
      }),
    },
  ],
  [
    "xai",
    {
      // Grok Build logins report as the cursor driver; the legacy grok driver is retired.
      driver: ProviderDriverKind.make("cursor"),
      header: () => ({
        Authorization: "Bearer $TOKEN$",
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-version": GROK_CLI_VERSION,
        "User-Agent": `grok-cli/${GROK_CLI_VERSION}`,
      }),
      read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
        const usage = yield* decodeGrokUsage(yield* call(GROK_USAGE_URL));
        return {
          ...listedIdentity(account),
          usageLimits: grokUsageResponseToLimits(usage, checkedAt),
        };
      }),
    },
  ],
]);

export const makeCliproxyApi = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const backoffByHub = new Map<string, Map<string, AccountBackoff>>();
  const presentAccountsByHub = new Map<string, Set<string>>();

  const accountPresenceKey = (account: AuthFile) =>
    `${account.id}\0${account.auth_index}\0${accountLoginIdentity(account)}`;

  const matchingBackoff = (hubKey: string, account: AuthFile): AccountBackoff | undefined => {
    const entry = backoffByHub.get(hubKey)?.get(account.id);
    return entry &&
      entry.authIndex === account.auth_index &&
      entry.loginIdentity === accountLoginIdentity(account)
      ? entry
      : undefined;
  };

  const clearAccountBackoff = (
    hubKey: string,
    accountId: string,
    options?: {
      readonly authIndex?: string;
      readonly loginIdentity?: string;
      readonly observed?: {
        readonly rateLimit: RateLimitHold | undefined;
        readonly unauthorized: UnauthorizedHold | undefined;
      };
    },
  ) => {
    const hubBackoffs = backoffByHub.get(hubKey);
    if (!hubBackoffs) return;
    const current = hubBackoffs.get(accountId);
    if (!current) return;
    if (options?.authIndex !== undefined && current.authIndex !== options.authIndex) return;
    if (options?.loginIdentity !== undefined && current.loginIdentity !== options.loginIdentity) {
      return;
    }
    const nextRateLimit = options?.observed
      ? current.rateLimit === options.observed.rateLimit
        ? undefined
        : current.rateLimit
      : undefined;
    const nextUnauthorized = options?.observed
      ? current.unauthorized === options.observed.unauthorized
        ? undefined
        : current.unauthorized
      : undefined;
    if (nextRateLimit === undefined && nextUnauthorized === undefined) {
      hubBackoffs.delete(accountId);
      if (hubBackoffs.size === 0) backoffByHub.delete(hubKey);
      return;
    }
    hubBackoffs.set(accountId, {
      authIndex: current.authIndex,
      loginIdentity: current.loginIdentity,
      ...(nextRateLimit ? { rateLimit: nextRateLimit } : {}),
      ...(nextUnauthorized ? { unauthorized: nextUnauthorized } : {}),
    });
  };

  const updateAccountBackoff = (
    hubKey: string,
    account: AuthFile,
    update: (current: AccountBackoff | undefined) => AccountBackoff,
  ) => {
    // Ignore late completions for hubs or accounts removed/replaced while the request was in flight.
    if (!presentAccountsByHub.get(hubKey)?.has(accountPresenceKey(account))) return;
    let hubBackoffs = backoffByHub.get(hubKey);
    if (!hubBackoffs) {
      hubBackoffs = new Map();
      backoffByHub.set(hubKey, hubBackoffs);
    }
    hubBackoffs.set(account.id, update(matchingBackoff(hubKey, account)));
  };

  const pruneHubs = (activeHubUrls: ReadonlyArray<string>) => {
    const active = new Set<string>();
    for (const rawUrl of activeHubUrls) {
      const hubKey = normalizeHubBaseUrl(rawUrl);
      if (hubKey) active.add(hubKey);
    }
    for (const hubKey of backoffByHub.keys()) {
      if (!active.has(hubKey)) backoffByHub.delete(hubKey);
    }
    for (const hubKey of presentAccountsByHub.keys()) {
      if (!active.has(hubKey)) presentAccountsByHub.delete(hubKey);
    }
  };

  const executeManagement = Effect.fn("CliproxyApi.management")(function* <A, E>(
    hub: CliproxyHub,
    path: string,
    body: unknown,
    handle: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>,
  ) {
    const baseUrl = normalizeHubBaseUrl(hub.url);
    if (baseUrl === undefined) {
      return yield* new UsageLimitSourceError({ detail: "The hub URL is not valid." });
    }
    const url = yield* Effect.try({
      try: () => new URL(`v0/management/${path}`, baseUrl).toString(),
      catch: () => new UsageLimitSourceError({ detail: "The hub URL is not valid." }),
    });
    const request = (
      body === undefined ? HttpClientRequest.get(url) : HttpClientRequest.post(url)
    ).pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${hub.managementKey}`));
    return yield* client
      .execute(body === undefined ? request : request.pipe(HttpClientRequest.bodyJsonUnsafe(body)))
      .pipe(
        Effect.flatMap(handle),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout("15 seconds"),
        Effect.mapError((error) =>
          isUpstreamHttpFailure(error)
            ? error
            : new UsageLimitSourceError({ detail: describeManagementFailure(error) }),
        ),
      );
  });

  const management = (hub: CliproxyHub, path: string, body?: unknown) =>
    executeManagement(hub, path, body, (response) =>
      HttpClientResponse.filterStatusOk(response).pipe(Effect.flatMap((ok) => ok.json)),
    ).pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({ detail: describeManagementFailure(error) }),
      ),
    );

  const authFiles = Effect.fn("CliproxyApi.authFiles")(function* (hub: CliproxyHub) {
    const response = yield* management(hub, "auth-files");
    return (yield* decodeAuthFiles(response)).files;
  });

  // Older hubs lack this endpoint; the account then counts for every model of its driver.
  const routedModels = Effect.fn("CliproxyApi.routedModels")(function* (
    hub: CliproxyHub,
    account: AuthFile,
  ) {
    const response = yield* management(
      hub,
      `auth-files/models?name=${encodeURIComponent(account.id)}`,
    );
    return (yield* decodeAuthFileModels(response)).models.flatMap(({ id }) =>
      id.trim() ? [id.trim()] : [],
    );
  });

  const apiCall = Effect.fn("CliproxyApi.apiCall")(function* (
    hub: CliproxyHub,
    account: AuthFile,
    header: Record<string, string>,
    url: string,
    rateLimitDetail: string,
    data?: unknown,
  ) {
    const raw = yield* executeManagement(
      hub,
      "api-call",
      {
        auth_index: account.auth_index,
        method: data === undefined ? "GET" : "POST",
        url,
        header,
        ...(data === undefined ? {} : { data: yield* encodeJson(data) }),
      },
      (httpResponse) =>
        Effect.gen(function* () {
          if (httpResponse.status === 429) {
            const nowMs = yield* Clock.currentTimeMillis;
            const retryAfterMs = parseRetryAfterMs(httpResponse.headers, nowMs);
            return yield* new UpstreamHttpFailure({
              statusCode: 429,
              detail: rateLimitDetail,
              ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
            });
          }
          return yield* HttpClientResponse.filterStatusOk(httpResponse).pipe(
            Effect.flatMap((ok) => ok.json),
          );
        }),
    );
    const response = yield* decodeApiResponse(raw);
    if (response.status_code < 200 || response.status_code >= 300) {
      const nowMs = yield* Clock.currentTimeMillis;
      const retryAfterMs =
        response.status_code === 429 ? parseRetryAfterMs(response.header, nowMs) : undefined;
      return yield* new UpstreamHttpFailure({
        statusCode: response.status_code,
        detail:
          response.status_code === 429
            ? rateLimitDetail
            : response.status_code === 401
              ? CLIPROXY_UPSTREAM_UNAUTHORIZED_DETAIL
              : `The provider refused the hub request (HTTP ${response.status_code}).`,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      });
    }
    return response.body;
  });

  const readAccount = Effect.fn("CliproxyApi.readAccount")(function* (
    hub: CliproxyHub,
    hubKey: string,
    account: AuthFile,
    provider: HubProvider,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const unavailableReading = (message: string) => ({
      ...listedIdentity(account),
      usageLimits: makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message,
      }),
    });

    if (isAuthErrorAccount(account)) {
      // Preserve any active 429 cooldown so a transient auth-status flap cannot clear it.
      return {
        id: account.id,
        driver: provider.driver,
        ...unavailableReading(CLIPROXY_AUTH_REAUTH_DETAIL),
      };
    }

    const fingerprint = accountAuthFingerprint(account);
    const loginIdentity = accountLoginIdentity(account);
    const existing = matchingBackoff(hubKey, account);
    if (existing?.rateLimit && nowMs < existing.rateLimit.retryUntilMs) {
      return {
        id: account.id,
        driver: provider.driver,
        ...unavailableReading(existing.rateLimit.message),
      };
    }
    if (
      existing?.unauthorized &&
      existing.unauthorized.fingerprint === fingerprint &&
      (existing.unauthorized.retryUntilMs === undefined ||
        nowMs < existing.unauthorized.retryUntilMs)
    ) {
      return {
        id: account.id,
        driver: provider.driver,
        ...unavailableReading(existing.unauthorized.message),
      };
    }

    const observedRateLimit = existing?.rateLimit;
    const observedUnauthorized = existing?.unauthorized;
    const call: HubCall = (url, data) =>
      apiCall(hub, account, provider.header(account), url, RATE_LIMIT_USAGE_DETAIL, data);
    const reading = yield* provider.read({ account, call, checkedAt }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          // Only clear holds observed before this call so a concurrent 429/401 is never clobbered.
          if (observedRateLimit !== undefined || observedUnauthorized !== undefined) {
            clearAccountBackoff(hubKey, account.id, {
              authIndex: account.auth_index,
              loginIdentity,
              observed: { rateLimit: observedRateLimit, unauthorized: observedUnauthorized },
            });
          }
        }),
      ),
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (isUpstreamHttpFailure(error)) {
            if (error.statusCode === 429) {
              const responseNowMs = yield* Clock.currentTimeMillis;
              updateAccountBackoff(hubKey, account, (current) => {
                const consecutiveCount = (current?.rateLimit?.consecutiveCount ?? 0) + 1;
                const delayMs = error.retryAfterMs ?? fallbackRateLimitDelayMs(consecutiveCount);
                const retryUntilMs = Math.max(
                  current?.rateLimit?.retryUntilMs ?? 0,
                  responseNowMs + delayMs,
                );
                return {
                  authIndex: account.auth_index,
                  loginIdentity,
                  ...(current?.unauthorized ? { unauthorized: current.unauthorized } : {}),
                  rateLimit: {
                    retryUntilMs,
                    consecutiveCount,
                    message: error.detail,
                  },
                };
              });
            } else if (error.statusCode === 401) {
              const responseNowMs = yield* Clock.currentTimeMillis;
              updateAccountBackoff(hubKey, account, (current) => ({
                authIndex: account.auth_index,
                loginIdentity,
                ...(current?.rateLimit ? { rateLimit: current.rateLimit } : {}),
                unauthorized: {
                  fingerprint,
                  retryUntilMs: hasAuthRefreshMetadata(account)
                    ? undefined
                    : responseNowMs + UNAUTHORIZED_NO_METADATA_COOLDOWN_MS,
                  message: error.detail,
                },
              }));
            } else if (observedRateLimit !== undefined || observedUnauthorized !== undefined) {
              // Non-429/401 upstream response ends the observed expired rate-limit or auth holds.
              clearAccountBackoff(hubKey, account.id, {
                authIndex: account.auth_index,
                loginIdentity,
                observed: { rateLimit: observedRateLimit, unauthorized: observedUnauthorized },
              });
            }
            return unavailableReading(error.detail);
          }
          // Source-error details are already credential-free (status codes only).
          return unavailableReading(
            isUsageLimitSourceError(error)
              ? error.detail
              : "The hub could not read this account's usage.",
          );
        }),
      ),
    );
    return { id: account.id, driver: provider.driver, ...reading };
  });

  const readAccounts = Effect.fn("CliproxyApi.readAccounts")(function* (
    hub: CliproxyHub,
  ): Effect.fn.Return<
    {
      readonly accounts: ReadonlyArray<UsageLimitSourceAccount>;
      readonly unreadProviders: ReadonlyArray<string>;
    },
    UsageLimitSourceError
  > {
    const accounts = yield* authFiles(hub).pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({ detail: "The hub could not list accounts." }),
      ),
    );
    const hubKey = normalizeHubBaseUrl(hub.url)!;
    const readable = accounts.flatMap((account) => {
      const provider = HUB_PROVIDERS.get(account.provider);
      return provider && !account.disabled ? [{ account, provider }] : [];
    });
    const readableById = new Map(readable.map(({ account }) => [account.id, account]));
    presentAccountsByHub.set(
      hubKey,
      new Set(readable.map(({ account }) => accountPresenceKey(account))),
    );
    const hubBackoffs = backoffByHub.get(hubKey);
    if (hubBackoffs) {
      for (const [accountId, entry] of hubBackoffs) {
        const current = readableById.get(accountId);
        if (
          !current ||
          current.auth_index !== entry.authIndex ||
          accountLoginIdentity(current) !== entry.loginIdentity
        ) {
          hubBackoffs.delete(accountId);
        }
      }
      if (hubBackoffs.size === 0) backoffByHub.delete(hubKey);
    }
    const unreadProviders = [
      ...new Set(
        accounts.flatMap((account) =>
          account.disabled || HUB_PROVIDERS.has(account.provider) || !account.provider.trim()
            ? []
            : [account.provider.trim()],
        ),
      ),
    ].toSorted();
    // Model lists are optional, so their lookups run apart from the quota reads and stop at one
    // short deadline; a slow lookup must not push a refresh past its budget.
    const [readings, models] = yield* Effect.all(
      [
        Effect.forEach(
          readable,
          ({ account, provider }) => readAccount(hub, hubKey, account, provider),
          { concurrency: 16 },
        ),
        Effect.forEach(
          readable,
          ({ account }) =>
            routedModels(hub, account).pipe(
              Effect.timeoutOption("2 seconds"),
              Effect.orElseSucceed(() => Option.none()),
            ),
          { concurrency: "unbounded" },
        ),
      ],
      { concurrency: 2 },
    );
    return {
      accounts: readings.map((reading, index) => {
        const listed = models[index];
        return listed && Option.isSome(listed) ? { ...reading, models: listed.value } : reading;
      }),
      unreadProviders,
    };
  });

  const consume = Effect.fn("CliproxyApi.consume")(function* (
    hub: CliproxyHub,
    accountId: string,
    creditId: string,
  ): Effect.fn.Return<ProviderConsumeResetCreditResult, UsageLimitSourceError> {
    const operation = Effect.gen(function* () {
      const account = (yield* authFiles(hub)).find((account) => account.id === accountId);
      if (!account || account.disabled || account.provider !== "codex") {
        return yield* new UsageLimitSourceError({
          detail: "The Codex hub account is missing or disabled.",
        });
      }
      const body = yield* apiCall(
        hub,
        account,
        CODEX_HUB.header(account),
        `${CREDIT_URL}/consume`,
        "The provider is rate-limiting reset-credit redemptions for this account. Try again later.",
        {
          redeem_request_id: yield* creditRedeemRequestId(
            account.id_token?.chatgpt_account_id ?? account.id,
            creditId,
          ).pipe(Effect.provideService(Digest.Digest, digest)),
          credit_id: creditId,
        },
      );
      const response = yield* decodeConsumeResponse(body);
      const outcome = (
        {
          reset: "reset",
          nothing_to_reset: "nothingToReset",
          no_credit: "noCredit",
          already_redeemed: "alreadyRedeemed",
        } as const
      )[response.code];
      if (outcome !== "reset" && outcome !== "alreadyRedeemed") return { outcome };
      const hubKey = normalizeHubBaseUrl(hub.url);
      if (hubKey) {
        clearAccountBackoff(hubKey, account.id, {
          authIndex: account.auth_index,
          loginIdentity: accountLoginIdentity(account),
        });
      }
      const cleared = yield* management(hub, "reset-quota", {
        auth_index: account.auth_index,
      }).pipe(Effect.result);
      return {
        outcome,
        ...(cleared._tag === "Failure"
          ? {
              warning:
                "Credit redeemed, but the hub cooldown could not be cleared. Routing may resume after its cooldown expires.",
            }
          : {}),
      } as const;
    });
    return yield* operation.pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : isUpstreamHttpFailure(error)
            ? new UsageLimitSourceError({ detail: error.detail })
            : new UsageLimitSourceError({
                detail: "The hub returned an unexpected reset-credit response.",
              }),
      ),
    );
  });
  return { readAccounts, consume, pruneHubs };
});
