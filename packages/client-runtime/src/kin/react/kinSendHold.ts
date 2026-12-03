import { useSyncExternalStore } from "react";

import { deadlineStore } from "../../clock.ts";
import { KIN_SEND_HOLD_MS } from "../kinLive.ts";
import { kinClockOffsetMs, kinNowMs } from "../kinNow.ts";

export function useKinSendHoldNow(sentAt: number | null): number {
  const ends = sentAt === null ? null : sentAt + KIN_SEND_HOLD_MS;
  const store = deadlineStore(ends === null ? null : ends - kinClockOffsetMs());
  const passed = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  // The composer only compares this value to the end of the hold.
  return sentAt === null ? kinNowMs() : sentAt + (passed ? KIN_SEND_HOLD_MS : 0);
}
