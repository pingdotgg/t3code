import { ForwardCompatibleArray } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  HttpQuotaResponse,
  UsageLimitSourceError,
  UsageLimitSourceSnapshot,
  type UsageLimitSourceConsumeResetCreditInput,
  type ProviderConsumeResetCreditResult,
} from "@t3tools/contracts/providerUsageLimits";
import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  UsageLimitSourceConfig,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { settingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import type { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import {
  deterministicUsageResetJitterMs,
  hubRoutes,
  nextPendingWindowResetMs,
  windowLimitsModel,
} from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { resolveSettingsSecrets } from "../secrets/settingsSecretValue.ts";
import * as Settings from "../serverSettings.ts";
import { makeCliproxyApi } from "./cliproxyApi.ts";

const decodeHttpQuotaJson = Schema.decodeUnknownEffect(Schema.fromJsonString(HttpQuotaResponse));
const CachedUsageLimitSourceEntry = Schema.Struct({
  configFingerprint: Schema.String,
  snapshot: UsageLimitSourceSnapshot,
});
const CachedUsageLimitSourceDiskEnvelope = Schema.Struct({
  version: Schema.Literal(1),
  entries: ForwardCompatibleArray(CachedUsageLimitSourceEntry),
});
const cachedSnapshotsEnvelopeJson = Schema.fromJsonString(CachedUsageLimitSourceDiskEnvelope);
const decodeCachedSnapshotsEnvelope = Schema.decodeUnknownEffect(cachedSnapshotsEnvelopeJson);
const encodeCachedSnapshotsEnvelope = Schema.encodeEffect(cachedSnapshotsEnvelopeJson);
const USAGE_LIMIT_SOURCES_CACHE_FILE_NAME = "usage-limit-sources.json";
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
    readonly automaticRefresh?: Effect.Effect<void>;
    readonly awaitPersisted?: Effect.Effect<void>;
    readonly consumeResetCredit: (
      input: UsageLimitSourceConsumeResetCreditInput,
    ) => Effect.Effect<ProviderConsumeResetCreditResult, UsageLimitSourceError>;
  }
>()("t3/usage/UsageLimitSources") {}

function sourceExpectedEndpoint(config: UsageLimitSourceConfig): string | undefined {
  const url = URL.parse(config.url);
  if (!url || !/^https?:$/.test(url.protocol)) return undefined;
  if (config.kind === "cliproxy") {
    return `${url.origin}${url.pathname.replace(/(\/management\.html)?\/*$/i, "")}`;
  }
  return !url.search && config.managementKey === "" ? `${url.origin}${url.pathname}` : undefined;
}

function orderSnapshots(
  snapshots: ReadonlyArray<UsageLimitSourceSnapshot>,
  order: ReadonlyArray<UsageLimitSourceId>,
): ReadonlyArray<UsageLimitSourceSnapshot> {
  const rank = new Map(order.map((id, index) => [id, index] as const));
  return [...snapshots].toSorted(
    (left, right) => (rank.get(left.id) ?? order.length) - (rank.get(right.id) ?? order.length),
  );
}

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
function keepLastGoodSourceReading(
  before: UsageLimitSourceSnapshot | undefined,
  source: UsageLimitSourceSnapshot,
): UsageLimitSourceSnapshot {
  // Auth file names can be reused, so only the same hub and login may lend a reading.
  if (!before || before.id !== source.id || before.endpoint !== source.endpoint) return source;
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
      return {
        ...last,
        models: account.models,
        usageLimits: {
          ...last.usageLimits,
          lastRefreshFailedAt:
            last.usageLimits.lastRefreshFailedAt ?? account.usageLimits.checkedAt,
        },
      };
    }),
  };
}

