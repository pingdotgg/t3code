import { createPendingThreadOrderHold } from "@t3tools/client-runtime/state/thread-order-hold";

import { appAtomRegistry } from "./registry.ts";
import { environmentServerConfigsAtom } from "./threadList.ts";
import { environmentThreadShells } from "./threads.ts";

/** apps/mobile's pending thread order: a moved row keeps its new place while its save runs. */
export const { pendingThreadOrderAtom, getPendingThreadOrder, beginPendingThreadOrder } =
  createPendingThreadOrderHold({
    registry: appAtomRegistry,
    threadsAtom: environmentThreadShells.navigationThreadShellsAtom,
    serverConfigsAtom: environmentServerConfigsAtom,
    label: "nitro:pending-thread-order",
  });
