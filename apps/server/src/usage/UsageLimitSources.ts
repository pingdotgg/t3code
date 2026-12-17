import {
  DEFAULT_BROWSER_PROFILE_ID,
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  HttpQuotaResponse,
  UsageLimitSourceError,
  type HttpQuotaAccount,
  type UsageLimitSourceConsumeResetCreditInput,
  type ProviderConsumeResetCreditResult,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerSettings,
  UsageLimitSourceConfig,
  settingsSecretLiteral,
  type UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
  type ZenCookieAutoSyncSettings,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import {
  httpQuotaAccountProviderInstanceIds,
  hubRoutes,
  readHttpQuotaAccountBinding,
} from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import { MeituanOidcService } from "../meituan/MeituanOidcService.ts";
import { BrowserCookieReader } from "../preview/BrowserCookieReader.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { resolveSettingsSecrets } from "../secrets/settingsSecretValue.ts";
import * as Settings from "../serverSettings.ts";
import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import { makeCliproxyApi } from "./cliproxyApi.ts";
import { readMeituanOidcAccounts } from "./meituanOidcUsage.ts";

import { usageLimitLoginProfile, usageLimitLoginUrls } from "./usageLimitLoginTargets.ts";

const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_OPENAI_COSTS_PAGES = 100;
const OPENAI_COSTS_DAY_MS = 24 * 60 * 60 * 1000;
// Recent UTC days stay in the rolling window because OpenAI can still settle late costs there.
const OPENAI_COSTS_ROLLING_WINDOW_MS = 2 * OPENAI_COSTS_DAY_MS;
const MAX_OPENAI_COSTS_CACHE_ENTRIES = 64;
const USAGE_BROWSER_COOKIES_HEADER = "X-Usage-Browser-Cookies";

/**
 * A source that keeps failing (an offline endpoint, say) is polled less and less in the background
 * so it does not flood logs every interval. A manual refresh, a settings edit or a recovered read
 * ignores the backoff and clears it.
 */
const FAILURE_BACKOFF_INITIAL_MS = 5 * 60_000;
const FAILURE_BACKOFF_MAX_MS = 60 * 60_000;

const failureBackoffMs = (consecutiveFailures: number): number => {
  const exponent = Math.min(Math.max(consecutiveFailures - 1, 0), 10);
  return Math.min(FAILURE_BACKOFF_MAX_MS, FAILURE_BACKOFF_INITIAL_MS * 2 ** exponent);
};

const readBoundedText = Effect.fn("UsageLimitSources.readBoundedText")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  let bytes = 0;
  return yield* response.stream.pipe(
    Stream.mapEffect((chunk) => {
      bytes += chunk.byteLength;
      return bytes > MAX_RESPONSE_BYTES
        ? Effect.fail(
            new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "HTTP quota response exceeds 1 MiB.",
            }),
          )
        : Effect.succeed(chunk);
    }),
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
  );
});

const decodeHttpQuotaJson = Schema.decodeUnknownEffect(Schema.fromJsonString(HttpQuotaResponse));
const decodeHttpQuotaResponse = Effect.fn("UsageLimitSources.decodeHttpQuotaResponse")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const text = yield* readBoundedText(response);
  return yield* decodeHttpQuotaJson(text);
});

