import {
  isProviderAvailable,
  type ModelSelection,
  type ProjectId,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  type AccountLoad,
  accountKey,
  antigravityQuotaPool,
  hasKnownRoom,
  hasRoomToMoveTo,
  isAccountLow,
  isAccountSpent,
  modelFamilyOf,
  providerSupportsModel,
  rankAccounts,
  resolveFallbackModelSelections,
  ROUTED_ACCOUNT_DRIVERS,
} from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import { readLocalAccountLoad } from "../environmentControl/accountLoad.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";

export interface AccountRequest {
  readonly projectId: ProjectId;
  readonly selection: ModelSelection;
  /** The thread's account; a selection of the same driver keeps it while it has usage left. */
  readonly current?: ProviderInstanceId | undefined;
  /**
   * What runs instead, routed the same way, when the routed selection is known to be spent and the
   * fallback is not: a delegated task's parent selection, so no child starts on a spent provider.
   */
  readonly fallback?: ModelSelection | undefined;
  /** Whether the settings' ordered fallback models may take over, before `fallback`. */
  readonly allowConfiguredFallbacks?: boolean | undefined;
  /** Model families no fallback may land on, such as the family a review checks. */
  readonly excludeModelFamilies?: ReadonlySet<string> | undefined;
}

type RoutingInput = AccountRequest & {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly now: number;
  readonly load?: AccountLoad;
  readonly spentUntil?: SpentAccounts;
};

/**
 * The selection a chat runs with. Picking accounts, a thread keeps its account until it is spent,
 * then moves to one with room; or until it is low, then moves only to one with clearly more room.
 * When every account is spent, the first usable fallback with room takes over, in order.
 */
export function routeSelection(input: RoutingInput): ModelSelection {
  const providers = withUsageLimitFailures(input.providers, input.spentUntil, input.now);
  const routed = routePrimary(input, providers);
  if (!isSelectionSpent(providers, routed, input.now)) return routed;
  for (const candidate of fallbackCandidates(input)) {
    const provider = providers.find((entry) => entry.instanceId === candidate.instanceId);
    if (
      provider === undefined ||
      input.excludeModelFamilies?.has(
        modelFamilyOf(provider.driver, resolveModelSlug(provider, candidate.model)),
      )
    )
      continue;
    const resolved = input.settings.autoPickProviderAccounts
      ? routeWithinDriver({ ...input, selection: candidate, current: undefined }, providers)
      : candidate;
    if (canUseSelection(providers, input.settings, input.projectId, resolved, input.now))
      return resolved;
  }
  return routed;
}

function routePrimary(input: RoutingInput, providers: ReadonlyArray<ServerProvider>) {
  return input.settings.autoPickProviderAccounts
    ? routeWithinDriver(input, providers)
    : input.selection;
}

/** Drivers of fallbacks whose readings are stale, when the request's own selection is spent. */
function staleFallbackDrivers(input: RoutingInput): ReadonlyArray<ServerProvider["driver"]> {
  const candidates = fallbackCandidates(input);
  if (candidates.length === 0) return [];
  const providers = withUsageLimitFailures(input.providers, input.spentUntil, input.now);
  if (!isSelectionSpent(providers, routePrimary(input, providers), input.now)) return [];
  const drivers = candidates.flatMap((candidate) => {
    const driver =
      (input.settings.autoPickProviderAccounts
        ? staleRoutedDriver(input.providers, candidate, input.now)
        : undefined) ?? staleSelectionDriver(input.providers, candidate, input.now);
    return driver === undefined ? [] : [driver];
  });
  return [...new Set(drivers)];
}

function fallbackCandidates(input: AccountRequest & { readonly settings: ServerSettings }) {
  return [
    ...(input.allowConfiguredFallbacks === true
      ? resolveFallbackModelSelections(input.settings)
      : []),
    ...(input.fallback === undefined ? [] : [input.fallback]),
  ];
}

function canUseSelection(
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings,
  projectId: ProjectId,
  selection: ModelSelection,
  now: number,
): boolean {
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  return (
    provider !== undefined &&
    provider.enabled &&
    isProviderAvailable(provider) &&
    provider.auth.status !== "unauthenticated" &&
    resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId) &&
    providerSupportsModel(provider, selection.model) &&
    !isSelectionSpent(providers, selection, now)
  );
}

function resolveModelSlug(provider: ServerProvider | undefined, model: string): string {
  return provider?.models.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
}

function isSelectionSpent(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
  now: number,
): boolean {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  return (
    provider !== undefined &&
    isAccountSpent(
      provider.driver,
      provider.usageLimits,
      now,
      resolveModelSlug(provider, selection.model),
    )
  );
}

