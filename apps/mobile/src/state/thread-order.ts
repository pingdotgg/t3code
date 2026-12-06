import { useAtomValue } from "@effect/atom-react";
import { createPendingThreadOrderHold } from "@t3tools/client-runtime/state/thread-order-hold";
import { Atom } from "effect/reactivity";

import type { AppWindowId } from "../lib/appWindows";
import { appAtomRegistry } from "./atom-registry";
import { environmentServerConfigsAtom } from "./server";
import { steadyNavigationThreadShellsAtom } from "./threads";
import { queuedThreadKeysAtom } from "./use-thread-outbox";

/** The window presenting the arrangement sheet; every window mounts a host for it. */
export const threadArrangementWindowAtom = Atom.make<AppWindowId | null>(null).pipe(Atom.keepAlive);

export const threadDropBusyAtom = Atom.make(false).pipe(Atom.keepAlive);

export const { pendingThreadOrderAtom, getPendingThreadOrder, beginPendingThreadOrder } =
  createPendingThreadOrderHold({
    registry: appAtomRegistry,
    threadsAtom: steadyNavigationThreadShellsAtom,
    serverConfigsAtom: environmentServerConfigsAtom,
    queuedThreadKeysAtom,
    label: "mobile:pending-thread-order",
  });

export function usePendingThreadOrder() {
  return useAtomValue(pendingThreadOrderAtom);
}
