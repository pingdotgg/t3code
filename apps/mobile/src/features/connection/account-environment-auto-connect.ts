import {
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { AppState } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { relayEnvironmentDiscovery } from "../../state/relay";
import {
  accountDiscoveryDue,
  accountEnvironmentsToConnect,
} from "./account-environment-auto-connect.logic";

/**
 * Registers every machine of the signed-in T3 Connect account that this phone
 * has not saved, unless the user removed it here. App-lifetime.
 */
export function installAccountEnvironmentAutoConnect(): () => void {
  let disposed = false;
  let lastRefreshAt: number | null = null;
  let lastAccountId: string | null = null;
  // Cleared with each discovery refresh, so a failed registration retries at that pace.
  let attempted = new Set<EnvironmentId>();

  const enabled = () => {
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    return (
      AsyncResult.isSuccess(preferences) &&
      preferences.value.autoConnectAccountEnvironments !== false
    );
  };

  const refreshDiscovery = (force: boolean) => {
    const session = appAtomRegistry.get(managedRelaySessionAtom);
    if (disposed || session === null || !enabled()) return;
    const now = Date.now();
    if (!force && !accountDiscoveryDue(lastRefreshAt, now)) return;
    lastRefreshAt = now;
    attempted = new Set();
    void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined, {
      reportFailure: false,
      background: true,
    });
  };

  const connectMissing = () => {
    if (disposed) return;
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    if (!AsyncResult.isSuccess(preferences)) return;
    const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
    const missing = accountEnvironmentsToConnect({
      enabled: preferences.value.autoConnectAccountEnvironments !== false,
      signedIn: appAtomRegistry.get(managedRelaySessionAtom) !== null,
      catalogReady: catalog.isReady,
      discovered: [
        ...appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom).environments.values(),
      ].map((entry) => entry.environment),
      catalogEnvironmentIds: new Set(catalog.entries.keys()),
      dismissedEnvironmentIds: new Set(preferences.value.dismissedAccountEnvironmentIds ?? []),
      inFlightEnvironmentIds: attempted,
    });
    for (const environment of missing) {
      attempted.add(environment.environmentId);
      void runAtomCommand(
        appAtomRegistry,
        environmentCatalog.register,
        new RelayConnectionRegistration({
          target: new RelayConnectionTarget({
            environmentId: environment.environmentId,
            label: environment.label,
          }),
        }),
        { reportFailure: false, background: true },
      );
    }
  };

  const onSessionOrPreferences = () => {
    const accountId = appAtomRegistry.get(managedRelaySessionAtom)?.accountId ?? null;
    const accountChanged = accountId !== lastAccountId;
    lastAccountId = accountId;
    refreshDiscovery(accountChanged);
    connectMissing();
  };

  const unsubscribers = [
    appAtomRegistry.subscribe(managedRelaySessionAtom, onSessionOrPreferences, { immediate: true }),
    appAtomRegistry.subscribe(mobilePreferencesAtom, onSessionOrPreferences, { immediate: true }),
    appAtomRegistry.subscribe(relayEnvironmentDiscovery.stateValueAtom, connectMissing),
    appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, connectMissing),
  ];
  const appState = AppState.addEventListener("change", (state) => {
    if (state === "active") refreshDiscovery(false);
  });
  return () => {
    disposed = true;
    appState.remove();
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
}