function routeWithinDriver(
  input: RoutingInput,
  providers: ReadonlyArray<ServerProvider>,
): ModelSelection {
  const { selection } = input;
  const driverOf = (instanceId: ProviderInstanceId | undefined) =>
    providers.find((provider) => provider.instanceId === instanceId)?.driver;
  const driver = driverOf(selection.instanceId);
  if (driver === undefined || !ROUTED_ACCOUNT_DRIVERS.has(driver)) return selection;
  const pick = (instanceId: ProviderInstanceId) =>
    instanceId === selection.instanceId ? selection : { ...selection, instanceId };
  const supportsModel = (provider: ServerProvider) =>
    providerSupportsModel(provider, selection.model);
  const current = providers.find(
    (provider) => provider.instanceId === input.current && provider.driver === driver,
  );
  const currentModel = resolveModelSlug(current, selection.model);
  const currentSpent =
    current !== undefined && isAccountSpent(driver, current.usageLimits, input.now, currentModel);
  if (
    current !== undefined &&
    supportsModel(current) &&
    !currentSpent &&
    !isAccountLow(driver, current.usageLimits, input.now, currentModel)
  )
    return pick(current.instanceId);
  const accounts = providers.filter(
    (provider) =>
      provider.driver === driver &&
      provider.enabled &&
      isProviderAvailable(provider) &&
      provider.auth.status !== "unauthenticated" &&
      resolveProjectProviderInstanceEnabled(input.settings, input.projectId, provider.instanceId) &&
      supportsModel(provider),
  );
  const ranked = rankAccounts(
    accounts.map((provider) => ({
      instanceId: provider.instanceId,
      driver: provider.driver,
      email: provider.auth.email,
      usageLimits: provider.usageLimits,
      model: resolveModelSlug(provider, selection.model),
    })),
    input.now,
    selection.instanceId,
    input.load,
  );
  // An API key reports no usage but has room unless a usage-limit failure marked it spent.
  const canTake = (account: (typeof ranked)[number]) =>
    hasKnownRoom(driver, account.usageLimits, input.now, account.model) ||
    account.usageLimits?.unavailable?.reason === "unsupported";
  // A spent account moves to any account with room; a low one only to one with clearly more room.
  if (current !== undefined && supportsModel(current))
    return pick(
      (
        ranked.find((account) =>
          currentSpent
            ? canTake(account)
            : hasRoomToMoveTo(driver, account.usageLimits, input.now, account.model),
        ) ?? current
      ).instanceId,
    );
  const [best] = ranked;
  return best === undefined ? selection : pick(best.instanceId);
}

export interface SpentAccountWindow {
  readonly resetAt: number;
  readonly model?: string | undefined;
}

/** When each account (or Antigravity quota pool) a run failed on with a usage limit resets, in epoch ms. */
type SpentAccounts = ReadonlyMap<ProviderInstanceId, number | ReadonlyArray<SpentAccountWindow>>;

/**
 * The providers with every account a usage limit stopped, and every instance of its subscription,
 * reading spent until that limit resets. Antigravity failures scope to the failed model's quota
 * pool (`gemini-` vs `3p-`) so hitting one pool keeps the other pool's readings intact.
 */
function withUsageLimitFailures(
  providers: ReadonlyArray<ServerProvider>,
  spentUntil: SpentAccounts | undefined,
  now: number,
): ReadonlyArray<ServerProvider> {
  if (spentUntil === undefined || spentUntil.size === 0) return providers;
  const keyOf = (provider: ServerProvider) =>
    accountKey(provider.driver, provider.auth.email, provider.usageLimits) ?? provider.instanceId;
  const resetsByAccount = new Map<string, Map<string, number>>();
  for (const provider of providers) {
    const entry = spentUntil.get(provider.instanceId);
    if (entry === undefined) continue;
    const windows = typeof entry === "number" ? [{ resetAt: entry }] : entry;
    const key = keyOf(provider);
    for (const { resetAt, model } of windows) {
      if (resetAt <= now) continue;
      const pool =
        provider.driver === "antigravity" && model !== undefined
          ? (antigravityQuotaPool(resolveModelSlug(provider, model)) ?? "")
          : "";
      let byPool = resetsByAccount.get(key);
      if (byPool === undefined) {
        byPool = new Map();
        resetsByAccount.set(key, byPool);
      }
      byPool.set(pool, Math.max(byPool.get(pool) ?? 0, resetAt));
    }
  }
  const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
  return providers.map((provider) => {
    const byPool = resetsByAccount.get(keyOf(provider));
    if (byPool === undefined) return provider;
    const fingerprint = provider.usageLimits?.credentialFingerprint;
    const unpooledResetAt = byPool.get("");
    if (unpooledResetAt !== undefined) {
      return {
        ...provider,
        usageLimits: {
          checkedAt: iso(now),
          windows: [
            {
              id: "usage_limit",
              kind: "other",
              label: "Usage limit",
              usedPercent: 100,
              resetsAt: iso(unpooledResetAt),
            },
          ],
          ...(fingerprint === undefined ? {} : { credentialFingerprint: fingerprint }),
        },
      };
    }
    const syntheticWindows = [...byPool.entries()].map(([pool, resetAt]) => ({
      id: `${pool}-usage_limit`,
      kind: "other" as const,
      label: "Usage limit",
      usedPercent: 100,
      resetsAt: iso(resetAt),
    }));
    const hasRealLimits =
      provider.usageLimits !== undefined && provider.usageLimits.unavailable === undefined;
    return {
      ...provider,
      usageLimits: {
        checkedAt: hasRealLimits ? provider.usageLimits.checkedAt : iso(now),
        windows: [...(hasRealLimits ? provider.usageLimits.windows : []), ...syntheticWindows],
        ...(fingerprint === undefined ? {} : { credentialFingerprint: fingerprint }),
      },
    };
  });
}