function sourceNextPendingResetMs(source: UsageLimitSourceSnapshot): number | null {
  let earliest: number | null = null;
  for (const account of source.accounts) {
    const resetMs = nextPendingWindowResetMs(account.usageLimits);
    if (resetMs !== null && (earliest === null || resetMs < earliest)) {
      earliest = resetMs;
    }
  }
  if (source.quotaAccounts && source.quotaAccounts.length > 0) {
    const sourceCheckedAtMs = Date.parse(source.checkedAt);
    if (Number.isFinite(sourceCheckedAtMs)) {
      for (const account of source.quotaAccounts) {
        for (const window of account.windows) {
          if (window.resetsAt === undefined) continue;
          const resetsAtMs = Date.parse(window.resetsAt);
          if (!Number.isFinite(resetsAtMs) || resetsAtMs <= sourceCheckedAtMs) continue;
          if (earliest === null || resetsAtMs < earliest) {
            earliest = resetsAtMs;
          }
        }
      }
    }
  }
  return earliest;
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
  settings: Pick<ServerSettings, "usageLimitSources" | "secretProviders">,
) {
  const hasEnabledSecretSource = Object.values(settings.usageLimitSources).some(
    (config) => config.enabled && typeof config.managementKey !== "string",
  );
  return {
    usageLimitSources: settings.usageLimitSources,
    ...(hasEnabledSecretSource ? { secretProviders: settings.secretProviders } : {}),
  };
}

function missingManagementKey(config: UsageLimitSourceConfig): string {
  return typeof config.managementKey === "string"
    ? "No management key configured."
    : "Could not read the management key from its secret provider.";
}

// Each hub read makes management calls for every account, so minute-long health checks read it less often.
const HUB_AUTOMATIC_READ_INTERVAL_MS = 5 * 60_000;
const EXPIRED_RESET_BACKOFF_INITIAL_MS = 30_000;
const EXPIRED_RESET_BACKOFF_MAX_MS = 15 * 60_000;
const EXPIRED_RESET_INACTIVE_DEFER_MS = 60_000;

