import { restoreRelaySession } from "../features/cloud/relaySessionRestore";
import { appAtomRegistry } from "../state/atom-registry";
import { shellCachesReadAtom } from "../state/shell";

let started = false;

/** Restores the relay session and starts saved environment connections before the UI modules evaluate. */
export function startLaunchConnections(): void {
  if (started) return;
  started = true;
  // Restore relay tokens before the registry starts so relay environments connect without Clerk.
  restoreRelaySession();
  // Kept mounted for app lifetime so cached environment shells and sockets start immediately.
  appAtomRegistry.mount(shellCachesReadAtom);
}
