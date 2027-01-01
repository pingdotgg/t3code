import { useMemo } from "react";
import { createMessageTimeFormatter } from "@t3tools/shared/messageTimestamp";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useSystemUses24HourClock } from "../../lib/systemClock";

export function useMessageTimeFormatter() {
  const locale = useFormattingLocale();
  const is24Hour = useSystemUses24HourClock();
  return useMemo(() => createMessageTimeFormatter(is24Hour, locale), [is24Hour, locale]);
}
