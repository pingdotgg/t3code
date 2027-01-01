import { createMessageTimeFormatter } from "@t3tools/shared/messageTimestamp";
import { useSyncExternalStore } from "react";

import { onAppStateChange } from "./deviceSignals.ts";
import { t3Platform } from "./native.ts";

let current: { readonly is24Hour: boolean; readonly format: (iso: string) => string } | undefined;

function refresh() {
  const is24Hour = t3Platform().is24HourFormat();
  if (current?.is24Hour !== is24Hour) {
    current = { is24Hour, format: createMessageTimeFormatter(is24Hour) };
  }
  return current.format;
}

function subscribe(listener: () => void): () => void {
  return onAppStateChange((state) => {
    if (state !== "active") return;
    refresh();
    listener();
  });
}

/**
 * apps/mobile's message timestamp: time for today, with the day and month before that. Follows the
 * device's clock setting, read again when the app returns to the foreground.
 */
export function useMessageTimeFormatter(): (iso: string) => string {
  return useSyncExternalStore(subscribe, () => current?.format ?? refresh());
}
