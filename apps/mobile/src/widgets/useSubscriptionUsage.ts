import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { isAppActive, subscribeAppState } from "../lib/appState";
import { appAtomRegistry } from "../state/atom-registry";
import { launchFreshAtom } from "../state/launch-fresh";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { environmentShell } from "../state/shell";
import { installGatedSubscriptionUsageRefresh } from "./subscriptionUsageWidgetGate";
import { subscriptionUsageWidgetPresence } from "./subscriptionUsageWidgetPresence";

// A shell that failed never goes live, and its environment still needs fresh quotas.
const shellSettledAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const shell = get(environmentShell.stateValueAtom(environmentId));
    return shell.status === "live" || Option.isSome(shell.error);
  }),
);

/**
 * Connected environments whose thread list has loaded. A refresh re-probes every provider on
 * the host and first asks it for this client's session, so on a cold start it waits until it cannot
 * compete with the thread lists of any environment.
 */
const refreshableEnvironmentsAtom = Atom.make((get) =>
  get(launchFreshAtom)
    ? [...get(environmentPresentations.presentationsAtom)]
        .filter(
          ([environmentId, presentation]) =>
            presentation.connection.phase === "connected" && get(shellSettledAtom(environmentId)),
        )
        .map(([environmentId]) => environmentId)
    : [],
);

/**
 * App-lifetime worker that keeps provider quotas fresh for the usage widget:
 * on resume, on every connection change, and on a fixed interval while active
 * and a SubscriptionUsage home-screen widget is installed.
 */
export function installSubscriptionUsageRefresh(): () => void {
  return installGatedSubscriptionUsageRefresh({
    isAppActive,
    isCatalogReady: () => appAtomRegistry.get(environmentCatalog.catalogValueAtom).isReady,
    getRefreshableEnvironments: () => appAtomRegistry.get(refreshableEnvironmentsAtom),
    refreshEnvironment: (environmentId: EnvironmentId) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.refreshProviders,
        { environmentId, input: { limitsOnly: true } },
        { label: serverEnvironment.refreshProviders.label, reportFailure: false },
      ),
    subscribeCatalog: (onChange) =>
      appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, onChange),
    subscribeEnvironments: (onChange) =>
      appAtomRegistry.subscribe(refreshableEnvironmentsAtom, onChange, { immediate: true }),
    subscribeAppState,
    widgetPresence: subscriptionUsageWidgetPresence,
  });
}
