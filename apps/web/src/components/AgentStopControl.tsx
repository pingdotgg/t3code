import { useGT } from "gt-react";
import { useEffect } from "react";

import { usePrimaryEnvironment, usePrimaryEnvironmentId } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { registerMenuAction } from "../shortcuts/dispatcher";
import { toastManager } from "./ui/toast";

/** The desktop's Stop Agents menu item and global shortcut, answered for this Mac's server. */
export function AgentStopControl() {
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const environment = usePrimaryEnvironment();
  const settings = environment?.serverConfig?.settings;
  const enabled =
    environment?.serverConfig?.environment.capabilities.computerUse === true &&
    settings !== undefined &&
    (settings.enableAgentComputerUse ||
      Object.values(settings.projectSettingsOverrides).some(
        (entry) => entry.enableAgentComputerUse === true,
      ));
  const stopAgents = useAtomCommand(serverEnvironment.stopAgents, {
    reportFailure: true,
  });
  const stoppedTitle = gt`Agents stopped`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Holds a system-wide shortcut in the desktop main process.
  useEffect(() => {
    const bridge = window.desktopBridge;
    if (bridge === undefined) return;
    void bridge.setAgentStopShortcut(enabled);
    return () => {
      void bridge.setAgentStopShortcut(false);
    };
  }, [enabled]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Answers a desktop menu action, an external event.
  useEffect(
    () =>
      registerMenuAction("stop-agents", () => {
        if (environmentId === null) return;
        void stopAgents({ environmentId, input: {} }).then(() =>
          toastManager.add({ type: "success", title: stoppedTitle }),
        );
      }),
    [environmentId, stopAgents, stoppedTitle],
  );

  return null;
}