const OpenAiCostsAmount = Schema.Struct({
  value: Schema.Union([Schema.Finite, Schema.String]),
  currency: Schema.String,
});
const OpenAiCostsBucket = Schema.Struct({
  start_time: Schema.optional(Schema.Union([Schema.Finite, Schema.String])),
  end_time: Schema.optional(Schema.Union([Schema.Finite, Schema.String])),
  results: Schema.Array(Schema.Struct({ amount: OpenAiCostsAmount })),
});
const OpenAiCostsPage = Schema.Struct({
  data: Schema.Array(OpenAiCostsBucket),
  has_more: Schema.optional(Schema.Boolean),
  next_page: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeOpenAiCostsJson = Schema.decodeUnknownEffect(Schema.fromJsonString(OpenAiCostsPage));
const BrowserCookiesJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const encodeBrowserCookies = Schema.encodeSync(BrowserCookiesJson);

const NANO_SCALE = 1_000_000_000n;

function parseDecimalToNano(raw: string | number): bigint | null {
  const text = typeof raw === "number" ? (Number.isFinite(raw) ? raw.toString() : "") : raw.trim();
  if (text.length === 0) return null;
  // Handle optional scientific notation from JSON numbers by converting cleanly.
  const normalized = /[eE]/.test(text)
    ? Number.isFinite(Number(text))
      ? Number(text).toFixed(9)
      : ""
    : text;
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(normalized);
  if (!match) return null;
  const sign = match[1] === "-" ? -1n : 1n;
  const whole = BigInt(match[2]!);
  const fracRaw = match[3] ?? "";
  const frac = BigInt(fracRaw.slice(0, 9).padEnd(9, "0"));
  return sign * (whole * NANO_SCALE + frac);
}

function computeUsedPercent(usedNano: bigint, budgetNano: bigint): number {
  if (budgetNano <= 0n || usedNano <= 0n) return 0;
  // Percentage scaled by 100 (two decimal places), rounded half-up.
  const scaledHundredths = (usedNano * 10_000n + budgetNano / 2n) / budgetNano;
  const clamped = scaledHundredths > 10_000n ? 10_000n : scaledHundredths;
  return Number(clamped) / 100;
}

function normalizeCookieDomain(
  raw: string,
): { readonly host: string; readonly url: string } | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const parsed = trimmed.includes("://") ? URL.parse(trimmed) : URL.parse(`https://${trimmed}`);
  if (
    !parsed ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !parsed.hostname
  ) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  return { host, url: `${parsed.protocol}//${parsed.host}/` };
}

function resolveOpenAiCostsEndpoint(url: URL): string {
  const path =
    url.pathname === "" || url.pathname === "/" ? "/v1/organization/costs" : url.pathname;
  return `${url.origin}${path.replace(/\/+$/, "")}`;
}

interface OpenAiCostsCacheEntry {
  readonly sourceId: string;
  readonly config: UsageLimitSourceConfig;
  readonly sourceKey: string;
  readonly monthKey: string;
  readonly frozenThroughMs: number;
  readonly frozenTotalNano: bigint;
}

type OpenAiCostsCache = Map<string, OpenAiCostsCacheEntry>;

function parseOpenAiBucketTimeMs(raw: string | number | undefined): number | null {
  if (raw === undefined) return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw >= 1_000_000_000_000 ? raw : raw * 1000;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return parsed >= 1_000_000_000_000 ? parsed : parsed * 1000;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

type OpenAiCostsPageOutcome =
  | {
      readonly _tag: "ok";
      readonly hasMore: boolean;
      readonly nextPage: string | null;
      readonly deltaNano: bigint;
      readonly frozenDeltaNano: bigint;
      readonly classifiedAll: boolean;
    }
  | { readonly _tag: "error"; readonly message: string };

const fetchOpenAiCostsPage = Effect.fn("UsageLimitSources.fetchOpenAiCostsPage")(function* (input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly endpoint: string;
  readonly managementKey: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly nextPage: string | null;
  readonly fetchStartMs: number;
  readonly frozenBoundaryMs: number;
}) {
  const pageUrl = new URL(input.endpoint);
  pageUrl.searchParams.set("start_time", String(input.startSec));
  pageUrl.searchParams.set("end_time", String(input.endSec));
  pageUrl.searchParams.set("bucket_width", "1d");
  pageUrl.searchParams.set("limit", "31");
  if (input.nextPage) pageUrl.searchParams.set("page", input.nextPage);

  const pageResult = yield* input.httpClient
    .execute(
      HttpClientRequest.get(pageUrl).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
        HttpClientRequest.setHeader("Authorization", `Bearer ${input.managementKey}`),
      ),
    )
    .pipe(
      Effect.flatMap((response) =>
        Effect.gen(function* () {
          if (response.status === 401 || response.status === 403) {
            return { _tag: "authError" as const };
          }
          const ok = yield* HttpClientResponse.filterStatusOk(response);
          const text = yield* readBoundedText(ok);
          const decoded = yield* decodeOpenAiCostsJson(text);
          let deltaNano = 0n;
          let frozenDeltaNano = 0n;
          let classifiedAll = true;
          const needsFrozenClassification = input.frozenBoundaryMs > input.fetchStartMs;
          for (const bucket of decoded.data) {
            let bucketNano = 0n;
            for (const entry of bucket.results) {
              if (entry.amount.currency.trim().toLowerCase() !== "usd") {
                return { _tag: "invalid" as const };
              }
              const parsed = parseDecimalToNano(entry.amount.value);
              if (parsed === null) {
                return { _tag: "invalid" as const };
              }
              bucketNano += parsed;
            }
            deltaNano += bucketNano;
            if (needsFrozenClassification) {
              const startMs = parseOpenAiBucketTimeMs(bucket.start_time);
              const endMs = parseOpenAiBucketTimeMs(bucket.end_time);
              let frozen: boolean | null = null;
              if (startMs !== null && endMs !== null) {
                // Reject buckets straddling frozenBoundaryMs so they are never double-counted on incremental polls.
                if (endMs <= input.frozenBoundaryMs) frozen = true;
                else if (startMs >= input.frozenBoundaryMs) frozen = false;
                else frozen = null;
              } else if (startMs !== null) {
                frozen = startMs < input.frozenBoundaryMs;
              } else if (endMs !== null) {
                frozen = endMs <= input.frozenBoundaryMs;
              }
              if (frozen === null) {
                classifiedAll = false;
              } else if (frozen) {
                frozenDeltaNano += bucketNano;
              }
            }
          }
          // Only the small aggregate escapes this helper, so the decoded page can be collected
          // before the next page is requested instead of lingering for the whole pagination walk.
          return {
            _tag: "ok" as const,
            hasMore: decoded.has_more === true,
            nextPage: decoded.next_page ?? null,
            deltaNano,
            frozenDeltaNano,
            classifiedAll,
          };
        }),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeout("10 seconds"),
      Effect.result,
    );

  if (pageResult._tag === "Failure") {
    return {
      _tag: "error" as const,
      message: "Could not read OpenAI organization costs.",
    };
  }
  if (pageResult.success._tag === "authError") {
    return {
      _tag: "error" as const,
      message:
        "OpenAI billing requires an organization Admin API key with Usage/Costs read access.",
    };
  }
  if (pageResult.success._tag === "invalid") {
    return {
      _tag: "error" as const,
      message: "OpenAI costs API returned unreadable amount data.",
    };
  }
  return pageResult.success;
});

const readOpenAiCosts = Effect.fn("UsageLimitSources.readOpenAiCosts")(function* (input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly url: URL;
  readonly managementKey: string;
  readonly sourceId: string;
  readonly config: UsageLimitSourceConfig;
  readonly cache: OpenAiCostsCache;
  readonly digest: Digest.Digest["Service"];
  readonly forceRefresh: boolean;
}) {
  const now = yield* DateTime.now;
  const nowMs = DateTime.toEpochMillis(now);
  const nowIso = DateTime.formatIso(now);
  const year = Number(nowIso.slice(0, 4));
  const monthIndex = Number(nowIso.slice(5, 7)) - 1;
  const monthKey = nowIso.slice(0, 7);
  const monthStartMs = Date.UTC(year, monthIndex, 1);
  const nextMonthStartIso = DateTime.formatIso(
    DateTime.makeUnsafe(Date.UTC(year, monthIndex + 1, 1)),
  );
  const endpoint = resolveOpenAiCostsEndpoint(input.url);
  const keyHash = yield* input.digest.digestHex(
    Digest.sha256,
    new TextEncoder().encode(input.managementKey),
  );
  const sourceKey = `${endpoint}#${keyHash.slice(0, 32)}`;
  const cacheKey = `${sourceKey}|${monthKey}`;

  // UTC days older than the rolling window are settled; keep only their total in memory and
  // re-fetch just the recent window on every refresh.
  const currentUtcDayStartMs = Math.floor(nowMs / OPENAI_COSTS_DAY_MS) * OPENAI_COSTS_DAY_MS;
  const frozenBoundaryMs = Math.max(
    monthStartMs,
    currentUtcDayStartMs - OPENAI_COSTS_ROLLING_WINDOW_MS,
  );

  if (input.forceRefresh) {
    input.cache.delete(cacheKey);
  }
  const previous = input.cache.get(cacheKey);
  const reusablePrevious =
    previous !== undefined &&
    previous.sourceKey === sourceKey &&
    previous.monthKey === monthKey &&
    previous.frozenThroughMs <= frozenBoundaryMs
      ? previous
      : undefined;
  const baseFrozenThroughMs = reusablePrevious?.frozenThroughMs ?? monthStartMs;
  const baseFrozenNano = reusablePrevious?.frozenTotalNano ?? 0n;

  const startSec = Math.floor(baseFrozenThroughMs / 1000);
  // OpenAI rejects equal bounds when the first poll lands exactly at the UTC month start.
  const endSec = Math.max(startSec + 1, Math.floor(nowMs / 1000));

  let totalNano = baseFrozenNano;
  let frozenDeltaNano = 0n;
  let classifiedAll = true;
  let nextPage: string | null = null;
  const evictOnError = () => input.cache.delete(cacheKey);

  for (let pageIndex = 0; pageIndex < MAX_OPENAI_COSTS_PAGES; pageIndex += 1) {
    const outcome: OpenAiCostsPageOutcome = yield* fetchOpenAiCostsPage({
      httpClient: input.httpClient,
      endpoint,
      managementKey: input.managementKey,
      startSec,
      endSec,
      nextPage,
      fetchStartMs: baseFrozenThroughMs,
      frozenBoundaryMs,
    });
    if (outcome._tag !== "ok") {
      evictOnError();
      return outcome;
    }
    totalNano += outcome.deltaNano;
    frozenDeltaNano += outcome.frozenDeltaNano;
    classifiedAll &&= outcome.classifiedAll;
    if (!outcome.hasMore) {
      const canAdvance = frozenBoundaryMs > baseFrozenThroughMs && classifiedAll;
      const nextFrozenThroughMs = canAdvance ? frozenBoundaryMs : baseFrozenThroughMs;
      const nextFrozenTotalNano = canAdvance ? baseFrozenNano + frozenDeltaNano : baseFrozenNano;
      for (const [key, entry] of input.cache) {
        if (key !== cacheKey && entry.sourceKey === sourceKey && entry.monthKey !== monthKey) {
          input.cache.delete(key);
        }
      }
      if (!input.cache.has(cacheKey) && input.cache.size >= MAX_OPENAI_COSTS_CACHE_ENTRIES) {
        const oldest = input.cache.entries().next().value;
        if (oldest !== undefined) input.cache.delete(oldest[0]);
      }
      input.cache.set(cacheKey, {
        sourceId: input.sourceId,
        config: input.config,
        sourceKey,
        monthKey,
        frozenThroughMs: nextFrozenThroughMs,
        frozenTotalNano: nextFrozenTotalNano,
      });
      return { _tag: "ok" as const, usedNano: totalNano, resetsAt: nextMonthStartIso };
    }
    if (!outcome.nextPage) {
      evictOnError();
      return {
        _tag: "error" as const,
        message: "OpenAI costs API returned an incomplete page cursor.",
      };
    }
    nextPage = outcome.nextPage;
  }
  evictOnError();
  return {
    _tag: "error" as const,
    message: "Could not read OpenAI organization costs.",
  };
});

