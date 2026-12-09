import { useGT } from "gt-react";
import { useEffect } from "react";

import { usePrimaryEnvironmentId } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { registerMenuAction } from "../shortcuts/dispatcher";
import { toastManager } from "./ui/toast";

/** The desktop's Stop Agents menu item, answered for this Mac's server. */
export function AgentStopControl() {
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const stopAgents = useAtomCommand(serverEnvironment.stopAgents, {
    reportFailure: true,
  });
  const stoppedTitle = gt`Agents stopped`;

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
