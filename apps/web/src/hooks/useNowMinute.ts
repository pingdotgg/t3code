import { minuteTick } from "@t3tools/client-runtime/clock";
import { useSyncExternalStore } from "react";

const holdMinute = () => () => undefined;

export function useNowMinute(live = true): string {
  return useSyncExternalStore(
    live ? minuteTick.subscribe : holdMinute,
    minuteTick.getSnapshot,
    minuteTick.getSnapshot,
  );
}
