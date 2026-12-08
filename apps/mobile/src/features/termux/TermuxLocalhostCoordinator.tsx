import { useEffect, useRef } from "react";
import { AppState, Platform } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  savedConnectionsByIdAtom,
  useSavedRemoteConnections,
} from "../../state/use-remote-environment-registry";
import { getTermuxBridgeStatus } from "./nativeTermuxBridge";
import {
  ensureAndPairLocalTermuxServer,
  hasSavedLocalhostConnection,
} from "./termuxLocalServer";

/**
 * Automatically adds and pairs the on-device Termux T3 Code server (`http://127.0.0.1:3773`)
 * when the Termux bridge is available and authorized, without prompting for a QR code.
 */
export function TermuxLocalhostCoordinator() {
  const { isLoadingSavedConnection } = useSavedRemoteConnections();
  const attemptedWithPermissionRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes and auto-pairs the on-device Termux localhost server once catalog loads or after returning to foreground
  useEffect(() => {
    if (Platform.OS !== "android" || isLoadingSavedConnection) return;

    const tryAutoPair = () => {
      const savedConnectionsById = appAtomRegistry.get(savedConnectionsByIdAtom);
      if (hasSavedLocalhostConnection(savedConnectionsById)) {
        attemptedWithPermissionRef.current = true;
        return;
      }
      const status = getTermuxBridgeStatus();
      if (!status.supported || !status.installed || !status.hasRunCommandPermission) {
        return;
      }
      if (attemptedWithPermissionRef.current) return;
      attemptedWithPermissionRef.current = true;
      void ensureAndPairLocalTermuxServer({
        startIfNotRunning: true,
        savedConnectionsById,
      });
    };

    tryAutoPair();

    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        tryAutoPair();
      }
    });
    return () => {
      subscription.remove();
    };
  }, [isLoadingSavedConnection]);

  return null;
}
