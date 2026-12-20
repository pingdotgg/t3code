import { RegistryContext, useAtomSet } from "@effect/atom-react";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import { providersWithLimits } from "@t3tools/shared/usageLimits";
import type { EnvironmentId, ServerProviderUsageLimits } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useContext, useEffect, useEffectEvent } from "react";

import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { sidebarAccounts } from "./sidebarUsage";
import { scheduleUsageRefresh } from "./usageSchedule";

const presentations = environmentPresentations.presentationsWithProvidersAtom;
const failedLimitsAtom = Atom.make(new Set<EnvironmentId>());

const targetsAtom = Atom.make((get) => {
  const targets = new Map<EnvironmentId, Map<string, number>>();
  for (const [id, presentation] of get(presentations)) {
    const config = presentation.serverConfig;
    if (!config || presentation.connection.phase !== "connected") continue;
    if (
      !config.providers.some((provider) => provider.enabled && provider.installed) &&
      !config.usageLimitSources?.length
    )
      continue;
    const resets = new Map<string, number>();
    targets.set(id, resets);
    const collectWindows = (
      key: string,
      windows: ServerProviderUsageLimits["windows"] | undefined,
    ) => {
      for (const window of windows ?? []) {
        if (!window.resetsAt) continue;
        const at = Date.parse(window.resetsAt);
        if (Number.isFinite(at)) resets.set(JSON.stringify([id, key, window.id, at]), at);
      }
    };
    const collect = (key: string, limits: ServerProviderUsageLimits | undefined) => {
      if (!limits || limits.unavailable || limits.needsUsageAccess) return;
      collectWindows(key, limits.windows);
    };
    for (const provider of providersWithLimits(config.providers)) {
      if (provider.auth.status !== "unauthenticated")
        collect(provider.instanceId, provider.usageLimits);
    }
    for (const source of config.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        collect(JSON.stringify([source.id, account.id, account.workspaceId]), account.usageLimits);
      }
      for (const account of source.quotaAccounts ?? []) {
        collectWindows(JSON.stringify([source.id, "quota", account.id]), account.windows);
      }
    }
  }
  return targets;
});

const collectedAtom = Atom.make((get) => {
  const snapshots = get(presentations);
  const hubs = new Map<ServerProviderUsageLimits["windows"], EnvironmentId>();
  for (const [id, presentation] of snapshots) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) hubs.set(account.usageLimits.windows, id);
      for (const account of source.quotaAccounts ?? []) hubs.set(account.windows, id);
    }
  }
  return sidebarAccounts(snapshots).map((entry) => {
    const environments = entry.account.environments.map((item) => item.environmentId);
    // A hub-only account has no native environment labels. The collector keeps the winning window array.
    const hub = hubs.get(entry.account.limits.windows);
    if (hub) environments.push(hub);
    return { entry, environments };
  });
});

export const sidebarAccountsAtom = Atom.make((get) => {
  const connected = get(targetsAtom);
  const failed = get(failedLimitsAtom);
  return get(collectedAtom).map(({ entry, environments }) => ({
    ...entry,
    connected: environments.some((id) => connected.has(id) && !failed.has(id)),
  }));
});

export function useRefreshLimits() {
  const registry = useContext(RegistryContext);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const setFailed = useAtomSet(failedLimitsAtom);
  return (environmentId: EnvironmentId, automatic: boolean) =>
    refreshUsageLimits(
      environmentId,
      async () => {
        const current = registry.get(presentations).get(environmentId);
        if (current?.connection.phase !== "connected" || !current.serverConfig) return;
        let failed = true;
        try {
          const result = await refreshProviders({
            environmentId,
            input: { limitsOnly: true, fresh: !automatic },
          });
          failed = result._tag === "Failure";
          return result;
        } finally {
          setFailed((previous) => {
            if (previous.has(environmentId) === failed) return previous;
            const next = new Set(previous);
            if (failed) next.add(environmentId);
            else next.delete(environmentId);
            return next;
          });
        }
      },
      automatic,
    );
}

export function UsageLimitsRefresh() {
  const registry = useContext(RegistryContext);
  const refresh = useRefreshLimits();
  const automatic = useEffectEvent(
    async (id: EnvironmentId) => (await refresh(id, true)) !== undefined,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one visible-window schedule survives drawer and route changes
  useEffect(() => {
    const schedule = scheduleUsageRefresh(() => registry.get(targetsAtom), automatic);
    const unsubscribe = registry.subscribe(targetsAtom, schedule.update);
    return () => {
      unsubscribe();
      schedule.dispose();
    };
  }, [registry]);
  return null;
}
