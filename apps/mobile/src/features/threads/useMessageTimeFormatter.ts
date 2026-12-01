import { requireNativeModule } from "expo";
import { useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import { createMessageTimeFormatter } from "./messageTimestamp";

function systemUses24HourClock() {
  if (Platform.OS !== "android") return undefined;
  return requireNativeModule<{ is24HourFormat(): boolean }>("T3NativeControls").is24HourFormat();
}

// Building an Intl formatter and reading the clock setting cost tens of ms on Hermes, so every
// thread feed shares them instead of paying on each open. The setting is re-read on return.
let is24Hour: boolean | undefined | null = null;
const formatters = new Map<boolean | undefined, ReturnType<typeof createMessageTimeFormatter>>();
const listeners = new Set<() => void>();

function readClock() {
  if (is24Hour === null) is24Hour = systemUses24HourClock();
  return is24Hour;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

if (Platform.OS === "android") {
  AppState.addEventListener("change", (state) => {
    if (state !== "active" || is24Hour === null) return;
    const next = systemUses24HourClock();
    if (next === is24Hour) return;
    is24Hour = next;
    for (const listener of listeners) listener();
  });
}

function formatterFor(clock: boolean | undefined) {
  let formatter = formatters.get(clock);
  if (!formatter) {
    formatter = createMessageTimeFormatter(clock);
    formatters.set(clock, formatter);
  }
  return formatter;
}

export function useMessageTimeFormatter() {
  return formatterFor(useSyncExternalStore(subscribe, readClock));
}

/** Builds the feed's formatters ahead of time, so the first thread opened doesn't wait on them. */
export function prewarmMessageTimeFormatter() {
  // Yesterday's timestamp needs every formatter a feed row uses.
  formatterFor(readClock())(new Date(Date.now() - 86_400_000).toISOString());
}