function poolOf(provider: ServerProvider | undefined, model: string | null | undefined) {
  return provider?.driver === "antigravity" && model != null
    ? antigravityQuotaPool(resolveModelSlug(provider, model))
    : undefined;
}

/** Accounts this host's runs failed on with a usage limit that has not reset yet. */
export const readSpentAccounts = Effect.fn("accountRouting.readSpentAccounts")(
  function* (sql: SqlClient.SqlClient, providers: ReadonlyArray<ServerProvider>, now: number) {
    // A run requested after the failure that completed on the same quota pool means the limit lifted
    // early; without that the account would stay spent until the failure's reset.
    const failures = yield* sql<{
      readonly providerInstanceId: string;
      readonly model: string | null;
      readonly failedAt: string;
      readonly resetAt: string;
    }>`
      SELECT run.provider_instance_id AS "providerInstanceId",
        json_extract(run.payload_json, '$.modelSelection.model') AS "model",
        item.updated_at AS "failedAt",
        json_extract(item.payload_json, '$.failure.resetAt') AS "resetAt"
      FROM orchestration_v2_projection_turn_items item
      INNER JOIN orchestration_v2_projection_runs run ON run.run_id = item.run_id
      WHERE item.type = 'error' AND item.status = 'failed'
        AND json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
        AND julianday(json_extract(item.payload_json, '$.failure.resetAt'))
          > julianday(${DateTime.formatIso(DateTime.makeUnsafe(now))})
        AND run.provider_instance_id IS NOT NULL
    `;
    if (failures.length === 0)
      return new Map<ProviderInstanceId, ReadonlyArray<SpentAccountWindow>>();
    const instanceIds = [...new Set(failures.map((row) => row.providerInstanceId))];
    let earliestFailedAt = failures[0]!.failedAt;
    let earliestFailedMs = Date.parse(earliestFailedAt);
    for (const row of failures) {
      const ms = Date.parse(row.failedAt);
      if (Number.isFinite(ms) && (!Number.isFinite(earliestFailedMs) || ms < earliestFailedMs)) {
        earliestFailedMs = ms;
        earliestFailedAt = row.failedAt;
      }
    }
    const successes = yield* sql<{
      readonly providerInstanceId: string;
      readonly model: string | null;
      readonly requestedAt: string;
    }>`
      SELECT provider_instance_id AS "providerInstanceId",
        json_extract(payload_json, '$.modelSelection.model') AS "model",
        MAX(requested_at) AS "requestedAt"
      FROM orchestration_v2_projection_runs
      WHERE status = 'completed'
        AND provider_instance_id IN ${sql.in(instanceIds)}
        AND julianday(requested_at) > julianday(${earliestFailedAt})
      GROUP BY provider_instance_id, json_extract(payload_json, '$.modelSelection.model')
    `;
    const providerById = new Map(providers.map((provider) => [provider.instanceId, provider]));
    const latestSuccessByKey = new Map<string, number>();
    for (const row of successes) {
      const requestedMs = Date.parse(row.requestedAt);
      if (!Number.isFinite(requestedMs)) continue;
      const id = ProviderInstanceId.make(row.providerInstanceId);
      const pool = poolOf(providerById.get(id), row.model);
      const anyKey = `${id}:`;
      latestSuccessByKey.set(
        anyKey,
        Math.max(latestSuccessByKey.get(anyKey) ?? -Infinity, requestedMs),
      );
      if (pool !== undefined) {
        const poolKey = `${id}:${pool}`;
        latestSuccessByKey.set(
          poolKey,
          Math.max(latestSuccessByKey.get(poolKey) ?? -Infinity, requestedMs),
        );
      }
    }
    const result = new Map<ProviderInstanceId, Array<SpentAccountWindow>>();
    for (const row of failures) {
      const id = ProviderInstanceId.make(row.providerInstanceId);
      const pool = poolOf(providerById.get(id), row.model);
      const latestSuccessMs = latestSuccessByKey.get(`${id}:${pool ?? ""}`);
      const failedMs = Date.parse(row.failedAt);
      if (
        latestSuccessMs !== undefined &&
        Number.isFinite(failedMs) &&
        latestSuccessMs > failedMs
      ) {
        continue;
      }
      const list = result.get(id) ?? [];
      list.push({
        resetAt: Date.parse(row.resetAt),
        ...(row.model === null ? {} : { model: row.model }),
      });
      result.set(id, list);
    }
    return result;
  },
  Effect.catch((cause) =>
    Effect.as(
      Effect.logDebug("usage-limit failures unread for routing", { cause }),
      new Map<ProviderInstanceId, ReadonlyArray<SpentAccountWindow>>(),
    ),
  ),
);

