import { requireNativeModule } from "expo";
import { useEffect, useMemo, useState } from "react";
import { AppState, Platform } from "react-native";
import { createMessageTimeFormatter } from "@t3tools/shared/messageTimestamp";
import { useFormattingLocale } from "../../i18n/formattingLocale";

function systemUses24HourClock() {
  if (Platform.OS !== "android") return undefined;
  return (
    requireNativeModule<{ is24HourFormat?(): boolean }>("T3NativeControls").is24HourFormat?.() ??
    undefined
  );
}

function systemNumericDatePattern() {
  if (Platform.OS !== "ios") return undefined;
  return (
    requireNativeModule<{ numericDatePattern?(): string | null }>(
      "T3NativeControls",
    ).numericDatePattern?.() ?? undefined
  );
}

// Read once, then again only when the app returns to the foreground, so opening a thread reuses it.
// An app-lifetime listener invalidates the cache, so a change made while no thread was mounted is not missed.
let datePattern: { readonly value: string | undefined } | undefined;
AppState.addEventListener("change", (state) => {
  if (state === "active") datePattern = undefined;
});
function readDatePattern(refresh: boolean) {
  if (!datePattern || refresh) datePattern = { value: systemNumericDatePattern() };
  return datePattern.value;
}

export function useMessageTimeFormatter() {
  const locale = useFormattingLocale();
  const [is24Hour, setIs24Hour] = useState(systemUses24HourClock);
  const [numericDatePattern, setNumericDatePattern] = useState(() => readDatePattern(false));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refresh the native clock and date preferences when the app returns to the foreground.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      setIs24Hour(systemUses24HourClock());
      setNumericDatePattern(readDatePattern(true));
    });
    return () => subscription.remove();
  }, []);
  return useMemo(
    () => createMessageTimeFormatter(is24Hour, locale, numericDatePattern),
    [is24Hour, locale, numericDatePattern],
  );
}
