import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { environmentCatalog } from "../../connection/catalog";
import { useAtomCommand } from "../../state/use-atom-command";
import { wakeThreadSandbox } from "../sandboxes/threadSandboxMenu";

export function useRetryEnvironment() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const retryNow = useAtomCommand(environmentCatalog.retryNow, "environment retry");
  const setEnabled = useAtomCommand(environmentCatalog.setEnabled, "environment toggle");

  return async (environmentId: EnvironmentId) => {
    // A retry does nothing while the environment is switched off.
    if (catalog.entries.get(environmentId)?.enabled === false) {
      return setEnabled({ environmentId, enabled: true });
    }
    // A sleeping sandbox answers no retry: its host wakes it, which also reconnects it.
    if (await wakeThreadSandbox(environmentId)) return;
    return retryNow(environmentId);
  };
}