export class UsageLimitSources extends Context.Service<
  UsageLimitSources,
  {
    readonly current: Effect.Effect<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly streamChanges: Stream.Stream<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly refresh: Effect.Effect<void>;
    readonly refreshSource: (id: UsageLimitSourceId) => Effect.Effect<void>;
    readonly consumeResetCredit: (
      input: UsageLimitSourceConsumeResetCreditInput,
    ) => Effect.Effect<ProviderConsumeResetCreditResult, UsageLimitSourceError>;
  }
>()("t3/usage/UsageLimitSources") {}

function sourceLabel(id: string, config: UsageLimitSourceConfig): string {
  if (config.label) return config.label;
  const fallback = id.trim() || "Usage limit source";
  try {
    return new URL(config.url).host || fallback;
  } catch {
    return fallback;
  }
}

/**
 * A refused read of one account keeps its last good reading, as provider probes keep their bars
 * (see ServerProviderUsageLimits); a reading with none to keep stays listed as unreadable.
 */
function keepLastGoodReadings(
  previous: ReadonlyArray<UsageLimitSourceSnapshot>,
  next: ReadonlyArray<UsageLimitSourceSnapshot>,
): ReadonlyArray<UsageLimitSourceSnapshot> {
  return next.map((source) => {
    // Auth file names can be reused, so only the same hub and login may lend a reading.
    const before = previous.find(
      (candidate) => candidate.id === source.id && candidate.endpoint === source.endpoint,
    );
    if (!before) return source;
    return {
      ...source,
      accounts: source.accounts.map((account) => {
        if (account.usageLimits.unavailable?.reason !== "probeFailed") return account;
        // Without a listed login, a reused auth file name cannot be told apart from the old one.
        if (account.email === undefined && account.workspaceId === undefined) return account;
        const last = before.accounts.find(
          (candidate) =>
            candidate.id === account.id &&
            candidate.driver === account.driver &&
            // Fingerprinted Antigravity readings omit the listed identity, so they are never lent.
            candidate.usageLimits.credentialFingerprint === undefined &&
            candidate.email === account.email &&
            candidate.workspaceId === account.workspaceId,
        );
        if (!last || last.usageLimits.unavailable) return account;
        // Only the reading is lent; an unread model list stays unknown.
        return { ...last, models: account.models };
      }),
    };
  });
}

