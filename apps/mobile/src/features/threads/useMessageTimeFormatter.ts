import { useAtomValue } from "@effect/atom-react";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import { mobilePreferencesAtom } from "../../state/preferences";
import { requireNativeModule } from "expo";
import { useEffect, useMemo, useState } from "react";
import { AppState, Platform } from "react-native";
import { createMessageTimeFormatter } from "@t3tools/shared/messageTimestamp";
import { useFormattingLocale } from "../../i18n/formattingLocale";

function systemUses24HourClock() {
  if (Platform.OS !== "android") return undefined;
  return requireNativeModule<{ is24HourFormat(): boolean }>("T3NativeControls").is24HourFormat();
}

const clockFormatOf = (preferences: Atom.Type<typeof mobilePreferencesAtom>): TimestampFormat =>
  (AsyncResult.isSuccess(preferences) ? preferences.value.timestampFormat : undefined) ?? "locale";

/** General's Time format, for labels that must follow it while they are on screen. */
export const useTimestampFormat = () => useAtomValue(mobilePreferencesAtom, clockFormatOf);

export function useMessageTimeFormatter() {
  const locale = useFormattingLocale();
  const clockFormat = useTimestampFormat();
  const [is24Hour, setIs24Hour] = useState(systemUses24HourClock);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refresh the native clock preference when Android returns to the foreground.
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") setIs24Hour(systemUses24HourClock());
    });
    return () => subscription.remove();
  }, []);
  const uses24Hour = clockFormat === "locale" ? is24Hour : clockFormat === "24-hour";
  return useMemo(() => createMessageTimeFormatter(uses24Hour, locale), [uses24Hour, locale]);
}
