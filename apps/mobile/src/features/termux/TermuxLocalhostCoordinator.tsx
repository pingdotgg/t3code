import { useEffect, useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  savedConnectionsByIdAtom,
  useSavedRemoteConnections,
} from "../../state/use-remote-environment-registry";
import { disarmTermuxServerLifecycle, getTermuxBridgeStatus } from "./nativeTermuxBridge";
import {
  ensureAndPairLocalTermuxServer,
  getTermuxAutoManageServerSnapshot,
  hydrateTermuxAutoManageServer,
  subscribeTermuxAutoManageServer,
} from "./termuxLocalServer";

/**
 * Manages the on-device Termux T3 Code server lifecycle on Android:
 * starts `t3 serve` in the background on app launch/resume, pairs or reconnects localhost,
 * and arms TermuxLifecycleService so the managed server stops cleanly when T3 Code is closed.
 */
export function TermuxLocalhostCoordinator() {
  const { isLoadingSavedConnection } = useSavedRemoteConnections();
  const autoManageEnabled = useSyncExternalStore(
    subscribeTermuxAutoManageServer,
    getTermuxAutoManageServerSnapshot,
    getTermuxAutoManageServerSnapshot,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads persisted Termux auto-manage setting and syncs server lifecycle with Android app startup and foreground transitions
  useEffect(() => {
    if (Platform.OS !== "android" || isLoadingSavedConnection) return;

    let cancelled = false;

    const ensureLocalServer = () => {
      if (cancelled) return;
      if (!getTermuxAutoManageServerSnapshot()) {
        disarmTermuxServerLifecycle();
        return;
      }
      const status = getTermuxBridgeStatus();
      if (!status.supported || !status.installed || !status.hasRunCommandPermission) {
        return;
      }
      void ensureAndPairLocalTermuxServer({
        startIfNotRunning: true,
        autoStopOnClose: true,
        savedConnectionsById: appAtomRegistry.get(savedConnectionsByIdAtom),
      });
    };

    void hydrateTermuxAutoManageServer().then(() => {
      ensureLocalServer();
    });

    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        ensureLocalServer();
      }
    });
    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, [autoManageEnabled, isLoadingSavedConnection]);

  return null;
}
