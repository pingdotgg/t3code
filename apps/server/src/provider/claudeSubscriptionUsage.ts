import {
  query as claudeQuery,
  type SDKControlGetUsageResponse,
  type SDKRateLimitInfo,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  ClaudeSettings,
  ServerProviderSubscriptionUsage,
  ServerProviderSubscriptionUsageExtra,
  ServerProviderSubscriptionUsageWindow,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as LaunchedChild from "../process/launchedChild.ts";
import { buildClaudeCapabilitiesProbeQueryOptions, waitForAbortSignal } from "./ClaudeProvider.ts";
import { resolveClaudeSdkExecutablePath } from "./Drivers/ClaudeExecutable.ts";
import { hasClaudeManagedMcpConfig, makeClaudeEnvironment } from "./Drivers/ClaudeHome.ts";
import { customClaudeApiEndpointHost, readClaudeSettingsEnv } from "./Drivers/ClaudeSkills.ts";

export const CLAUDE_USAGE_URL = "https://claude.ai/settings/usage";

const INITIALIZE_TIMEOUT_MS = 15_000;
const GET_USAGE_TIMEOUT_MS = 10_000;
const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;

const KNOWN_WINDOWS: Readonly<
  Record<
    "five_hour" | "seven_day" | "seven_day_opus" | "seven_day_sonnet" | "seven_day_oauth_apps",
    Pick<ServerProviderSubscriptionUsageWindow, "kind" | "label" | "windowDurationMins">
  >
> = {
  five_hour: { kind: "session", label: "Session (5h)", windowDurationMins: SESSION_MINS },
  seven_day: { kind: "weekly", label: "Weekly", windowDurationMins: WEEK_MINS },
  seven_day_opus: { kind: "weekly", label: "Weekly · Opus", windowDurationMins: WEEK_MINS },
  seven_day_sonnet: { kind: "weekly", label: "Weekly · Sonnet", windowDurationMins: WEEK_MINS },
  seven_day_oauth_apps: {
    kind: "weekly",
    label: "Weekly · OAuth apps",
    windowDurationMins: WEEK_MINS,
  },
};

const THIRD_PARTY_ENV_KEYS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

class ClaudeUsageSdkError extends Schema.TaggedError<ClaudeUsageSdkError>()("ClaudeUsageSdkError", {
  operation: Schema.Literals(["initialize", "get_usage"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Claude usage query ${this.operation} failed.`;
  }
}

const isClaudeUsageSdkError = Schema.is(ClaudeUsageSdkError);

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function isoFromString(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = DateTime.make(value);
  if (Option.isNone(parsed) || DateTime.toEpochMillis(parsed.value) <= 0) return undefined;
  return DateTime.formatIso(parsed.value);
}

function isoFromEpochSeconds(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  const parsed = DateTime.make(value * 1_000);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function scopeSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "_");
}

function isTruthyEnvFlag(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function isThirdPartyClaudeEnvironment(
  environment: Readonly<Record<string, unknown>>,
): boolean {
  return THIRD_PARTY_ENV_KEYS.some((key) => isTruthyEnvFlag(environment[key]));
}

function unavailableUsage(input: {
  readonly checkedAt: string;
  readonly reason: "unsupported" | "unauthenticated" | "rateLimited" | "probeFailed";
  readonly message: string;
}): ServerProviderSubscriptionUsage {
  return {
    checkedAt: input.checkedAt,
    source: "manual",
    windows: [],
    externalUrl: CLAUDE_USAGE_URL,
    unavailable: { reason: input.reason, message: input.message },
  };
}

function readExtraUsage(
  extraUsage: NonNullable<SDKControlGetUsageResponse["rate_limits"]>["extra_usage"],
): ServerProviderSubscriptionUsageExtra | undefined {
  if (!extraUsage || extraUsage.is_enabled !== true) return undefined;
  const used = extraUsage.used_credits;
  const limit = extraUsage.monthly_limit;
  const computed =
    typeof used === "number" &&
    typeof limit === "number" &&
    Number.isFinite(used) &&
    Number.isFinite(limit) &&
    used >= 0 &&
    limit > 0
      ? clampPercent((used / limit) * 100)
      : typeof extraUsage.utilization === "number" &&
          Number.isFinite(extraUsage.utilization) &&
          extraUsage.utilization >= 0
        ? clampPercent(extraUsage.utilization)
        : undefined;
  const currency = extraUsage.currency?.trim();
  const detail =
    typeof used === "number" &&
    typeof limit === "number" &&
    Number.isFinite(used) &&
    Number.isFinite(limit)
      ? currency
        ? `${used} / ${limit} ${currency}`
        : `${used} / ${limit}`
      : limit === 0
        ? "Monthly spend limit is 0"
        : undefined;
  return {
    label: "Extra usage",
    ...(detail ? { detail } : {}),
    ...(computed !== undefined ? { usedPercent: computed } : {}),
  };
}

interface ModelScopedEntry {
  readonly display_name: string;
  readonly utilization?: number | null;
  readonly resets_at?: string | null;
}

function readModelScopedWindows(
  rateLimits: object,
): ReadonlyArray<ServerProviderSubscriptionUsageWindow> {
  const raw = (rateLimits as { readonly model_scoped?: unknown }).model_scoped;
  if (!Array.isArray(raw)) return [];
  const windows: ServerProviderSubscriptionUsageWindow[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const candidate = entry as ModelScopedEntry;
    if (typeof candidate.display_name !== "string" || !candidate.display_name.trim()) continue;
    if (typeof candidate.utilization !== "number" || !Number.isFinite(candidate.utilization)) {
      continue;
    }
    const resetsAt = isoFromString(candidate.resets_at);
    windows.push({
      id: `seven_day_${scopeSlug(candidate.display_name)}`,
      kind: "weekly",
      label: `Weekly · ${candidate.display_name.trim()}`,
      windowDurationMins: WEEK_MINS,
      usedPercent: clampPercent(candidate.utilization),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  return windows;
}

/**
 * Converts `get_usage` response fields into normalized subscription usage.
 * Note: `get_usage` percentages are already 0-100 and `resets_at` is ISO 8601.
 */
export function claudeUsageResponseToSubscriptionUsage(input: {
  readonly response: Pick<
    SDKControlGetUsageResponse,
    "subscription_type" | "rate_limits_available" | "rate_limits"
  >;
  readonly fallbackPlan?: string;
  readonly checkedAt: string;
}): ServerProviderSubscriptionUsage {
  const { response, fallbackPlan, checkedAt } = input;
  const plan = response.subscription_type?.trim() || fallbackPlan?.trim() || undefined;
  if (!response.rate_limits_available || response.rate_limits === null) {
    return {
      ...unavailableUsage({
        checkedAt,
        reason: response.rate_limits_available ? "probeFailed" : "unsupported",
        message: response.rate_limits_available
          ? "Claude did not return plan rate-limit windows."
          : "Plan rate limits are not available for this Claude account.",
      }),
      ...(plan ? { plan } : {}),
    };
  }

  const windows: ServerProviderSubscriptionUsageWindow[] = [];
  for (const key of Object.keys(KNOWN_WINDOWS) as Array<keyof typeof KNOWN_WINDOWS>) {
    const entry = response.rate_limits[key];
    if (!entry || typeof entry.utilization !== "number" || !Number.isFinite(entry.utilization)) {
      continue;
    }
    const resetsAt = isoFromString(entry.resets_at);
    windows.push({
      id: key,
      ...KNOWN_WINDOWS[key],
      usedPercent: clampPercent(entry.utilization),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  windows.push(...readModelScopedWindows(response.rate_limits));
  const extra = readExtraUsage(response.rate_limits.extra_usage);

  return {
    checkedAt,
    source: "manual",
    ...(plan ? { plan } : {}),
    windows,
    ...(extra ? { extra } : {}),
    externalUrl: CLAUDE_USAGE_URL,
  };
}

const PASSIVE_WINDOW_TYPES = new Set<string>([
  "five_hour",
  "seven_day",
  "seven_day_opus",
  "seven_day_sonnet",
]);

function mapRateLimitStatus(
  status: SDKRateLimitInfo["status"],
): ServerProviderSubscriptionUsageWindow["status"] {
  if (status === "rejected") return "critical";
  if (status === "allowed_warning") return "warning";
  return "normal";
}

/**
 * Converts passive `rate_limit_event` frames emitted during active sessions.
 * Note: `rate_limit_event` reports `utilization` as 0-1 and `resetsAt` in epoch seconds.
 */
export function claudeRateLimitEventToSubscriptionUsage(
  info: SDKRateLimitInfo,
  checkedAt: string,
): ServerProviderSubscriptionUsage | undefined {
  const limitType = info.rateLimitType;
  if (!limitType || !PASSIVE_WINDOW_TYPES.has(limitType)) return undefined;
  if (typeof info.utilization !== "number" || !Number.isFinite(info.utilization)) return undefined;
  const meta = KNOWN_WINDOWS[limitType as keyof typeof KNOWN_WINDOWS];
  if (!meta) return undefined;
  const resetsAt = isoFromEpochSeconds(info.resetsAt);
  return {
    checkedAt,
    source: "session",
    windows: [
      {
        id: limitType,
        ...meta,
        usedPercent: clampPercent(info.utilization * 100),
        ...(resetsAt ? { resetsAt } : {}),
        status: mapRateLimitStatus(info.status),
      },
    ],
    externalUrl: CLAUDE_USAGE_URL,
  };
}

export function classifyClaudeAccountEligibility(
  account:
    | {
        readonly subscriptionType?: string;
        readonly tokenSource?: string;
        readonly apiKeySource?: string;
        readonly apiProvider?: string;
      }
    | undefined,
  checkedAt: string,
): ServerProviderSubscriptionUsage | undefined {
  if (!account) return undefined;
  if (account.apiProvider !== undefined && account.apiProvider !== "firstParty") {
    return unavailableUsage({
      checkedAt,
      reason: "unsupported",
      message: "Subscription limits only apply to first-party Claude accounts.",
    });
  }
  const hasKey = Boolean(account.apiKeySource) && account.apiKeySource !== "none";
  if (hasKey && !account.subscriptionType) {
    return unavailableUsage({
      checkedAt,
      reason: "unsupported",
      message: "Subscription limits do not apply to Claude API key authentication.",
    });
  }
  if (account.tokenSource === "none" && !hasKey && !account.subscriptionType) {
    return unavailableUsage({
      checkedAt,
      reason: "unauthenticated",
      message: "Sign in to Claude Code (`claude auth login`) before checking usage.",
    });
  }
  return undefined;
}

function classifyClaudeUsageError(
  error: ClaudeUsageSdkError | Cause.TimeoutError | unknown,
  checkedAt: string,
): ServerProviderSubscriptionUsage {
  if (Cause.isTimeoutError(error)) {
    return unavailableUsage({
      checkedAt,
      reason: "probeFailed",
      message: "Claude CLI timed out while reading subscription usage.",
    });
  }
  const causeText = isClaudeUsageSdkError(error)
    ? error.cause instanceof Error
      ? error.cause.message
      : String(error.cause)
    : error instanceof Error
      ? error.message
      : String(error);
  if (/429|rate[_ ]?limit|too many requests/i.test(causeText)) {
    return unavailableUsage({
      checkedAt,
      reason: "rateLimited",
      message: "Claude usage check was rate-limited. Wait before checking again.",
    });
  }
  if (/unsupported|unknown control|not supported/i.test(causeText)) {
    return unavailableUsage({
      checkedAt,
      reason: "unsupported",
      message: "Installed Claude CLI version does not support non-interactive usage queries.",
    });
  }
  return unavailableUsage({
    checkedAt,
    reason: "probeFailed",
    message: "Could not read Claude subscription usage. Check Claude status or open claude.ai.",
  });
}

type ClaudeUsageQueryHandle = {
  readonly initializationResult: () => Promise<{ readonly account?: unknown }>;
  readonly usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (opts?: {
    readonly skipBehaviors?: boolean;
  }) => Promise<SDKControlGetUsageResponse>;
};

const runClaudeUsageSession = (input: {
  readonly claudeSettings: ClaudeSettings;
  readonly claudeEnvironment: NodeJS.ProcessEnv;
  readonly cwd: string | undefined;
  readonly checkedAt: string;
}) => {
  const abort = new AbortController();
  const abortQuery = Effect.sync(() => {
    if (!abort.signal.aborted) abort.abort();
  });
  return Effect.gen(function* () {
    const executablePath = yield* resolveClaudeSdkExecutablePath(
      input.claudeSettings.binaryPath,
      input.claudeEnvironment,
    ).pipe(Effect.mapError((cause) => new ClaudeUsageSdkError({ operation: "initialize", cause })));
    const managedMcpConfig = yield* hasClaudeManagedMcpConfig();
    const platform = yield* HostProcess.Platform;
    const spawnVia =
      platform === "win32"
        ? "launcher-thread"
        : platform === "linux"
          ? LaunchedChild.makeLaunch(yield* ChildProcessSpawner.ChildProcessSpawner)
          : undefined;

    const session = yield* Effect.tryPromise({
      try: async () => {
        const q = claudeQuery({
          // oxlint-disable-next-line require-yield -- never yields, so no prompt reaches the API
          prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
            await waitForAbortSignal(abort.signal);
          })(),
          options: buildClaudeCapabilitiesProbeQueryOptions({
            executablePath,
            abortController: abort,
            environment: input.claudeEnvironment,
            cwd: input.cwd,
            managedMcpConfig,
            spawnVia,
          }),
        }) as ClaudeUsageQueryHandle;
        const init = await q.initializationResult();
        return { q, init };
      },
      catch: (cause) => new ClaudeUsageSdkError({ operation: "initialize", cause }),
    }).pipe(Effect.timeout(INITIALIZE_TIMEOUT_MS));

    const account = session.init.account as
      | {
          readonly subscriptionType?: string;
          readonly tokenSource?: string;
          readonly apiKeySource?: string;
          readonly apiProvider?: string;
        }
      | undefined;
    const eligibilityFailure = classifyClaudeAccountEligibility(account, input.checkedAt);
    if (eligibilityFailure) return eligibilityFailure;

    const getUsage = session.q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof getUsage !== "function") {
      return unavailableUsage({
        checkedAt: input.checkedAt,
        reason: "unsupported",
        message: "Installed Claude Agent SDK does not expose non-interactive usage queries.",
      });
    }

    const response = yield* Effect.tryPromise({
      try: () => getUsage.call(session.q, { skipBehaviors: true }),
      catch: (cause) => new ClaudeUsageSdkError({ operation: "get_usage", cause }),
    }).pipe(Effect.timeout(GET_USAGE_TIMEOUT_MS));

    return claudeUsageResponseToSubscriptionUsage({
      response,
      ...(account?.subscriptionType ? { fallbackPlan: account.subscriptionType } : {}),
      checkedAt: input.checkedAt,
    });
  }).pipe(Effect.withSpan("claudeUsage.runSession"), Effect.ensuring(abortQuery));
};

/**
 * Runs an explicit, user-triggered subscription usage query through the official Claude Agent SDK
 * control channel (`get_usage` with `skipBehaviors: true`) using a never-yielding prompt so no
 * model inference request is ever sent.
 */
export const queryClaudeSubscriptionUsage = Effect.fn("queryClaudeSubscriptionUsage")(
  function* (input: {
    readonly claudeSettings: ClaudeSettings;
    readonly environment?: NodeJS.ProcessEnv;
    readonly cwd?: string;
  }): Effect.fn.Return<
    ServerProviderSubscriptionUsage,
    never,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  > {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const { claudeSettings, environment, cwd } = input;
    if (!claudeSettings.enabled) {
      return unavailableUsage({
        checkedAt,
        reason: "unsupported",
        message: "Claude is disabled in AgentVela settings.",
      });
    }

    const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
    const settingsEnv = yield* readClaudeSettingsEnv(claudeSettings, cwd, claudeEnvironment);
    const effectiveEnv = { ...claudeEnvironment, ...settingsEnv };
    if (
      customClaudeApiEndpointHost(effectiveEnv.ANTHROPIC_BASE_URL) !== undefined ||
      isThirdPartyClaudeEnvironment(effectiveEnv)
    ) {
      return unavailableUsage({
        checkedAt,
        reason: "unsupported",
        message: "Subscription limits only apply to official first-party Claude endpoints.",
      });
    }

    const result = yield* runClaudeUsageSession({
      claudeSettings,
      claudeEnvironment,
      cwd,
      checkedAt,
    }).pipe(Effect.result);

    return Result.isSuccess(result)
      ? result.success
      : classifyClaudeUsageError(result.failure, checkedAt);
  },
);
