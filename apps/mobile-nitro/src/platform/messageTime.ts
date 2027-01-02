import { createMessageTimeFormatter } from "@t3tools/shared/messageTimestamp";
import { useSyncExternalStore } from "react";

import { onAppStateChange } from "./deviceSignals.ts";
import { t3Platform } from "./native.ts";

let current: { readonly is24Hour: boolean; readonly format: (iso: string) => string } | undefined;
let stale = true;
let watching = false;
const listeners = new Set<() => void>();

function getSnapshot(): (iso: string) => string {
  if (current && !stale) return current.format;
  const is24Hour = t3Platform().is24HourFormat();
  stale = false;
  if (current?.is24Hour !== is24Hour) {
    current = { is24Hour, format: createMessageTimeFormatter(is24Hour) };
  }
  return current.format;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!watching) {
    watching = true;
    // Never removed: the clock can change while no message is mounted, and opening a thread
    // should not have to read it again to find out.
    onAppStateChange((state) => {
      if (state !== "active") return;
      stale = true;
      for (const each of listeners) each();
    });
  }
  return () => {
    listeners.delete(listener);
  };
}

/**
 * apps/mobile's message timestamp: time for today, with the day and month before that. Follows the
 * device's clock setting, read again when the app returns to the foreground.
 */
export function useMessageTimeFormatter(): (iso: string) => string {
  return useSyncExternalStore(subscribe, getSnapshot);
}
