import { requireNativeModule } from "expo";
import { useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { createMessageTimeFormatter } from "./messageTimestamp";

function systemUses24HourClock() {
  if (Platform.OS !== "android") return undefined;
  return requireNativeModule<{ is24HourFormat(): boolean }>("T3NativeControls").is24HourFormat();
}

// Building an Intl formatter and reading the clock setting cost tens of ms on Hermes, so every
// thread feed shares them instead of paying on each open. The setting is re-read on return.
let is24Hour: boolean | undefined | null = null;
const formatters = new Map<string, ReturnType<typeof createMessageTimeFormatter>>();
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

function formatterFor(clock: boolean | undefined, locale: string) {
  const key = `${String(clock)} ${locale}`;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = createMessageTimeFormatter(clock, locale);
    formatters.set(key, formatter);
  }
  return formatter;
}

export function useMessageTimeFormatter() {
  const locale = useFormattingLocale();
  return formatterFor(useSyncExternalStore(subscribe, readClock), locale);
}

/** Builds the feed's formatters ahead of time, so the first thread opened doesn't wait on them. */
export function prewarmMessageTimeFormatter(locale: string) {
  // Yesterday's timestamp needs every formatter a feed row uses.
  formatterFor(readClock(), locale)(new Date(Date.now() - 86_400_000).toISOString());
}