/** @public */
export const make = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const settingsService = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystemOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  const diskCache =
    Option.isSome(serverConfigOption) &&
    Option.isSome(fileSystemOption) &&
    Option.isSome(pathOption)
      ? {
          fileSystem: fileSystemOption.value,
          path: pathOption.value,
          filePath: pathOption.value.join(
            serverConfigOption.value.providerStatusCacheDir,
            USAGE_LIMIT_SOURCES_CACHE_FILE_NAME,
          ),
        }
      : undefined;

  const readManagementKey = Effect.fn("UsageLimitSources.readManagementKey")(function* (
    config: UsageLimitSourceConfig,
  ) {
    const resolved = yield* resolveSettingsSecrets(secrets, UsageLimitSourceConfig, config);
    return settingsSecretLiteral(resolved.managementKey);
  });

  let enabledOrder: ReadonlyArray<UsageLimitSourceId> = [];
  let enabledConfigs = new Map<UsageLimitSourceId, UsageLimitSourceConfig>();
  let settingsInitialized = false;
  const snapshotFingerprints = new WeakMap<UsageLimitSourceSnapshot, string>();

  const configFingerprintFor = (config: UsageLimitSourceConfig) =>
    digest
      .digest(
        Digest.sha256,
        new TextEncoder().encode(JSON.stringify([config.kind, config.url, config.managementKey])),
      )
      .pipe(Effect.map(Hex.encode), Effect.orDie);

  const hydrateFromDisk =
    diskCache === undefined
      ? Effect.succeed<ReadonlyArray<UsageLimitSourceSnapshot>>([])
      : Effect.gen(function* () {
          const exists = yield* diskCache.fileSystem
            .exists(diskCache.filePath)
            .pipe(Effect.orElseSucceed(() => false));
          if (!exists) return [];
          const raw = yield* diskCache.fileSystem
            .readFileString(diskCache.filePath)
            .pipe(Effect.orElseSucceed(() => ""));
          if (raw.trim().length === 0) return [];
          const envelope = yield* decodeCachedSnapshotsEnvelope(raw).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (envelope === null || envelope.entries.length === 0) return [];
          const settings = yield* settingsService.getSettings.pipe(
            Effect.orElseSucceed((): ServerSettings | null => null),
          );
          const entries = Object.entries(settings?.usageLimitSources ?? {}).flatMap(
            ([id, config]) => (config.enabled ? [[id as UsageLimitSourceId, config] as const] : []),
          );
          enabledOrder = entries.map(([id]) => id);
          enabledConfigs = new Map(entries);
          settingsInitialized = true;
          const expectedFingerprints = new Map(
            yield* Effect.forEach(entries, ([id, config]) =>
              configFingerprintFor(config).pipe(Effect.map((fp) => [id, fp] as const)),
            ),
          );
          const hydrated: Array<UsageLimitSourceSnapshot> = [];
          for (const entry of envelope.entries) {
            const config = enabledConfigs.get(entry.snapshot.id);
            const expectedFingerprint = expectedFingerprints.get(entry.snapshot.id);
            if (
              config !== undefined &&
              expectedFingerprint !== undefined &&
              entry.configFingerprint === expectedFingerprint &&
              entry.snapshot.kind === config.kind &&
              entry.snapshot.endpoint === sourceExpectedEndpoint(config)
            ) {
              snapshotFingerprints.set(entry.snapshot, entry.configFingerprint);
              hydrated.push(entry.snapshot);
            }
          }
          return orderSnapshots(hydrated, enabledOrder);
        });

  const initialSnapshots = yield* hydrateFromDisk;
  const stateRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>(initialSnapshots);
  const resetWatcherWake = yield* Queue.sliding<void>(1);
  const changes = yield* Effect.acquireRelease(
    PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>(),
    PubSub.shutdown,
  );

  let latestSnapshotsToPersist: ReadonlyArray<UsageLimitSourceSnapshot> | undefined;
  let persistFiber: Fiber.Fiber<void, never> | undefined;

  const persistOnce = (target: ReadonlyArray<UsageLimitSourceSnapshot>): Effect.Effect<void> =>
    diskCache === undefined
      ? Effect.void
      : Effect.gen(function* () {
          const entries: Array<typeof CachedUsageLimitSourceEntry.Type> = [];
          for (const snapshot of target) {
            const config = enabledConfigs.get(snapshot.id);
            if (config === undefined) continue;
            const configFingerprint =
              snapshotFingerprints.get(snapshot) ?? (yield* configFingerprintFor(config));
            entries.push({ configFingerprint, snapshot });
          }
          const contents = yield* encodeCachedSnapshotsEnvelope({ version: 1, entries });
          yield* writeFileStringAtomically({
            filePath: diskCache.filePath,
            contents,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, diskCache.fileSystem),
            Effect.provideService(Path.Path, diskCache.path),
          );
        }).pipe(Effect.ignoreCause({ log: true }));

  const runPersistSnapshots = (onClear?: () => void): Effect.Effect<void> =>
    diskCache === undefined
      ? Effect.void
      : Effect.gen(function* () {
          while (true) {
            const target = latestSnapshotsToPersist;
            if (target === undefined) {
              onClear?.();
              return;
            }
            yield* persistOnce(target);
            if (latestSnapshotsToPersist === target) {
              latestSnapshotsToPersist = undefined;
              onClear?.();
              return;
            }
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              onClear?.();
            }),
          ),
        );

  const schedulePersistSnapshots = (
    snapshots: ReadonlyArray<UsageLimitSourceSnapshot>,
  ): Effect.Effect<void> => {
    if (diskCache === undefined) return Effect.void;
    latestSnapshotsToPersist = snapshots;
    if (persistFiber !== undefined) return Effect.void;
    return Effect.uninterruptible(
      Effect.gen(function* () {
        if (persistFiber !== undefined) return;
        let selfFiber: Fiber.Fiber<void, never> | undefined;
        let finished = false;
        const clearSelf = () => {
          finished = true;
          if (selfFiber !== undefined && persistFiber === selfFiber) {
            persistFiber = undefined;
          }
        };
        const fiber = yield* Effect.forkDetach(runPersistSnapshots(clearSelf));
        selfFiber = fiber;
        if (!finished) {
          persistFiber = fiber;
        }
      }),
    );
  };

  const awaitPersisted: Effect.Effect<void> =
    diskCache === undefined
      ? Effect.void
      : Effect.gen(function* () {
          while (persistFiber !== undefined || latestSnapshotsToPersist !== undefined) {
            const running = persistFiber;
            if (running !== undefined) {
              yield* Fiber.await(running);
            } else {
              yield* runPersistSnapshots();
            }
          }
        });
  const interruptPersists: Effect.Effect<void> = Effect.suspend(() => {
    const running = persistFiber;
    persistFiber = undefined;
    latestSnapshotsToPersist = undefined;
    return running !== undefined ? Fiber.interrupt(running) : Effect.void;
  });
  yield* Effect.addFinalizer((exit) => (Exit.isSuccess(exit) ? awaitPersisted : interruptPersists));

  const httpQuotaEtags = new Map<
    UsageLimitSourceId,
    {
      readonly url: string;
      readonly tokenFingerprint: string;
      readonly etag: string;
      readonly quotaAccounts: NonNullable<UsageLimitSourceSnapshot["quotaAccounts"]>;
    }
  >();

  const fingerprintToken = (token: string) =>
    token.length === 0
      ? Effect.succeed("")
      : digest
          .digest(Digest.sha256, new TextEncoder().encode(token))
          .pipe(Effect.map(Hex.encode), Effect.orDie);

  const readSource = Effect.fn("UsageLimitSources.readSource")(function* (
    id: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
    options?: { readonly fresh?: boolean },
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const url = URL.parse(config.url);
    const endpoint = sourceExpectedEndpoint(config);
    const base = {
      id,
      kind: config.kind,
      label: sourceLabel(id, config),
      ...(config.kind === "cliproxy" && url && /^https?:$/.test(url.protocol)
        ? { origin: url.origin }
        : {}),
      // A token or query can scope the dataset, and neither may reach clients, so only an
      // anonymous bare URL names a source that environments share. Its path is kept as is.
      ...(endpoint === undefined ? {} : { endpoint }),
      checkedAt,
    } as const;
    const managementKey = yield* readManagementKey(config);
    if (config.kind === "http") {
      if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
        httpQuotaEtags.delete(id);
        return { ...base, accounts: [], error: "Invalid HTTP quota source URL." };
      }
      if (typeof config.managementKey !== "string" && !managementKey) {
        httpQuotaEtags.delete(id);
        return { ...base, accounts: [], error: "Could not resolve the quota source token." };
      }
      const tokenFingerprint = yield* fingerprintToken(managementKey);
      const cached = httpQuotaEtags.get(id);
      const validCached =
        cached !== undefined &&
        cached.url === url.href &&
        cached.tokenFingerprint === tokenFingerprint
          ? cached
          : undefined;
      if (cached !== undefined && validCached === undefined) {
        httpQuotaEtags.delete(id);
      }
      let request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
      );
      if (managementKey) {
        request = request.pipe(
          HttpClientRequest.setHeader("Authorization", `Bearer ${managementKey}`),
        );
      }
      if (validCached !== undefined) {
        request = request.pipe(HttpClientRequest.setHeader("If-None-Match", validCached.etag));
      }
      const result = yield* http.execute(request).pipe(
        Effect.flatMap((response) => {
          const responseEtag = response.headers["etag"]?.trim() || undefined;
          if (response.status === 304 && validCached !== undefined) {
            if (responseEtag !== undefined && responseEtag !== validCached.etag) {
              httpQuotaEtags.set(id, { ...validCached, etag: responseEtag });
            }
            return Effect.succeed({
              accounts: validCached.quotaAccounts,
            });
          }
          return HttpClientResponse.filterStatusOk(response).pipe(
            Effect.flatMap(decodeHttpQuotaResponse),
            Effect.tap((decoded) =>
              Effect.sync(() => {
                if (responseEtag !== undefined) {
                  httpQuotaEtags.set(id, {
                    url: url.href,
                    tokenFingerprint,
                    etag: responseEtag,
                    quotaAccounts: decoded.accounts,
                  });
                } else {
                  httpQuotaEtags.delete(id);
                }
              }),
            ),
          );
        }),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout("10 seconds"),
        Effect.result,
      );
      if (result._tag === "Failure") {
        httpQuotaEtags.delete(id);
        return { ...base, accounts: [], error: "Could not read the HTTP quota source." };
      }
      return { ...base, accounts: [], quotaAccounts: result.success.accounts };
    }
    if (managementKey.length === 0) {
      return { ...base, accounts: [], error: missingManagementKey(config) };
    }
    const accounts = yield* api
      .readAccounts({ url: config.url, managementKey }, { fresh: options?.fresh === true })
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
  });

  const isSourceStillActive = (id: UsageLimitSourceId, config: UsageLimitSourceConfig): boolean => {
    const current = enabledConfigs.get(id);
    return current !== undefined && samePlainValue(current, config);
  };

  const commitSourceSnapshot = Effect.fn("UsageLimitSources.commitSourceSnapshot")(function* (
    id: UsageLimitSourceId,
    rawSnapshot: UsageLimitSourceSnapshot,
    options: {
      readonly preserveLastGood: boolean;
      readonly expectedConfig?: UsageLimitSourceConfig;
    },
  ) {
    const configForFingerprint = options.expectedConfig ?? enabledConfigs.get(id);
    const snapshotFingerprint =
      configForFingerprint !== undefined
        ? yield* configFingerprintFor(configForFingerprint)
        : undefined;
    const published = yield* Ref.modify(stateRef, (previous) => {
      if (
        options.expectedConfig !== undefined &&
        settingsInitialized &&
        !isSourceStillActive(id, options.expectedConfig)
      ) {
        return [null, previous];
      }
      if (options.expectedConfig === undefined && settingsInitialized && !enabledConfigs.has(id)) {
        return [null, previous];
      }
      const existing = previous.find((source) => source.id === id);
      const snapshot = options.preserveLastGood
        ? keepLastGoodSourceReading(existing, rawSnapshot)
        : rawSnapshot;
      if (snapshotFingerprint !== undefined) {
        snapshotFingerprints.set(snapshot, snapshotFingerprint);
      }
      const merged = orderSnapshots(
        [...previous.filter((source) => source.id !== id), snapshot],
        enabledOrder,
      );
      return samePlainValue(previous, merged) ? [null, previous] : [merged, merged];
    });
    if (published !== null) {
      yield* Queue.offer(resetWatcherWake, undefined);
      yield* PubSub.publish(changes, published);
      yield* schedulePersistSnapshots(published);
    }
  });

  // Serialize settings reconciliation separately from slow network reads; per-source locks
  // coordinate each hub's reads and reset-credit redemptions without blocking faster hubs.
  const settingsSyncLock = yield* Semaphore.make(1);
  const sourceLocks = new Map<UsageLimitSourceId, Semaphore.Semaphore>();
  const lockForSource = (id: UsageLimitSourceId): Semaphore.Semaphore => {
    let lock = sourceLocks.get(id);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      sourceLocks.set(id, lock);
    }
    return lock;
  };

  const refreshSources = Effect.fn("UsageLimitSources.refresh")(
    function* (automatic: boolean) {
      const entries = yield* settingsSyncLock.withPermits(1)(
        Effect.gen(function* () {
          const settings = yield* settingsService.getSettings.pipe(
            Effect.orElseSucceed((): ServerSettings | null => null),
          );
          const activeEntries = Object.entries(settings?.usageLimitSources ?? {}).flatMap(
            ([id, config]) => (config.enabled ? [[id as UsageLimitSourceId, config] as const] : []),
          );
          const nextEnabledConfigs = new Map(activeEntries);
          const nextOrder = activeEntries.map(([id]) => id);
          enabledOrder = nextOrder;
          enabledConfigs = nextEnabledConfigs;
          settingsInitialized = true;
          for (const cachedId of httpQuotaEtags.keys()) {
            if (!nextEnabledConfigs.has(cachedId)) {
              httpQuotaEtags.delete(cachedId);
            }
          }
          const pruned = yield* Ref.modify(stateRef, (previous) => {
            const filtered = orderSnapshots(
              previous.filter((source) => nextEnabledConfigs.has(source.id)),
              nextOrder,
            );
            return samePlainValue(previous, filtered) ? [null, previous] : [filtered, filtered];
          });
          if (pruned !== null) {
            yield* Queue.offer(resetWatcherWake, undefined);
            yield* PubSub.publish(changes, pruned);
            yield* schedulePersistSnapshots(pruned);
          }
          return activeEntries;
        }),
      );
      yield* Effect.forEach(
        entries,
        ([id, config]) =>
          lockForSource(id).withPermits(1)(
            Effect.gen(function* () {
              if (!isSourceStillActive(id, config)) return;
              const previous = yield* Ref.get(stateRef);
              const now = DateTime.toEpochMillis(yield* DateTime.now);
              const last =
                automatic && config.kind === "cliproxy"
                  ? previous.find((source) => source.id === id)
                  : undefined;
              // Leave expired-window retries to the dedicated watcher (with jitter + backoff)
              // so a persistently failing lent reading cannot defeat the 5-minute hub throttle.
              if (last && now - Date.parse(last.checkedAt) < HUB_AUTOMATIC_READ_INTERVAL_MS) {
                return;
              }
              const snapshot = yield* readSource(id, config, { fresh: !automatic });
              yield* commitSourceSnapshot(id, snapshot, {
                preserveLastGood: true,
                expectedConfig: config,
              });
            }),
          ),
        { concurrency: "unbounded", discard: true },
      );
    },
    Effect.ignoreCause({ log: true }),
  );
  const refresh = refreshSources(false);
  const automaticRefresh = refreshSources(true);

  // Shares this source's lock so a stale in-flight read cannot overwrite a redemption.
  const consumeResetCredit = Effect.fn("UsageLimitSources.consumeResetCredit")(function* (
    input: UsageLimitSourceConsumeResetCreditInput,
  ) {
    // Validate the source before allocating a per-source semaphore.
    const initialSettings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this detail
        () => new UsageLimitSourceError({ detail: "Could not read hub settings." }),
      ),
    );
    const initialConfig = initialSettings.usageLimitSources[input.sourceId];
    if (!initialConfig?.enabled || initialConfig.kind !== "cliproxy") {
      return yield* new UsageLimitSourceError({
        detail: "The usage limit source is missing or disabled.",
      });
    }
    return yield* lockForSource(input.sourceId).withPermits(1)(
      Effect.gen(function* () {
        const settings = yield* settingsService.getSettings.pipe(
          Effect.mapError(
            // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this detail
            () => new UsageLimitSourceError({ detail: "Could not read hub settings." }),
          ),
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
        const snapshot = yield* readSource(input.sourceId, config, { fresh: true });
        yield* commitSourceSnapshot(input.sourceId, snapshot, {
          preserveLastGood: false,
          expectedConfig: config,
        });
        return result;
      }),
    );
  });

  const emptyWatchedSettings = {
    usageLimitSources: {} as ServerSettings["usageLimitSources"],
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
        Effect.map(watchedUsageLimitSettings),
        Effect.orElseSucceed(() => emptyWatchedSettings),
      ),
    ),
    settingsChanges.pipe(Stream.map(watchedUsageLimitSettings)),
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
      Effect.flatMap((shouldRun) => (shouldRun ? automaticRefresh : Effect.void)),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(Effect.forkScoped);

  const expiredResetAttempts = new Map<
    UsageLimitSourceId,
    {
      readonly targetResetMs: number;
      readonly failures: number;
      readonly nextAttemptAtMs: number;
    }
  >();

  yield* Effect.forever(
    Effect.gen(function* () {
      yield* Queue.clear(resetWatcherWake);
      const snapshots = yield* Ref.get(stateRef);
      const activeSnapshotIds = new Set<UsageLimitSourceId>();
      let nextDue: {
        readonly id: UsageLimitSourceId;
        readonly targetResetMs: number;
        readonly dueAtMs: number;
      } | null = null;
      for (const source of snapshots) {
        activeSnapshotIds.add(source.id);
        const config = enabledConfigs.get(source.id);
        const targetResetMs = config !== undefined ? sourceNextPendingResetMs(source) : null;
        if (targetResetMs === null) {
          expiredResetAttempts.delete(source.id);
          continue;
        }
        const previousAttempt = expiredResetAttempts.get(source.id);
        let dueAtMs: number;
        if (previousAttempt !== undefined && previousAttempt.targetResetMs === targetResetMs) {
          dueAtMs = previousAttempt.nextAttemptAtMs;
        } else {
          expiredResetAttempts.delete(source.id);
          dueAtMs = targetResetMs + deterministicUsageResetJitterMs(source.id);
        }
        if (
          nextDue === null ||
          dueAtMs < nextDue.dueAtMs ||
          (dueAtMs === nextDue.dueAtMs && source.id < nextDue.id)
        ) {
          nextDue = { id: source.id, targetResetMs, dueAtMs };
        }
      }
      for (const trackedId of expiredResetAttempts.keys()) {
        if (!activeSnapshotIds.has(trackedId)) {
          expiredResetAttempts.delete(trackedId);
        }
      }

      if (nextDue === null) {
        yield* Queue.take(resetWatcherWake);
        return;
      }

      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const delayMs = Math.max(0, nextDue.dueAtMs - nowMs);
      if (delayMs > 0) {
        const elapsed = yield* Effect.raceFirst(
          Effect.sleep(Duration.millis(delayMs)).pipe(Effect.as(true)),
          Queue.take(resetWatcherWake).pipe(Effect.as(false)),
        );
        if (!elapsed) {
          return;
        }
      }

      const currentNowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const currentConfig = enabledConfigs.get(nextDue.id);
      const currentSnapshot = (yield* Ref.get(stateRef)).find((source) => source.id === nextDue.id);
      if (
        currentConfig === undefined ||
        currentSnapshot === undefined ||
        sourceNextPendingResetMs(currentSnapshot) !== nextDue.targetResetMs ||
        nextDue.targetResetMs > currentNowMs
      ) {
        return;
      }

      const shouldRun = yield* backgroundPolicy.shouldRunScopeWork({ type: "provider-status" });
      if (!shouldRun) {
        yield* Effect.raceFirst(
          Effect.sleep(Duration.millis(EXPIRED_RESET_INACTIVE_DEFER_MS)).pipe(Effect.asVoid),
          Queue.take(resetWatcherWake).pipe(Effect.asVoid),
        );
        return;
      }

      let ranRead = false;
      yield* lockForSource(nextDue.id).withPermits(1)(
        Effect.gen(function* () {
          if (!isSourceStillActive(nextDue.id, currentConfig)) return;
          const lockedSnapshot = (yield* Ref.get(stateRef)).find(
            (source) => source.id === nextDue.id,
          );
          if (
            lockedSnapshot === undefined ||
            sourceNextPendingResetMs(lockedSnapshot) !== nextDue.targetResetMs
          ) {
            return;
          }
          ranRead = true;
          const snapshot = yield* readSource(nextDue.id, currentConfig, { fresh: false });
          yield* commitSourceSnapshot(nextDue.id, snapshot, {
            preserveLastGood: true,
            expectedConfig: currentConfig,
          });
        }),
      );
      if (!ranRead) {
        return;
      }

      const afterNowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const afterSnapshot = (yield* Ref.get(stateRef)).find((source) => source.id === nextDue.id);
      const afterTarget =
        afterSnapshot !== undefined ? sourceNextPendingResetMs(afterSnapshot) : null;
      if (afterTarget === null || afterTarget > nextDue.targetResetMs) {
        expiredResetAttempts.delete(nextDue.id);
      } else {
        const previous = expiredResetAttempts.get(nextDue.id);
        const failures =
          (previous?.targetResetMs === nextDue.targetResetMs ? previous.failures : 0) + 1;
        const backoffMs = Math.min(
          EXPIRED_RESET_BACKOFF_MAX_MS,
          EXPIRED_RESET_BACKOFF_INITIAL_MS * 2 ** (failures - 1),
        );
        expiredResetAttempts.set(nextDue.id, {
          targetResetMs: nextDue.targetResetMs,
          failures,
          nextAttemptAtMs: afterNowMs + backoffMs,
        });
      }
    }).pipe(Effect.ignoreCause({ log: true })),
  ).pipe(Effect.forkScoped);

  yield* refresh.pipe(Effect.forkScoped);

  return {
    current: Ref.get(stateRef),
    consumeResetCredit,
    refresh,
    automaticRefresh,
    awaitPersisted,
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
