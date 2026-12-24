import { secondTick } from "@t3tools/client-runtime/clock";
import { useSyncExternalStore } from "react";

import { useOwnerWindow } from "../lib/ownerWindow";
import { visibleClock } from "../lib/visibleClock";

export function useNowSecond(): number {
  const clock = visibleClock(secondTick, useOwnerWindow());
  return useSyncExternalStore(clock.subscribe, clock.getSnapshot, clock.getSnapshot);
}
