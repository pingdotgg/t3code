import { createPendingThreadOrderHold } from "@t3tools/client-runtime/state/thread-order-hold";
import { Atom } from "effect/reactivity";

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

/** True while a cross-section or reorder drop from the arrangement sheet is saving. */
export const threadDropBusyAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:thread-drop-busy"),
);