/** The provider instance an unbound quota account belongs to: the one named exactly like it. */
function providerNamedAs(
  label: string,
  instances: ServerSettings["providerInstances"] | undefined,
): ProviderInstanceId | undefined {
  const wanted = usageAccountName(label);
  if (wanted === "" || !instances) return undefined;
  const matches = Object.entries(instances).filter(
    ([, instance]) => usageAccountName(instance.displayName) === wanted,
  );
  return matches.length === 1 ? (matches[0]![0] as ProviderInstanceId) : undefined;
}

function usageAccountName(value: string | undefined): string {
  return value?.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase() ?? "";
}

const MEITUAN_LEGACY_ACCOUNT_NAMES: Readonly<Record<string, string>> = {
  "catpaw-personal": "Claude · Catpaw",
  "friday-personal": "Claude · API",
};

function applyHttpQuotaAccountBindings(
  account: HttpQuotaAccount,
  config: UsageLimitSourceConfig,
  providerInstances: ServerSettings["providerInstances"] | undefined,
): HttpQuotaAccount {
  const withBoundProviders = (ids: readonly ProviderInstanceId[]): HttpQuotaAccount => {
    const unique = [...new Set(ids)];
    const { providerInstanceId: _providerInstanceId, providerInstanceIds: _ids, ...rest } = account;
    if (unique.length === 0) return rest;
    if (unique.length === 1) return { ...rest, providerInstanceId: unique[0]! };
    return { ...rest, providerInstanceId: unique[0]!, providerInstanceIds: unique };
  };
  const override = readHttpQuotaAccountBinding(config, account.id);
  if (override !== undefined) return withBoundProviders(override);
  const sourceIds = httpQuotaAccountProviderInstanceIds(account);
  if (sourceIds.length > 0) return withBoundProviders(sourceIds);
  let matched = providerNamedAs(account.label, providerInstances);
  if (matched === undefined && config.format === "meituanOidc") {
    const legacyLabel = Object.hasOwn(MEITUAN_LEGACY_ACCOUNT_NAMES, account.id)
      ? MEITUAN_LEGACY_ACCOUNT_NAMES[account.id]
      : undefined;
    if (legacyLabel !== undefined) matched = providerNamedAs(legacyLabel, providerInstances);
  }
  return matched === undefined ? account : withBoundProviders([matched]);
}

function samePlainValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index += 1) {
      if (!samePlainValue(left[index], right[index])) return false;
    }
    return true;
  }
  const before = left as Record<string, unknown>;
  const after = right as Record<string, unknown>;
  for (const key of Object.keys(before)) {
    if (!samePlainValue(before[key], Object.hasOwn(after, key) ? after[key] : undefined)) {
      return false;
    }
  }
  for (const key of Object.keys(after)) {
    if (!Object.hasOwn(before, key) && after[key] !== undefined) {
      return false;
    }
  }
  return true;
}

function watchedUsageLimitSettings(
  settings: Pick<ServerSettings, "usageLimitSources" | "secretProviders" | "zenCookieAutoSync">,
) {
  const hasEnabledSecretSource = Object.values(settings.usageLimitSources).some(
    (config) => config.enabled && typeof config.managementKey !== "string",
  );
  const hasEnabledCookieSource = Object.values(settings.usageLimitSources).some(
    (config) =>
      config.enabled &&
      config.kind === "http" &&
      config.format !== "openaiCosts" &&
      config.format !== "meituanOidc" &&
      (config.cookieDomains?.length ?? 0) > 0,
  );
  return {
    usageLimitSources: settings.usageLimitSources,
    ...(hasEnabledSecretSource ? { secretProviders: settings.secretProviders } : {}),
    ...(hasEnabledCookieSource ? { zenCookieAutoSync: settings.zenCookieAutoSync } : {}),
  };
}

function zenSyncedBrowserProfiles(
  settings: ZenCookieAutoSyncSettings | undefined,
): ReadonlyArray<string | undefined> {
  if (!settings?.enabled || settings.mappings.length === 0) return [];
  const profiles: Array<string | undefined> = [];
  for (const mapping of settings.mappings) {
    const profileId =
      mapping.targetProfileId === DEFAULT_BROWSER_PROFILE_ID ? undefined : mapping.targetProfileId;
    if (!profiles.includes(profileId)) profiles.push(profileId);
  }
  return profiles;
}

function httpQuotaAccountNeedsAuth(account: HttpQuotaAccount): boolean {
  return account.status === "needs_auth" || account.error?.code === "auth_required";
}

function isHealthyHttpQuotaAccount(account: HttpQuotaAccount): boolean {
  return (
    !account.error &&
    (account.status === undefined || account.status === "ok") &&
    account.windows.length > 0
  );
}

function encodeTargetCookies(
  targets: ReadonlyMap<string, string>,
  byUrl: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const byHost: Record<string, string> = {};
  for (const [host, targetUrl] of targets) {
    const cookie = byUrl[targetUrl]?.trim();
    if (cookie && !/[\r\n]/.test(cookie)) {
      byHost[host] = cookie;
    }
  }
  return byHost;
}

function missingManagementKey(config: UsageLimitSourceConfig): string {
  return typeof config.managementKey === "string"
    ? "No management key configured."
    : "Could not read the management key from its secret provider.";
}

interface ReadSourceOptions {
  readonly keepLastQuotaAccounts?: boolean;
  readonly providerInstances?: ServerSettings["providerInstances"];
  readonly zenCookieAutoSync?: ZenCookieAutoSyncSettings;
  readonly forceRefreshOpenAiCosts?: boolean;
}

