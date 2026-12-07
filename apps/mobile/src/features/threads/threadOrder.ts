import * as ThreadOrder from "@t3tools/client-runtime/state/thread-order";

import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";

export {
  applyPendingThreadOrder,
  computeThreadMoveAvailability,
  createPendingThreadOrder,
  createThreadMovePlanner,
  reconcilePendingThreadOrder,
  threadDropLifecycle,
  threadOrderAfterMove,
  type OrderRow,
  type PendingThreadOrder,
  type ThreadDragSection,
  type ThreadMoveAvailability,
  type ThreadMoveDestination,
} from "@t3tools/client-runtime/state/thread-order";

export function threadDragAction(
  source: ThreadOrder.ThreadDragSection,
  destination: ThreadOrder.ThreadDragSection,
  resolve = m,
) {
  // Halo labels settling as "Mark done" and unsettling as "Reopen".
  if (destination === "settled" && source !== "settled")
    return resolve(msg({ context: "verb, thread action" })`Mark done`);
  if (
    source === "settled" &&
    destination !== "settled" &&
    destination !== "snoozed" &&
    destination !== "pinned"
  )
    return resolve(msg({ context: "verb, thread action" })`Reopen`);
  return ThreadOrder.threadDragAction(source, destination, resolve);
}
