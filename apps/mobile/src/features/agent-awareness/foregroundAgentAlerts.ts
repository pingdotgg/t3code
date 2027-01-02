import { watchForegroundAgentAlerts } from "@t3tools/client-runtime/state/agent-alerts";
import * as Effect from "effect/Effect";
import * as Notifications from "expo-notifications";
import { AppState, Platform } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";
import { agentNotificationOnScreen } from "./notificationNavigation";
import {
  agentAlertPermission,
  agentAwarenessNotificationsReady,
  subscribeAgentAwarenessRegistrationStatus,
} from "./remoteRegistration";

export function installForegroundAgentAlerts() {
  const alerts = watchForegroundAgentAlerts({
    registry: appAtomRegistry,
    catalog: environmentCatalog.catalogValueAtom,
    server: serverEnvironment,
    shell: environmentShell.stateValueAtom,
    hiddenThreadKeys: environmentThreadShells.hiddenThreadKeysAtom,
    delegatedUnderParent: environmentThreadShells.delegatedUnderParentAtom,
    active: () => AppState.currentState === "active" && agentAwarenessNotificationsReady(),
    hasPermission: async () => (await Effect.runPromise(agentAlertPermission)).alertsEnabled,
    onScreen: agentNotificationOnScreen,
    present: ({ title, body, deepLink }) => {
      // An immediate local banner goes through the same foreground handler and tap route as a push.
      void Notifications.scheduleNotificationAsync({
        content: { title, body, data: { deepLink } },
        trigger: Platform.OS === "android" ? { channelId: "agent-alerts" } : null,
      }).catch((error: unknown) => {
        console.warn("[notifications] failed to show agent alert", error);
      });
    },
  });
  const refresh = () => {
    void alerts.refresh();
  };
  const stopRegistration = subscribeAgentAwarenessRegistrationStatus(refresh);
  const subscription = AppState.addEventListener("change", refresh);
  refresh();
  return () => {
    subscription.remove();
    stopRegistration();
    alerts.dispose();
  };
}