/** @public */
export const make = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const http = yield* HttpClient.HttpClient;
  const settingsService = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const digest = yield* Digest.Digest;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const cookieReader = yield* BrowserCookieReader;
  const meituanOidc = yield* MeituanOidcService;
  const readManagementKey = Effect.fn("UsageLimitSources.readManagementKey")(function* (
    config: UsageLimitSourceConfig,
  ) {
    const resolved = yield* resolveSettingsSecrets(secrets, UsageLimitSourceConfig, config);
    return settingsSecretLiteral(resolved.managementKey);
  });
  const stateRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([]);
  // A transient read failure keeps the accounts a client is signing in through, but only for the
  // exact config that last read them successfully; a changed or removed config must not revive them.
  const lastHttpQuotaReadings = yield* Ref.make<
    ReadonlyMap<
      string,
      {
        readonly config: UsageLimitSourceConfig;
        readonly quotaAccounts: ReadonlyArray<HttpQuotaAccount>;
      }
    >
  >(new Map());
  const openAiCostsCache: OpenAiCostsCache = new Map();
  const evictOpenAiCostsCacheForSource = (sourceId: string) => {
    for (const [key, entry] of openAiCostsCache) {
      if (entry.sourceId === sourceId) openAiCostsCache.delete(key);
    }
  };
  const failureBackoffs = yield* Ref.make<
    ReadonlyMap<
      string,
      {
        readonly config: UsageLimitSourceConfig;
        readonly consecutiveFailures: number;
        readonly nextRetryAtMs: number;
      }
    >
  >(new Map());
  const pruneLastHttpQuotaReadings = Effect.fn("UsageLimitSources.pruneLastHttpQuotaReadings")(
    function* (configs: Readonly<Record<string, UsageLimitSourceConfig | undefined>>) {
      const keep = (id: string, entryConfig: UsageLimitSourceConfig) => {
        const config = configs[id];
        return config?.enabled === true && Equal.equals(config, entryConfig);
      };
      yield* Ref.update(lastHttpQuotaReadings, (current) => {
        const next = new Map([...current].filter(([id, reading]) => keep(id, reading.config)));
        return next.size === current.size ? current : next;
      });
      // A removed, disabled or reconfigured source starts over with no backoff.
      yield* Ref.update(failureBackoffs, (current) => {
        const next = new Map([...current].filter(([id, entry]) => keep(id, entry.config)));
        return next.size === current.size ? current : next;
      });
      // Reconfigured or removed OpenAI cost sources must not reuse frozen history from old config.
      for (const [key, entry] of openAiCostsCache) {
        if (!keep(entry.sourceId, entry.config)) openAiCostsCache.delete(key);
      }
    },
  );
  const changes = yield* Effect.acquireRelease(
    PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>(),
    PubSub.shutdown,
  );

  // Every read funnels through here, so an early return cannot miss the backoff update.
  const recordFailureBackoff = Effect.fn("UsageLimitSources.recordFailureBackoff")(function* (
    id: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
    snapshot: UsageLimitSourceSnapshot,
  ) {
    if (snapshot.error === undefined) {
      // A good read clears the backoff at once, whatever triggered it.
      yield* Ref.update(failureBackoffs, (current) => {
        if (!current.has(id)) return current;
        const next = new Map(current);
        next.delete(id);
        return next;
      });
      return;
    }
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    yield* Ref.update(failureBackoffs, (current) => {
      const previous = current.get(id);
      const consecutiveFailures =
        previous !== undefined && Equal.equals(previous.config, config)
          ? previous.consecutiveFailures + 1
          : 1;
      return new Map(current).set(id, {
        config,
        consecutiveFailures,
        nextRetryAtMs: nowMs + failureBackoffMs(consecutiveFailures),
      });
    });
  });

  const readSource = Effect.fn("UsageLimitSources.readSource")(
    function* (
      id: UsageLimitSourceId,
      config: UsageLimitSourceConfig,
      options?: ReadSourceOptions,
    ) {
      const keepLastQuotaAccounts = options?.keepLastQuotaAccounts ?? false;
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const url = URL.parse(config.url);
      const base = {
        id,
        kind: config.kind,
        label: sourceLabel(id, config),
        ...(config.kind === "cliproxy" && url && /^https?:$/.test(url.protocol)
          ? {
              origin: url.origin,
              endpoint: `${url.origin}${url.pathname.replace(/(\/management\.html)?\/*$/i, "")}`,
            }
          : {}),
        // A token or query can scope the dataset, and neither may reach clients, so only an
        // anonymous bare URL names a source that environments share. Its path is kept as is.
        ...(config.kind === "http" &&
        url &&
        /^https?:$/.test(url.protocol) &&
        !url.search &&
        config.managementKey === ""
          ? { endpoint: `${url.origin}${url.pathname}` }
          : {}),
        checkedAt,
        ...(usageLimitLoginUrls(config).length > 0
          ? { loginUrls: usageLimitLoginUrls(config) }
          : {}),
      } as const;
      const httpFailure = Effect.fn("UsageLimitSources.httpFailure")(function* (message: string) {
        if (keepLastQuotaAccounts) {
          const last = (yield* Ref.get(lastHttpQuotaReadings)).get(id);
          if (last && Equal.equals(last.config, config)) {
            return { ...base, accounts: [], error: message, quotaAccounts: last.quotaAccounts };
          }
        }
        yield* Ref.update(lastHttpQuotaReadings, (current) => {
          if (!current.has(id)) return current;
          const next = new Map(current);
          next.delete(id);
          return next;
        });
        return { ...base, accounts: [], error: message };
      });
      const managementKey = yield* readManagementKey(config);
      if (config.kind === "http") {
        if (config.format === "meituanOidc") {
          const rawAccounts = yield* readMeituanOidcAccounts({ http, oidc: meituanOidc });
          const quotaAccounts = rawAccounts.map((account) =>
            applyHttpQuotaAccountBindings(account, config, options?.providerInstances),
          );
          yield* Ref.update(lastHttpQuotaReadings, (current) =>
            new Map(current).set(id, { config, quotaAccounts }),
          );
          return { ...base, accounts: [], quotaAccounts };
        }
        if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
          return yield* httpFailure("Invalid HTTP quota source URL.");
        }
        if (typeof config.managementKey !== "string" && !managementKey) {
          return yield* httpFailure("Could not resolve the quota source token.");
        }
        if (config.format === "openaiCosts") {
          if (!managementKey) {
            return yield* httpFailure("No OpenAI Admin API key configured.");
          }
          const budget = config.monthlyBudgetUsd;
          const budgetNano = budget !== undefined ? parseDecimalToNano(budget) : null;
          if (budgetNano === null || budgetNano <= 0n) {
            return yield* httpFailure("No valid monthly budget configured.");
          }
          const result = yield* readOpenAiCosts({
            httpClient: http,
            url,
            managementKey,
            sourceId: id,
            config,
            cache: openAiCostsCache,
            digest,
            forceRefresh: options?.forceRefreshOpenAiCosts ?? false,
          }).pipe(Effect.timeout("15 seconds"), Effect.result);
          if (result._tag === "Failure") {
            evictOpenAiCostsCacheForSource(id);
            return yield* httpFailure("Could not read OpenAI organization costs.");
          }
          if (result.success._tag === "error") {
            evictOpenAiCostsCacheForSource(id);
            return yield* httpFailure(result.success.message);
          }
          const quotaAccounts: ReadonlyArray<HttpQuotaAccount> = [
            {
              id: "codex-api",
              label: config.label?.trim() || "Codex API",
              ...(config.providerInstanceId
                ? { providerInstanceId: config.providerInstanceId }
                : {}),
              windows: [
                {
                  id: "codex_monthly",
                  kind: "monthly" as const,
                  label: "Monthly",
                  labels: { en: "Monthly", "zh-CN": "月额度" },
                  usedPercent: computeUsedPercent(result.success.usedNano, budgetNano),
                  resetsAt: result.success.resetsAt,
                },
              ],
            },
          ];
          yield* Ref.update(lastHttpQuotaReadings, (current) =>
            new Map(current).set(id, { config, quotaAccounts }),
          );
          return { ...base, accounts: [], quotaAccounts };
        }

        const baseRequest = managementKey
          ? HttpClientRequest.get(url).pipe(
              HttpClientRequest.setHeader("Accept", "application/json"),
              HttpClientRequest.setHeader("Authorization", `Bearer ${managementKey}`),
            )
          : HttpClientRequest.get(url).pipe(
              HttpClientRequest.setHeader("Accept", "application/json"),
            );
        const executeHttpQuota = (byHost: Readonly<Record<string, string>>) => {
          const request =
            Object.keys(byHost).length > 0
              ? baseRequest.pipe(
                  HttpClientRequest.setHeader(
                    USAGE_BROWSER_COOKIES_HEADER,
                    encodeBrowserCookies(byHost),
                  ),
                )
              : baseRequest;
          return http
            .execute(request)
            .pipe(
              Effect.flatMap(HttpClientResponse.filterStatusOk),
              Effect.flatMap(decodeHttpQuotaResponse),
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
              Effect.timeout("10 seconds"),
              Effect.result,
            );
        };

        const targets = new Map<string, string>();
        if (config.cookieDomains && config.cookieDomains.length > 0) {
          for (const domain of config.cookieDomains) {
            const normalized = normalizeCookieDomain(domain);
            if (normalized && !targets.has(normalized.host)) {
              targets.set(normalized.host, normalized.url);
            }
          }
        }
        const byUrl: Record<string, string> = {};
        const zenUrlsUsed: Array<string> = [];
        if (targets.size > 0) {
          const urls = [...targets.values()];
          const mergeCookies = (entries: Readonly<Record<string, string>>, fromZen = false) => {
            for (const [targetUrl, cookie] of Object.entries(entries)) {
              if (cookie.length > 0 && !(targetUrl in byUrl)) {
                byUrl[targetUrl] = cookie;
                if (fromZen) zenUrlsUsed.push(targetUrl);
              }
            }
          };
          const missingUrls = () => urls.filter((targetUrl) => !(targetUrl in byUrl));

          // Prefer Zen-synced desktop browser profiles over stale dedicated login profiles.
          const zenProfiles = zenSyncedBrowserProfiles(options?.zenCookieAutoSync);
          for (const profileId of zenProfiles) {
            const missing = missingUrls();
            if (missing.length === 0) break;
            mergeCookies(
              yield* cookieReader.readCookies(
                missing,
                profileId,
                "desktop",
                options?.zenCookieAutoSync,
              ),
              true,
            );
          }

          const missingAfterZen = missingUrls();
          if (missingAfterZen.length > 0) {
            mergeCookies(
              yield* cookieReader.readCookies(
                missingAfterZen,
                usageLimitLoginProfile(id, config),
                "server",
              ),
            );
          }

          const missingAfterDedicated = missingUrls();
          if (
            missingAfterDedicated.length > 0 &&
            !(zenProfiles.includes(undefined) && cookieReader.isDesktopAvailable?.() === true)
          ) {
            mergeCookies(yield* cookieReader.readCookies(missingAfterDedicated));
          }
        }

        const primaryByHost = encodeTargetCookies(targets, byUrl);
        const result = yield* executeHttpQuota(primaryByHost);
        if (result._tag === "Failure") {
          return yield* httpFailure("Could not read the HTTP quota source.");
        }
        let rawAccounts = result.success.accounts;
        if (zenUrlsUsed.length > 0 && rawAccounts.some(httpQuotaAccountNeedsAuth)) {
          const dedicated = yield* cookieReader.readCookies(
            zenUrlsUsed,
            usageLimitLoginProfile(id, config),
            "server",
          );
          const fallbackByUrl: Record<string, string> = { ...byUrl };
          let hasDifferentCookie = false;
          for (const targetUrl of zenUrlsUsed) {
            const cookie = dedicated[targetUrl];
            if (cookie && cookie !== byUrl[targetUrl]) {
              fallbackByUrl[targetUrl] = cookie;
              hasDifferentCookie = true;
            }
          }
          if (hasDifferentCookie) {
            const retryByHost = encodeTargetCookies(targets, fallbackByUrl);
            if (!samePlainValue(primaryByHost, retryByHost)) {
              const retried = yield* executeHttpQuota(retryByHost);
              if (retried._tag === "Success") {
                const byId = new Map(
                  retried.success.accounts.map((account) => [account.id, account]),
                );
                rawAccounts = rawAccounts.map((account) => {
                  if (!httpQuotaAccountNeedsAuth(account)) return account;
                  const candidate = byId.get(account.id);
                  return candidate && isHealthyHttpQuotaAccount(candidate) ? candidate : account;
                });
              }
            }
          }
        }
        // A source that names no instance still reaches the provider shown under its label.
        const quotaAccounts = rawAccounts.map((account) =>
          applyHttpQuotaAccountBindings(account, config, options?.providerInstances),
        );
        yield* Ref.update(lastHttpQuotaReadings, (current) =>
          new Map(current).set(id, { config, quotaAccounts }),
        );
        return { ...base, accounts: [], quotaAccounts };
      }
      if (managementKey.length === 0) {
        return { ...base, accounts: [], error: missingManagementKey(config) };
      }
      const accounts = yield* api
        .readAccounts({ url: config.url, managementKey })
        .pipe(Effect.result);
      if (accounts._tag === "Failure") {
        yield* Effect.logDebug("usage limit source read failed", { id, cause: accounts.failure });
        return { ...base, accounts: [], error: accounts.failure.detail };
      }
      const { unreadProviders } = accounts.success;
      return {
        ...base,
        accounts: accounts.success.accounts,
        ...(unreadProviders.length > 0 ? { unreadProviders } : {}),
      };
    },
    (effect, id, config, _options?: ReadSourceOptions) =>
      Effect.tap(effect, (snapshot) => recordFailureBackoff(id, config, snapshot)),
  );

  const publish = Effect.fn("UsageLimitSources.publish")(function* (
    next: ReadonlyArray<UsageLimitSourceSnapshot>,
  ) {
    const changed = yield* Ref.modify(stateRef, (previous) =>
      samePlainValue(previous, next) ? [false, previous] : [true, next],
    );
    if (changed) yield* PubSub.publish(changes, next);
  });

  // Serialize refreshes so slow old-settings reads cannot resurrect removed sources after newer refreshes.
  const refreshLock = yield* Semaphore.make(1);
  const runRefresh = Effect.fn("UsageLimitSources.refresh")(function* (options: {
    readonly respectBackoff: boolean;
  }) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed((): ServerSettings | null => null),
    );
    const entries = Object.entries(settings?.usageLimitSources ?? {}).filter(
      ([, config]) => config.enabled,
    );
    yield* pruneLastHttpQuotaReadings(Object.fromEntries(entries));
    const previousSnapshots = yield* Ref.get(stateRef);
    // Only the background timer waits out a backoff; a manual refresh or settings edit probes now.
    const backoffs = options.respectBackoff ? yield* Ref.get(failureBackoffs) : undefined;
    const nowMs = options.respectBackoff ? DateTime.toEpochMillis(yield* DateTime.now) : 0;
    const snapshots = yield* Effect.forEach(
      entries,
      ([id, config]) => {
        const backoff = backoffs?.get(id);
        const previous = previousSnapshots.find((source) => source.id === id);
        // Reuse the failed reading without a request, so a cooling-down source neither polls nor
        // republishes; a changed config or a missing failed reading falls through to a real read.
        if (
          options.respectBackoff &&
          backoff !== undefined &&
          Equal.equals(backoff.config, config) &&
          nowMs < backoff.nextRetryAtMs &&
          previous !== undefined &&
          previous.error !== undefined
        ) {
          return Effect.succeed(previous);
        }
        return readSource(id as UsageLimitSourceId, config, {
          keepLastQuotaAccounts: true,
          providerInstances: settings?.providerInstances ?? {},
          ...(settings?.zenCookieAutoSync === undefined
            ? {}
            : { zenCookieAutoSync: settings.zenCookieAutoSync }),
        });
      },
      { concurrency: "unbounded" },
    );
    yield* publish(keepLastGoodReadings(previousSnapshots, snapshots));
  });

  const refresh = runRefresh({ respectBackoff: false }).pipe(
    refreshLock.withPermits(1),
    Effect.ignoreCause({ log: true }),
  );
  const backgroundRefresh = runRefresh({ respectBackoff: true }).pipe(
    refreshLock.withPermits(1),
    Effect.ignoreCause({ log: true }),
  );

  const refreshSource = Effect.fn("UsageLimitSources.refreshSource")(
    function* (id: UsageLimitSourceId) {
      const settings = yield* settingsService.getSettings;
      const config = settings.usageLimitSources[id];
      if (!config?.enabled) return;
      yield* pruneLastHttpQuotaReadings(settings.usageLimitSources);
      const snapshot = yield* readSource(id, config, {
        keepLastQuotaAccounts: true,
        providerInstances: settings.providerInstances,
        zenCookieAutoSync: settings.zenCookieAutoSync,
        forceRefreshOpenAiCosts: true,
      });
      const previous = yield* Ref.get(stateRef);
      yield* publish([...previous.filter((source) => source.id !== id), snapshot]);
    },
    refreshLock.withPermits(1),
    Effect.ignoreCause({ log: true }),
  );

  // Shares the refresh lock so a stale in-flight read cannot overwrite a redemption.
  const consumeResetCredit = Effect.fn("UsageLimitSources.consumeResetCredit")(function* (
    input: UsageLimitSourceConsumeResetCreditInput,
  ) {
    const settings = yield* settingsService.getSettings.pipe(
      // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this detail
      Effect.mapError(() => new UsageLimitSourceError({ detail: "Could not read hub settings." })),
    );
    const config = settings.usageLimitSources[input.sourceId];
    if (!config?.enabled || config.kind !== "cliproxy") {
      return yield* new UsageLimitSourceError({
        detail: "The usage limit source is missing or disabled.",
      });
    }
    const managementKey = yield* readManagementKey(config);
    if (managementKey.length === 0) {
      return yield* new UsageLimitSourceError({ detail: missingManagementKey(config) });
    }
    const result = yield* api.consume(
      { url: config.url, managementKey },
      input.accountId,
      input.creditId,
    );
    // A redemption changes the reading, so a refused re-read must not bring back the one before it.
    const snapshot = yield* readSource(input.sourceId, config);
    const previous = yield* Ref.get(stateRef);
    yield* publish(previous.map((source) => (source.id === input.sourceId ? snapshot : source)));
    return result;
  }, refreshLock.withPermits(1));

  // A provider added, removed, or renamed changes which account its name binds to.
  const watchedSettings = (settings: ServerSettings) => ({
    ...watchedUsageLimitSettings(settings),
    names: Object.entries(settings.providerInstances).map(([id, { displayName }]) => [
      id,
      displayName,
    ]),
  });
  const emptyWatchedSettings = {
    usageLimitSources: {} as ServerSettings["usageLimitSources"],
    names: [] as ReadonlyArray<readonly [string, string | undefined]>,
  };
  const intervalOf = (settings: ServerSettings) =>
    Duration.toMillis(
      resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
    );
  const intervalChanges = yield* Queue.sliding<void>(1);
  const lastInterval = yield* Ref.make<number | undefined>(undefined);
  const settingsChanges = (yield* settingsService.subscribeChanges).pipe(
    Stream.tap((settings) =>
      Ref.getAndSet(lastInterval, intervalOf(settings)).pipe(
        Effect.flatMap((previous) =>
          previous === intervalOf(settings)
            ? Effect.void
            : Queue.offer(intervalChanges, undefined).pipe(Effect.asVoid),
        ),
      ),
    ),
  );
  yield* Stream.concat(
    Stream.fromEffect(
      settingsService.getSettings.pipe(
        Effect.map(watchedSettings),
        Effect.orElseSucceed(() => emptyWatchedSettings),
      ),
    ),
    settingsChanges.pipe(Stream.map(watchedSettings)),
  ).pipe(
    Stream.changesWith((previous, next) => samePlainValue(previous, next)),
    Stream.drop(1),
    Stream.runForEach(() => refresh),
    Effect.forkScoped,
  );

  const interval = settingsService.getSettings.pipe(
    Effect.map(
      (settings) => resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
    ),
    Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
  );
  yield* Effect.forever(
    interval.pipe(
      Effect.tap((wait) => Ref.set(lastInterval, Duration.toMillis(wait))),
      Effect.flatMap((wait) =>
        // oxlint-disable-next-line effecttsgo/race-first-with-sleep-to-timeout -- races the interval against a settings-change signal, not a timeout
        Effect.raceFirst(
          Effect.sleep(Duration.isPositive(wait) ? wait : "60 seconds").pipe(Effect.as(true)),
          Queue.take(intervalChanges).pipe(Effect.as(false)),
        ),
      ),
      Effect.flatMap((elapsed) => (elapsed ? interval : Effect.succeed(Duration.zero))),
      Effect.flatMap((current) =>
        Duration.isPositive(current)
          ? backgroundPolicy.shouldRunScopeWork({ type: "provider-status" })
          : Effect.succeed(false),
      ),
      Effect.flatMap((shouldRun) => (shouldRun ? backgroundRefresh : Effect.void)),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(Effect.forkScoped);

  yield* refresh.pipe(Effect.forkScoped);

  return {
    current: Ref.get(stateRef),
    consumeResetCredit,
    refresh,
    refreshSource,
    get streamChanges() {
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const snapshot = yield* Ref.get(stateRef);
          return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription)).pipe(
            Stream.changesWith((previous, next) => samePlainValue(previous, next)),
          );
        }),
      );
    },
  } satisfies UsageLimitSources["Service"];
});