const STALE_READING_MS = 15 * 60_000;
const REFRESH_SPACING_MS = 10 * 60_000;

/**
 * The routed driver of a selection whose accounts' usage readings are missing or older than
 * fifteen minutes. A host refreshes readings only while a client asks for provider status, so an
 * unattended host would otherwise route by readings from hours ago and send chats to accounts
 * that have since run out.
 */
export function staleRoutedDriver(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
  now: number,
): ServerProvider["driver"] | undefined {
  const driver = providers.find((provider) => provider.instanceId === selection.instanceId)?.driver;
  if (driver === undefined || !ROUTED_ACCOUNT_DRIVERS.has(driver)) return undefined;
  const stale = providers.some((provider) => {
    if (provider.driver !== driver || !provider.enabled) return false;
    const checkedAt = Date.parse(provider.usageLimits?.checkedAt ?? "");
    return !Number.isFinite(checkedAt) || now - checkedAt > STALE_READING_MS;
  });
  return stale ? driver : undefined;
}

/**
 * The driver of a selection whose own reading is older than fifteen minutes, for a request that
 * falls back when that account is spent. A driver outside the routed set refreshes only on demand,
 * so without this a reading taken before its limit hit would keep sending children to it.
 */
export function staleSelectionDriver(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
  now: number,
): ServerProvider["driver"] | undefined {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  const limits = provider?.usageLimits;
  if (
    provider === undefined ||
    limits === undefined ||
    limits.unavailable?.reason === "unsupported"
  )
    return undefined;
  const checkedAt = Date.parse(limits.checkedAt);
  return !Number.isFinite(checkedAt) || now - checkedAt > STALE_READING_MS
    ? provider.driver
    : undefined;
}

/**
 * Routes a chat's selection with this host's settings, provider readings and running sessions,
 * refreshing a driver's stale readings first at most every ten minutes. Without a provider
 * registry, as in narrow test layers, selections pass through unchanged.
 */
export const makeAccountRouting = Effect.gen(function* () {
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const settings = yield* Effect.serviceOption(ServerSettingsService.ServerSettingsService);
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const lastRefresh = yield* Ref.make(new Map<string, number>());
  return Effect.fn("accountRouting.route")(function* (request: AccountRequest) {
    if (Option.isNone(registry) || Option.isNone(settings)) return request.selection;
    const current = yield* settings.value.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return request.selection;
    const hasFallbacks = fallbackCandidates({ ...request, settings: current.value }).length > 0;
    if (!current.value.autoPickProviderAccounts && !hasFallbacks) return request.selection;
    const now = yield* Clock.currentTimeMillis;
    let providers = yield* registry.value.getProviders;
    const refreshIfStale = Effect.fnUntraced(function* (
      driver: ServerProvider["driver"] | undefined,
    ) {
      if (
        driver === undefined ||
        now - ((yield* Ref.get(lastRefresh)).get(driver) ?? 0) <= REFRESH_SPACING_MS
      )
        return;
      yield* Ref.update(lastRefresh, (map) => new Map(map).set(driver, now));
      const refreshed = yield* registry.value.refresh(driver).pipe(
        Effect.timeoutOption("20 seconds"),
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isSome(refreshed)) providers = refreshed.value;
    });
    yield* refreshIfStale(
      (current.value.autoPickProviderAccounts
        ? staleRoutedDriver(providers, request.selection, now)
        : undefined) ??
        (hasFallbacks ? staleSelectionDriver(providers, request.selection, now) : undefined),
    );
    const usage = Option.isSome(sql)
      ? {
          load: yield* readLocalAccountLoad(sql.value),
          spentUntil: yield* readSpentAccounts(sql.value, providers, now),
        }
      : {};
    const input = { ...request, settings: current.value, now, ...usage };
    for (const driver of staleFallbackDrivers({ ...input, providers })) {
      yield* refreshIfStale(driver);
    }
    return routeSelection({ ...input, providers });
  });
});
