import { requireNativeModule } from "expo";
import { useEffect, useMemo, useState } from "react";
import { AppState, Platform } from "react-native";
import { createMessageTimeFormatter } from "@t3tools/shared/messageTimestamp";
import { useDeviceLocale } from "../../i18n/formattingLocale";

function systemUses24HourClock() {
  if (Platform.OS !== "android") return undefined;
  return requireNativeModule<{ is24HourFormat(): boolean }>("T3NativeControls").is24HourFormat();
}

/** Message times are numbers only, so they follow the device's formats, not T3's language. */
export function useMessageTimeFormatter() {
  const locale = useDeviceLocale();
  const [is24Hour, setIs24Hour] = useState(systemUses24HourClock);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refresh the native clock preference when Android returns to the foreground.
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") setIs24Hour(systemUses24HourClock());
    });
    return () => subscription.remove();
  }, []);
  return useMemo(() => createMessageTimeFormatter(is24Hour, locale), [is24Hour, locale]);
}