export const layer = Layer.effect(UsageLimitSources, make).pipe(
  Layer.provide(SecretResolverLayer.layer),
);

/** A hub returns a usage limit only when every account it routes the model to is spent. */
export function hubPoolResetAt(
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  driver: ProviderDriverKind,
  model: string | null,
  now: number,
): string | null {
  let earliest: number | null = null;
  const routes = hubRoutes(sources, driver, model);
  for (const account of sources.flatMap((source) => source.accounts).filter(routes)) {
    // An unread account may be the one still blocked, so its refill is unknown.
    if (account.usageLimits.unavailable) return null;
    const spent = account.usageLimits.windows.filter(
      (window) => window.usedPercent >= 100 && windowLimitsModel(window, model),
    );
    if (spent.length === 0) return null;
    const resets = spent.map((window) => Date.parse(window.resetsAt ?? ""));
    if (resets.some((reset) => !Number.isFinite(reset))) return null;
    const recoversAt = Math.max(...resets);
    if (recoversAt <= now) return null;
    earliest = earliest === null ? recoversAt : Math.min(earliest, recoversAt);
  }
  return earliest === null ? null : DateTime.formatIso(DateTime.makeUnsafe(earliest));
}

export class UsageLimitResetFallback extends Context.Reference<{
  readonly resetAt: (
    driver: ProviderDriverKind,
    endpoint: string,
    model: string | null,
  ) => Effect.Effect<string | null>;
}>("t3/usage/UsageLimitResetFallback", {
  defaultValue: () => ({ resetAt: () => Effect.succeed(null) }),
}) {}

export const layerResetFallback = Layer.effect(
  UsageLimitResetFallback,
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources;
    return {
      resetAt: Effect.fn("UsageLimitResetFallback.resetAt")(function* (driver, endpoint, model) {
        // Only the hub at the instance's endpoint serves its turns.
        const atEndpoint = Effect.map(sources.current, (current) =>
          current.filter((source) => source.origin === endpoint),
        );
        if ((yield* atEndpoint).length === 0) return null;
        // The pool usually ran out after the last poll, so the cached accounts still show room.
        yield* sources.refresh.pipe(Effect.timeout("5 seconds"), Effect.ignore);
        return hubPoolResetAt(
          yield* atEndpoint,
          driver,
          model,
          DateTime.toEpochMillis(yield* DateTime.now),
        );
      }),
    };
  }),
);
