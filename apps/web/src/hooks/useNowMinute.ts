import { minuteTick } from "@t3tools/client-runtime/clock";
import { useSyncExternalStore } from "react";

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_SNAPSHOT = () => "";

export function useNowMinute(enabled = true): string {
  return useSyncExternalStore(
    enabled ? minuteTick.subscribe : NOOP_SUBSCRIBE,
    enabled ? minuteTick.getSnapshot : EMPTY_SNAPSHOT,
    enabled ? minuteTick.getSnapshot : EMPTY_SNAPSHOT,
  );
}
