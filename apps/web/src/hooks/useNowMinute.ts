import { minuteTick } from "@t3tools/client-runtime/clock";
import { useSyncExternalStore } from "react";

const noopSubscribe = () => () => {};

export function useNowMinute(enabled = true): string {
  return useSyncExternalStore(
    enabled ? minuteTick.subscribe : noopSubscribe,
    minuteTick.getSnapshot,
    minuteTick.getSnapshot,
  );
}
