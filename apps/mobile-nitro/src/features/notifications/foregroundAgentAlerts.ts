import { watchForegroundAgentAlerts } from "@t3tools/client-runtime/state/agent-alerts";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { agentNotificationOnScreen, openAppLink } from "../../navigation/rootNavigation.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { environmentCatalog, environmentShell } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { showToast } from "../../ui/uikit.ts";
import { pushRegistrationAtom, readNotificationPermission } from "./pushRegistration.ts";

export function installForegroundAgentAlerts() {
  let dismiss: (() => void) | undefined;
  const active = () => {
    const registration = appAtomRegistry.get(pushRegistrationAtom);
    return (
      currentAppState() === "active" &&
      registration.status === "registered" &&
      registration.withPushToken
    );
  };
  const alerts = watchForegroundAgentAlerts({
    registry: appAtomRegistry,
    catalog: environmentCatalog.catalogValueAtom,
    server: serverEnvironment,
    shell: environmentShell.stateValueAtom,
    hiddenThreadKeys: environmentThreadShells.hiddenThreadKeysAtom,
    delegatedUnderParent: environmentThreadShells.delegatedUnderParentAtom,
    active,
    hasPermission: async () => (await readNotificationPermission()) === "granted",
    onScreen: agentNotificationOnScreen,
    present: ({ environmentId, threadId, body }) => {
      dismiss = showToast({
        message: body,
        actionTitle: m(msg("Open thread")),
        onAction: () => openAppLink({ kind: "thread", environmentId, threadId }),
        onDismiss: () => {
          dismiss = undefined;
        },
      });
    },
  });
  const refresh = () => {
    if (!active()) dismiss?.();
    void alerts.refresh();
  };
  const stopRegistration = appAtomRegistry.subscribe(pushRegistrationAtom, refresh);
  const stopApp = onAppStateChange(refresh);
  refresh();
  return () => {
    stopApp();
    stopRegistration();
    alerts.dispose();
    dismiss?.();
  };
}
