import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isChatThread } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

export const WORKERS_SHELF_EXPANDED_KEY = "t3code:fork:sidebar-workers-expanded";

// Upstream full-app browser tests seed untagged fake threads and expect them in Active/folders.
export function resolveWorkersShelfDefaultEnabled(mode: string): boolean {
  return mode !== "test";
}

export const WORKERS_SHELF_DEFAULT_ENABLED = resolveWorkersShelfDefaultEnabled(
  import.meta.env.MODE,
);

export function isWorkerSidebarThread(thread: Pick<EnvironmentThreadShell, "source">): boolean {
  return !isChatThread(thread.source);
}

export function isWorkersShelfThread(
  thread: Pick<EnvironmentThreadShell, "source">,
  workersShelfEnabled: boolean,
): boolean {
  return workersShelfEnabled && isWorkerSidebarThread(thread);
}

export function canDropSidebarThreadInActive(
  thread: Pick<EnvironmentThreadShell, "source"> | undefined,
  workersShelfEnabled: boolean,
): boolean {
  return !(workersShelfEnabled && thread !== undefined && isWorkerSidebarThread(thread));
}

export function useWorkersShelfExpanded() {
  return useLocalStorage(WORKERS_SHELF_EXPANDED_KEY, false, Schema.Boolean);
}
