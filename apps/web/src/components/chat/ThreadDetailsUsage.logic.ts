import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  displayLimitWindows,
  hubRoutes,
  instanceHubs,
  sortUsageWindows,
  type LimitPoolWindow,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";

export type ThreadDetailsLimits =
  | { readonly kind: "instance"; readonly limits: ServerProviderUsageLimits }
  | { readonly kind: "pool"; readonly windows: readonly LimitPoolWindow[] };

type LimitPresentation =
  LimitPresentations extends ReadonlyMap<EnvironmentId, infer Value> ? Value : never;

// Fallback id when a caller omits an environment, so collectLimitAccounts still keys entries cleanly.
const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

function syncOwnLimits(
  provider: ServerProvider,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  environmentId: EnvironmentId | undefined,
  presentations: LimitPresentations | undefined,
): ServerProviderUsageLimits | undefined {
  if (
    !provider.enabled ||
    !provider.installed ||
    !isProviderAvailable(provider) ||
    !provider.usageLimits ||
    limitsNotice(provider.usageLimits) !== null
  ) {
    return undefined;
  }
  const ownEnvId = environmentId ?? CARD_ENVIRONMENT;
  // Insert own environment and provider first so collectLimitAccounts keeps `${ownEnvId}:${provider.instanceId}` as the merged key.
  const merged = new Map<EnvironmentId, LimitPresentation>([
    [
      ownEnvId,
      {
        entry: { target: { label: "" } },
        serverConfig: {
          providers: [provider, ...providers.filter((entry) => entry !== provider)],
          usageLimitSources: sources,
        },
      },
    ],
  ]);
  for (const [id, presentation] of presentations ?? []) {
    if (id !== ownEnvId) merged.set(id, presentation);
  }
  const synced = collectLimitAccounts(merged).find(
    (account) => account.key === `${ownEnvId}:${provider.instanceId}`,
  )?.limits;
  if (!synced) return undefined;
  const windows = sortUsageWindows(provider.driver, synced.windows);
  return windows === synced.windows ? synced : { ...synced, windows };
}

export function resolveThreadDetailsLimits(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  environmentId?: EnvironmentId,
  presentations?: LimitPresentations,
): ThreadDetailsLimits | null {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;
  const synced = syncOwnLimits(provider, providers, sources, environmentId, presentations);
  if (synced) return { kind: "instance", limits: synced };
  const report = collectProviderUsageLimits(provider.instanceId, providers, sources, now, model);
  // Only this instance's data: the report keeps one instance per login, and any other entry may be
  // a different login or workspace, so fall back to the instance's own snapshot.
  const fallbackOwn = provider.usageLimits;
  const fallbackWindows = fallbackOwn
    ? sortUsageWindows(provider.driver, fallbackOwn.windows)
    : undefined;
  const own =
    report?.accounts.find((entry) => entry.instanceId === provider.instanceId)?.limits ??
    (fallbackOwn && fallbackWindows !== fallbackOwn.windows
      ? { ...fallbackOwn, windows: fallbackWindows! }
      : fallbackOwn);
  if (!own) return null;
  const hubs = instanceHubs(provider, sources);
  if (limitsNotice(own) === null || hubs.length === 0) return { kind: "instance", limits: own };
  // An instance sent to a hub reads no limits of its own; its hub pools the accounts it spends.
  return hubPool(provider.driver, model, providers, hubs, now) ?? { kind: "instance", limits: own };
}

export function resolveThreadHttpQuotas(
  providerInstanceId: ProviderInstanceId | null,
  sources: UsageLimitSourceSnapshots,
) {
  if (providerInstanceId === null) return [];
  return sources.flatMap((source) =>
    source.kind === "http"
      ? (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === providerInstanceId
            ? account.windows.map((window) => ({
                key: JSON.stringify([source.id, account.id, window.id]),
                accountLabel: account.label,
                window,
              }))
            : [],
        )
      : [],
  );
}

export function nextPoolReset(window: LimitPoolWindow, now: number) {
  const pooled = window.members.length > 1;
  return (
    window.resets.find((reset) => reset.at > now && (!pooled || reset.restoresPercent > 0)) ?? null
  );
}

function hubPool(
  driver: ServerProvider["driver"],
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const routes = hubRoutes(sources, driver, model);
  const routed = sources.map((source) => ({
    ...source,
    accounts: source.accounts.filter(routes),
  }));
  const readable = routed
    .flatMap((source) => source.accounts)
    .filter((account) => limitsNotice(account.usageLimits) === null);
  if (readable.length === 0) return null;
  // A signed-in login joins the pool only as a fresher reading of an account the hub routes to.
  const signedIn = providers.filter((provider) =>
    readable.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
    ),
  );
  const presentations = new Map([
    [
      CARD_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routed },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  return pools.length > 0 ? { kind: "pool", windows: pools.flatMap(displayLimitWindows) } : null;
}

export function poolSources(window: Pick<LimitPoolWindow, "members">) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}
