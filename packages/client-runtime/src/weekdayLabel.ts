const formatters = new Map<string, Intl.DateTimeFormat>();

/** Abbreviated weekday name, 0 = Sunday. */
export function weekdayShortLabel(day: number, locale: string): string {
  let formatter = formatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
    formatters.set(locale, formatter);
  }
  // 2024-01-07 was a Sunday.
  return formatter.format(Date.UTC(2024, 0, 7 + day));
}
