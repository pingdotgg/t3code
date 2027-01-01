import { useMemo } from "react";
import { createMessageTimeFormatter } from "@t3tools/shared/messageTimestamp";
import { useDevice24HourClock } from "../../i18n/deviceClock";
import { useFormattingLocale } from "../../i18n/formattingLocale";

export function useMessageTimeFormatter() {
  const locale = useFormattingLocale();
  const is24Hour = useDevice24HourClock();
  return useMemo(() => createMessageTimeFormatter(is24Hour, locale), [is24Hour, locale]);
}
