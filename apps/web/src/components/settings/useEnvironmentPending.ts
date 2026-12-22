import { useState } from "react";

import type { useEnvironment } from "../../state/environments";
import { useEnvironmentSessionPending } from "../../state/session";
import { isServerConfigPending } from "@t3tools/client-runtime/state/shared-settings";

/**
 * True until an environment's config and permissions first arrive, so a page can wait and draw
 * once. A later reconnect does not make it true again: that would drop unsaved edits.
 */
export function useEnvironmentPending(environment: ReturnType<typeof useEnvironment>): boolean {
  const environmentId = environment?.environmentId ?? null;
  const sessionPending = useEnvironmentSessionPending(environmentId);
  const [arrivedFor, setArrivedFor] = useState<typeof environmentId>(null);
  if (environment === null || arrivedFor === environmentId) return false;
  const connected = environment.connection.phase === "connected";
  if (connected && environment.serverConfig !== null && !sessionPending) {
    setArrivedFor(environmentId);
    return false;
  }
  return isServerConfigPending(environment) || (connected && sessionPending);
}
