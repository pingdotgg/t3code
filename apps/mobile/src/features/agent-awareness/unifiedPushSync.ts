import type { EnvironmentId } from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import * as Notifications from "expo-notifications";

import { environmentCatalog } from "../../connection/catalog";
import { loadOrCreateAgentAwarenessDeviceId } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import {
  addUnifiedPushListener,
  configureLocalPush,
  getUnifiedPushEndpoint,
  registerUnifiedPush,
  supportsUnifiedPush,
  unifiedPushInstances,
  unregisterUnifiedPush,
  type UnifiedPushEndpoint,
} from "./androidNotifications";
import { planUnifiedPushSync } from "./unifiedPushPlan";

export interface UnifiedPushStatus {
  readonly registeredEnvironmentCount: number;
  readonly distributorMissing: boolean;
}

let status: UnifiedPushStatus = { registeredEnvironmentCount: 0, distributorMissing: false };
const statusListeners = new Set<() => void>();
const registeredEnvironments = new Set<string>();

function publishStatus(distributorMissing = status.distributorMissing): void {
  status = { registeredEnvironmentCount: registeredEnvironments.size, distributorMissing };
  for (const listener of statusListeners) listener();
}

export function getUnifiedPushStatus(): UnifiedPushStatus {
  return status;
}

export function subscribeUnifiedPushStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

/** Registers this device with every connected T3 server while the Android UnifiedPush setting is on. */
export function installUnifiedPushSync(): () => void {
  if (!supportsUnifiedPush()) return () => {};
  let handled: ReadonlySet<string> = new Set();
  let lastOngoing: boolean | null = null;
  let disposed = false;
  // Serial: the distributor picker keeps a single pending callback.
  let queue = Promise.resolve();
  const enqueue = (work: () => Promise<void>) => {
    queue = queue
      .then(() => (disposed ? undefined : work()))
      .catch((error: unknown) => {
        if (__DEV__) console.warn("[unified-push] sync failed", error);
      });
  };

  const readPreferences = () => {
    const result = appAtomRegistry.get(mobilePreferencesAtom);
    return AsyncResult.isSuccess(result) ? result.value : null;
  };
  const sendRegistration = async (environmentId: EnvironmentId, endpoint: UnifiedPushEndpoint) => {
    const [deviceId, permission] = await Promise.all([
      loadOrCreateAgentAwarenessDeviceId(),
      Notifications.getPermissionsAsync(),
    ]);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.registerUnifiedPush,
      {
        environmentId,
        input: {
          deviceId,
          endpoint: endpoint.endpoint,
          p256dh: endpoint.p256dh,
          auth: endpoint.auth,
          preferences: {
            liveActivitiesEnabled:
              readPreferences()?.liveActivitiesEnabled !== false && permission.granted,
            notificationsEnabled: permission.granted,
            notifyOnApproval: true,
            notifyOnInput: true,
            notifyOnCompletion: true,
            notifyOnFailure: true,
          },
        },
      },
      // Older servers lack this method; the status row shows what registered.
      { reportFailure: false },
    );
    if (AsyncResult.isSuccess(result)) registeredEnvironments.add(environmentId);
    else registeredEnvironments.delete(environmentId);
    publishStatus();
  };

  const unregisterServer = async (environmentId: EnvironmentId) => {
    const deviceId = await loadOrCreateAgentAwarenessDeviceId();
    await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.unregisterUnifiedPush,
      { environmentId, input: { deviceId } },
      { reportFailure: false },
    );
    registeredEnvironments.delete(environmentId);
  };

  const reconcile = () =>
    enqueue(async () => {
      const preferences = readPreferences();
      if (preferences === null) return;
      const enabled = preferences.unifiedPushEnabled === true;
      const ongoing = preferences.liveActivitiesEnabled !== false;
      configureLocalPush(ongoing, enabled);
      // The servers' copy of the preferences changes with it, so register again.
      if (lastOngoing !== null && lastOngoing !== ongoing) handled = new Set();
      lastOngoing = ongoing;
      const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
      const plan = planUnifiedPushSync({
        enabled,
        catalogReady: catalog.isReady,
        savedEnvironmentIds: [...catalog.entries.keys()],
        connectedEnvironmentIds: appAtomRegistry.get(connectedEnvironmentIdsAtom),
        handled,
        nativeInstances: unifiedPushInstances(),
      });
      handled = plan.handled;
      for (const environmentId of plan.unregisterServers) await unregisterServer(environmentId);
      for (const instance of plan.unregisterNative) unregisterUnifiedPush(instance);
      for (const environmentId of plan.register) {
        // The stored endpoint reaches the server now; the distributor confirms it or sends a new one.
        const endpoint = getUnifiedPushEndpoint(environmentId);
        if (endpoint) await sendRegistration(environmentId, endpoint);
        publishStatus(!(await registerUnifiedPush(environmentId)));
      }
      if (!enabled) {
        registeredEnvironments.clear();
        publishStatus(false);
      }
    });

  const subscriptions = [
    addUnifiedPushListener("onUnifiedPushEndpoint", ({ instance, ...endpoint }) =>
      enqueue(async () => {
        const environmentId = appAtomRegistry
          .get(connectedEnvironmentIdsAtom)
          .find((id) => id === instance);
        // A disconnected environment gets the stored endpoint when it reconnects.
        if (readPreferences()?.unifiedPushEnabled === true && environmentId) {
          await sendRegistration(environmentId, endpoint);
        }
      }),
    ),
    addUnifiedPushListener("onUnifiedPushUnregistered", ({ instance }) =>
      enqueue(async () => {
        const environmentId = appAtomRegistry
          .get(connectedEnvironmentIdsAtom)
          .find((id) => id === instance);
        if (environmentId) await unregisterServer(environmentId);
        publishStatus();
      }),
    ),
    addUnifiedPushListener("onUnifiedPushRegistrationFailed", ({ instance, reason }) => {
      if (__DEV__) console.warn("[unified-push] registration failed", { instance, reason });
    }),
  ];
  const unsubscribes = [
    appAtomRegistry.subscribe(mobilePreferencesAtom, reconcile, { immediate: true }),
    appAtomRegistry.subscribe(connectedEnvironmentIdsAtom, reconcile),
    appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, reconcile),
  ];
  return () => {
    disposed = true;
    for (const subscription of subscriptions) subscription?.remove();
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
