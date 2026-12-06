import { readOwnAgyUsage } from "../mtalk/usage/ownAgyUsage.ts";
import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  HttpQuotaResponse,
  UsageLimitSourceError,
  type UsageLimitSourceConsumeResetCreditInput,
  type ProviderConsumeResetCreditResult,
  type ProviderDriverKind,
  type ServerSettings,
  UsageLimitSourceConfig,
  settingsSecretLiteral,
  type UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { hubModelIds, hubRoutes } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { resolveSettingsSecrets } from "../secrets/settingsSecretValue.ts";
import * as Settings from "../serverSettings.ts";
import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import { makeCliproxyApi, type HubCooldown } from "./cliproxyApi.ts";

const decodeHttpQuotaJson = Schema.decodeUnknownEffect(Schema.fromJsonString(HttpQuotaResponse));
const decodeHttpQuotaResponse = Effect.fn("UsageLimitSources.decodeHttpQuotaResponse")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  let bytes = 0;
  const text = yield* response.stream.pipe(
    Stream.mapEffect((chunk) => {
      bytes += chunk.byteLength;
      return bytes > 1024 * 1024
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
  return yield* decodeHttpQuotaJson(text);
});

export class UsageLimitSources extends Context.Service<
  UsageLimitSources,
  {
    readonly current: Effect.Effect<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly streamChanges: Stream.Stream<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly refresh: Effect.Effect<void>;
    /** When a cooling-down hub pool at this endpoint next has an account for the model. */
    readonly cooldownResetAt: (
      endpoint: string,
      driver: ProviderDriverKind,
      model: string | null,
    ) => Effect.Effect<string | null>;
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

const hubEndpoint = (url: URL) =>
  `${url.origin}${url.pathname.replace(/(\/management\.html)?\/*$/i, "")}`;

function missingManagementKey(config: UsageLimitSourceConfig): string {
  return typeof config.managementKey === "string"
    ? "No management key configured."
    : "Could not read the management key from its secret provider.";
}

/** @public */
export const make = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const http = yield* HttpClient.HttpClient;
  const settingsService = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const readManagementKey = Effect.fn("UsageLimitSources.readManagementKey")(function* (
    config: UsageLimitSourceConfig,
  ) {
    const resolved = yield* resolveSettingsSecrets(secrets, UsageLimitSourceConfig, config);
    return settingsSecretLiteral(resolved.managementKey);
  });
  const stateRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([]);
  const changes = yield* Effect.acquireRelease(
    PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>(),
    PubSub.shutdown,
  );

  const readSource = Effect.fn("UsageLimitSources.readSource")(function* (
    id: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const url = URL.parse(config.url);
    const base = {
      id,
      kind: config.kind,
      label: sourceLabel(id, config),
      ...(config.kind === "cliproxy" && url && /^https?:$/.test(url.protocol)
        ? { origin: url.origin, endpoint: hubEndpoint(url) }
        : {}),
      checkedAt,
    } as const;
    const managementKey = yield* readManagementKey(config);
    if (config.kind === "http") {
      if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
        return { ...base, accounts: [], error: "Invalid HTTP quota source URL." };
      }
      if (typeof config.managementKey !== "string" && !managementKey) {
        return { ...base, accounts: [], error: "Could not resolve the quota source token." };
      }
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
      );
      const result = yield* http
        .execute(
          managementKey
            ? request.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${managementKey}`))
            : request,
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(decodeHttpQuotaResponse),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.timeout("10 seconds"),
          Effect.result,
        );
      return result._tag === "Success"
        ? { ...base, accounts: [], quotaAccounts: result.success.accounts }
        : { ...base, accounts: [], error: "Could not read the HTTP quota source." };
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
      hubAccountStates: accounts.success.hubAccountStates,
      ...(unreadProviders.length > 0 ? { unreadProviders } : {}),
    };
  });

  const publish = Effect.fn("UsageLimitSources.publish")(function* (
    next: ReadonlyArray<UsageLimitSourceSnapshot>,
  ) {
    const changed = yield* Ref.modify(stateRef, (previous) =>
      Equal.equals(previous, next) ? [false, previous] : [true, next],
    );
    if (changed) yield* PubSub.publish(changes, next);
  });

  // Serialize refreshes so slow old-settings reads cannot resurrect removed sources after newer refreshes.
  const refreshLock = yield* Semaphore.make(1);
  const refresh = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed((): ServerSettings | null => null),
    );
    const entries = Object.entries(settings?.usageLimitSources ?? {}).filter(
      ([, config]) => config.enabled,
    );
    const snapshots = yield* Effect.all(
      [
        ...entries.map(([id, config]) => readSource(id as UsageLimitSourceId, config)),
        ...(settings?.mtalkUsageOwnAgySignIn ? [readOwnAgyUsage()] : []),
      ],
      { concurrency: "unbounded" },
    );
    yield* publish(keepLastGoodReadings(yield* Ref.get(stateRef), snapshots));
  }).pipe(refreshLock.withPermits(1), Effect.ignoreCause({ log: true }));

  // Shares the refresh lock so a stale in-flight read cannot overwrite a redemption.
  const consumeResetCredit = Effect.fn("UsageLimitSources.consumeResetCredit")(function* (
    input: UsageLimitSourceConsumeResetCreditInput,
  ) {
    const settings = yield* settingsService.getSettings.pipe(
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

  const cooldownResetAt = Effect.fn("UsageLimitSources.cooldownResetAt")(
    function* (endpoint: string, driver: ProviderDriverKind, model: string | null) {
      const settings = yield* settingsService.getSettings;
      const atEndpoint = (yield* Ref.get(stateRef)).filter((source) => source.origin === endpoint);
      const hubs = yield* Effect.forEach(
        atEndpoint,
        (snapshot) =>
          Effect.gen(function* () {
            const config = settings.usageLimitSources[snapshot.id];
            const url = config === undefined ? null : URL.parse(config.url);
            // A source moved to another hub keeps the old hub's snapshot until a refresh lands.
            if (!config?.enabled || config.kind !== "cliproxy" || !url) return null;
            if (hubEndpoint(url) !== snapshot.endpoint) return null;
            const managementKey = yield* readManagementKey(config);
            if (managementKey.length === 0) return null;
            const cooldowns = yield* api.cooldowns({ url: config.url, managementKey });
            return { snapshot, cooldowns };
          }),
        { concurrency: "unbounded" },
      );
      // A hub whose cooldowns could not be read may hold the free account.
      if (hubs.length === 0 || hubs.some((hub) => hub === null)) return null;
      return hubPoolCooldownResetAt(
        hubs.flatMap((hub) => (hub === null ? [] : [hub])),
        driver,
        model,
        DateTime.toEpochMillis(yield* DateTime.now),
      );
    },
    (effect, endpoint) =>
      effect.pipe(
        Effect.tapCause((cause) =>
          Effect.logDebug("usage limit source cooldown read failed", { endpoint, cause }),
        ),
        Effect.orElseSucceed(() => null),
      ),
  );

  yield* settingsService.streamChanges.pipe(
    Stream.map(
      (settings) => [settings.usageLimitSources, settings.mtalkUsageOwnAgySignIn] as const,
    ),
    Stream.changesWith(
      ([beforeSources, beforeOwn], [afterSources, afterOwn]) =>
        Equal.equals(beforeSources, afterSources) && beforeOwn === afterOwn,
    ),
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
      Effect.flatMap((wait) => Effect.sleep(Duration.isPositive(wait) ? wait : "60 seconds")),
      Effect.andThen(interval),
      Effect.flatMap((current) =>
        Duration.isPositive(current)
          ? backgroundPolicy.shouldRunScopeWork({ type: "provider-status" })
          : Effect.succeed(false),
      ),
      Effect.flatMap((shouldRun) => (shouldRun ? refresh : Effect.void)),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(Effect.forkScoped);

  yield* refresh.pipe(Effect.forkScoped);

  return {
    current: Ref.get(stateRef),
    consumeResetCredit,
    cooldownResetAt,
    refresh,
    get streamChanges() {
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const snapshot = yield* Ref.get(stateRef);
          return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription)).pipe(
            Stream.changes,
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

/**
 * The hub routes around cooling-down accounts, so a refusal means each account serving the model
 * has a live cooldown; the pool refills when the first of them clears all of its own.
 */
export function hubPoolCooldownResetAt(
  hubs: ReadonlyArray<{
    readonly snapshot: UsageLimitSourceSnapshot;
    readonly cooldowns: ReadonlyMap<string, ReadonlyArray<HubCooldown> | null>;
  }>,
  driver: ProviderDriverKind,
  model: string | null,
  now: number,
): string | null {
  const { full, base } = hubModelIds(model);
  const routes = hubRoutes(
    hubs.map((hub) => hub.snapshot),
    driver,
    model,
  );
  let earliest: number | null = null;
  for (const { snapshot, cooldowns } of hubs) {
    for (const account of snapshot.accounts.filter(routes)) {
      const blocking = (cooldowns.get(account.id) ?? []).filter(
        (cooldown) =>
          cooldown.scope === "credential" ||
          (cooldown.scope === "model" &&
            cooldown.model_key != null &&
            (cooldown.model_key === full || cooldown.model_key === base)),
      );
      // An account with a live 401/402/403 cooldown stays refused after it, so it is not the one
      // that recovers.
      const refused = blocking.some(
        (cooldown) =>
          REFUSED_STATUSES.has(cooldown.http_status ?? 0) &&
          !(Date.parse(cooldown.retry_at ?? "") <= now),
      );
      if (refused) continue;
      const retries = blocking.map((cooldown) => Date.parse(cooldown.retry_at ?? ""));
      if (retries.some((retry) => !Number.isFinite(retry))) return null;
      const freeAt = Math.max(...retries);
      // No live cooldown: the hub could have routed to this account, so its refusal is unexplained.
      if (!(freeAt > now)) return null;
      earliest = earliest === null ? freeAt : Math.min(earliest, freeAt);
    }
  }
  // The failed run is stamped complete after this lookup, and a reset at or before that stamp
  // never arms recovery; a cooldown about to end resumes a few seconds late instead.
  return earliest === null
    ? null
    : DateTime.formatIso(DateTime.makeUnsafe(Math.max(earliest, now + COOLDOWN_RESUME_FLOOR_MS)));
}

const COOLDOWN_RESUME_FLOOR_MS = 10_000;
const REFUSED_STATUSES = new Set([401, 402, 403]);

export class UsageLimitResetFallback extends Context.Reference<{
  readonly resetAt: (
    driver: ProviderDriverKind,
    endpoint: string,
    model: string | null,
  ) => Effect.Effect<string | null>;
  /** Whether limited threads resume on their own, which is what a guessed retry time is for. */
  readonly autoResume: Effect.Effect<boolean>;
}>("t3/usage/UsageLimitResetFallback", {
  defaultValue: () => ({ resetAt: () => Effect.succeed(null), autoResume: Effect.succeed(false) }),
}) {}

export const layerResetFallback = Layer.effect(
  UsageLimitResetFallback,
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources;
    const settings = yield* Settings.ServerSettingsService;
    return {
      autoResume: settings.getSettings.pipe(
        Effect.map((current) => current.autoResumeLimitedThreads),
        Effect.orElseSucceed(() => false),
      ),
      resetAt: Effect.fn("UsageLimitResetFallback.resetAt")(function* (driver, endpoint, model) {
        // Only the hub at the instance's endpoint serves its turns.
        const atEndpoint = Effect.map(sources.current, (current) =>
          current.filter((source) => source.origin === endpoint),
        );
        if ((yield* atEndpoint).length === 0) return null;
        // The pool usually ran out after the last poll, so the cached accounts still show room.
        yield* sources.refresh.pipe(Effect.timeout("5 seconds"), Effect.ignore);
        // Spent usage windows name the real reset; short throttles show only as hub cooldowns.
        return (
          hubPoolResetAt(
            yield* atEndpoint,
            driver,
            model,
            DateTime.toEpochMillis(yield* DateTime.now),
          ) ??
          (yield* sources
            .cooldownResetAt(endpoint, driver, model)
            .pipe(Effect.timeoutOption("5 seconds"), Effect.map(Option.getOrNull)))
        );
      }),
    };
  }),
);
