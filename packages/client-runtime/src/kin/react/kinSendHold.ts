// @effect-diagnostics globalTimers:off - One React timer for the composer, outside an Effect runtime.
import { useEffect, useState } from "react";

import { KIN_SEND_HOLD_MS } from "../kinLive.ts";
import { kinNowMs } from "../kinNow.ts";

/**
 * The `now` that `kinComposerAction` weighs `sentAt` (from `kinNowMs`) against. It is read once,
 * then again when the hold after a send ends, by one timeout cleared on unmount.
 */
export function useKinSendHoldNow(sentAt: number | null): number {
  const [now, setNow] = useState(kinNowMs);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one timer that ends the hold after a send, so Send turns into Stop
  useEffect(() => {
    if (sentAt === null) return;
    const ends = sentAt + KIN_SEND_HOLD_MS;
    if (ends <= kinNowMs()) return;
    // A timer may fire a millisecond early; the hold has ended by then either way.
    const timer = setTimeout(() => setNow(Math.max(kinNowMs(), ends)), ends - kinNowMs());
    return () => clearTimeout(timer);
  }, [sentAt]);
  return now;
}
