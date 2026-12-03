import { AppState } from "react-native";

import { restoreRelaySession } from "../features/cloud/relaySessionRestore";
import {
  hydrateWorkspaceSelections,
  readLaunchLink,
} from "../features/layout/workspace/workspace-selection-store";
import { configureThreadRowHeightPersistence } from "../features/threads/thread-row-height-cache";
import {
  installBootSnapshotAppStateFlush,
  readBootSnapshotSync,
  updateBootSnapshot,
} from "../persistence/boot-snapshot";
import { appAtomRegistry } from "../state/atom-registry";
import { shellCachesReadAtom } from "../state/shell";
import { markPerfProbe } from "./app-state-wakeups";

let started = false;

/**
 * Starts boot snapshot hydration, relay session restore, early iPad active-thread open, launch
 * link lookup, and saved environment connections before the UI module graph evaluates.
 */
export function startLaunchConnections(): void {
  if (started) return;
  started = true;
  markPerfProbe("connections-start");
  installBootSnapshotAppStateFlush(AppState);
  // Warm SQLite + boot snapshot synchronously so Frame-0 consumers hit memory cache.
  readBootSnapshotSync();
  configureThreadRowHeightPersistence({
    read: () => readBootSnapshotSync()?.threadRowHeights ?? null,
    write: (snapshot) => updateBootSnapshot({ threadRowHeights: snapshot }),
  });
  // Restore relay tokens before the registry starts so relay environments connect without Clerk.
  restoreRelaySession();
  // Starts opening a saved iPad active thread synchronously for both sync and async URL paths.
  void hydrateWorkspaceSelections();
  void readLaunchLink().catch(() => undefined);
  // Kept mounted for app lifetime so cached environment shells and sockets start immediately.
  appAtomRegistry.mount(shellCachesReadAtom);
}
