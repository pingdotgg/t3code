import { secondTick } from "@t3tools/client-runtime/clock";
import { useSyncExternalStore } from "react";

import { useOwnerWindow } from "../lib/ownerWindow";
import { visibleClock } from "../lib/visibleClock";

const subscribeNever = () => () => {};
const inactiveSnapshot = () => 0;

export function useNowSecond(enabled = true): number {
  const clock = visibleClock(secondTick, useOwnerWindow());
  return useSyncExternalStore(
    enabled ? clock.subscribe : subscribeNever,
    enabled ? clock.getSnapshot : inactiveSnapshot,
    enabled ? clock.getSnapshot : inactiveSnapshot,
  );
}
