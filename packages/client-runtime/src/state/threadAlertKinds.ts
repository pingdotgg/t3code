import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentCatalogState } from "./connections.ts";

/** Keep the saved Chats filter during startup, then ignore removed or disabled environments. */
export function liveActivityEnvironmentId(
  saved: EnvironmentId | null | undefined,
  catalog: EnvironmentCatalogState,
): EnvironmentId | null {
  return saved && (!catalog.isReady || catalog.entries.get(saved)?.enabled) ? saved : null;
}

/** Which thread alerts a device raises. Only when needed keeps finished turns quiet; approvals, questions and failures still alert. */
export function resolveThreadAlertKinds(onlyWhenNeeded: boolean) {
  return {
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: !onlyWhenNeeded,
    notifyOnFailure: true,
  };
}
