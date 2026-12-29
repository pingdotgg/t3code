import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  hubRoutes,
  instanceHubs,
  resolveLatestAccountUsageLimits,
  type LimitPoolWindow,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";

export type ThreadDetailsLimits =
  | { readonly kind: "instance"; readonly limits: ServerProviderUsageLimits }
  | { readonly kind: "pool"; readonly windows: readonly LimitPoolWindow[] };

// collectLimitAccounts keys its input by environment; the card reads one, so any id serves.
const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

export function resolveThreadDetailsLimits(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  options?: {
    readonly environmentId?: EnvironmentId;
    readonly presentations?: LimitPresentations;
  },
): ThreadDetailsLimits | null {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;
  const environmentId = options?.environmentId ?? CARD_ENVIRONMENT;
  const existing = options?.presentations?.get(environmentId);
  const existingSources = existing?.serverConfig?.usageLimitSources;
  const presentations: LimitPresentations =
    options?.presentations &&
    existing?.serverConfig?.providers === providers &&
    (existingSources === sources || (existingSources === undefined && sources.length === 0))
      ? options.presentations
      : new Map([
          ...(options?.presentations ?? []),
          [
            environmentId,
            {
              entry: existing?.entry ?? { target: { label: "" } },
              serverConfig: { providers, usageLimitSources: sources },
            },
          ],
        ]);
  const own = resolveLatestAccountUsageLimits(environmentId, provider, presentations);
  if (!own) return null;
  const hubs = instanceHubs(provider, sources);
  if (limitsNotice(own) === null || hubs.length === 0) return { kind: "instance", limits: own };
  // An instance sent to a hub reads no limits of its own; its hub pools the accounts it spends.
  return (
    hubPool(provider.driver, model, environmentId, presentations, hubs, now) ?? {
      kind: "instance",
      limits: own,
    }
  );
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
  environmentId: EnvironmentId,
  presentations: LimitPresentations,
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
  const matchesReadable = (provider: ServerProvider) =>
    readable.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.trim().toLowerCase() === provider.auth.email?.trim().toLowerCase(),
    );
  // Keep each environment's id so identical instance ids across machines stay distinct pool members.
  const poolPresentations = new Map(
    [...presentations].flatMap(([envId, presentation]) => {
      const signedIn = (presentation.serverConfig?.providers ?? []).filter(matchesReadable);
      const usageLimitSources = envId === environmentId ? routed : [];
      if (signedIn.length === 0 && usageLimitSources.length === 0) return [];
      return [
        [
          envId,
          {
            entry: { target: { label: "" } },
            serverConfig: { providers: signedIn, usageLimitSources },
          },
        ] as const,
      ];
    }),
  );
  const pools = collectLimitPools(collectLimitAccounts(poolPresentations), now);
  return pools.length > 0 ? { kind: "pool", windows: pools.flatMap(displayLimitWindows) } : null;
}

export function poolSources(window: Pick<LimitPoolWindow, "members">) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}
