import type { ComputerUseSnapshot, DesktopComputerUseBridge } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

export function getDesktopComputerUseBridge(): DesktopComputerUseBridge | null {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  if (
    !bridge?.computerUseGetState ||
    !bridge.onComputerUseStateChanged ||
    !bridge.computerUseSetEnabled ||
    !bridge.computerUseRefreshPermissions ||
    !bridge.computerUseOpenSystemPermissionSettings ||
    !bridge.computerUseListEligibleWindows ||
    !bridge.computerUseApproveRequest ||
    !bridge.computerUseDenyRequest ||
    !bridge.computerUseStop ||
    !bridge.computerUseMintExternalPairing ||
    !bridge.computerUseRevokeExternalSession
  ) {
    return null;
  }
  return bridge as DesktopComputerUseBridge;
}

function createSnapshotStore(bridge: DesktopComputerUseBridge) {
  let snapshot: ComputerUseSnapshot | null = null;
  let revision = 0;
  let disconnect: (() => void) | undefined;
  const listeners = new Set<() => void>();
  function publish(next: ComputerUseSnapshot) {
    revision++;
    snapshot = next;
    for (const listener of listeners) listener();
  }

  async function update(command: () => Promise<ComputerUseSnapshot>) {
    const startedAt = revision;
    const next = await command();
    // The event stream wins over a slower initial read or command reply.
    if (revision === startedAt && listeners.size > 0) publish(next);
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        disconnect = bridge.onComputerUseStateChanged(publish);
        void update(() => bridge.computerUseGetState()).catch(() => {});
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          disconnect?.();
          disconnect = undefined;
          snapshot = null;
          revision++;
        }
      };
    },
    update,
  };
}

const stores = new WeakMap<DesktopComputerUseBridge, ReturnType<typeof createSnapshotStore>>();

export function getComputerUseSnapshotStore(bridge: DesktopComputerUseBridge) {
  const existing = stores.get(bridge);
  if (existing) return existing;
  const store = createSnapshotStore(bridge);
  stores.set(bridge, store);
  return store;
}

const noSnapshot = () => null;
const noSubscription = () => () => {};

export function useDesktopComputerUseSnapshot(bridge: DesktopComputerUseBridge | null) {
  const store = bridge ? getComputerUseSnapshotStore(bridge) : null;
  return useSyncExternalStore(
    store?.subscribe ?? noSubscription,
    store?.getSnapshot ?? noSnapshot,
    noSnapshot,
  );
}
