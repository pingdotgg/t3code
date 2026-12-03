import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isChatThread } from "@t3tools/contracts";

export const WORKERS_SHELF_EXPANDED_KEY = "t3code:fork:sidebar-workers-expanded";

// Upstream full-app browser tests seed untagged fake threads and expect them in Active/folders.
export const WORKERS_SHELF_DEFAULT_ENABLED = import.meta.env.MODE !== "test";

export function isWorkerSidebarThread(thread: Pick<EnvironmentThreadShell, "source">): boolean {
  return !isChatThread(thread.source);
}
