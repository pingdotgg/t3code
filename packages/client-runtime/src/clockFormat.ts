/** The hour cycle to add to a time's Intl options, from the phone's 24-hour clock setting. */
export function clockOptions(is24Hour: boolean): { hourCycle: "h12" | "h23" } {
  return { hourCycle: is24Hour ? "h23" : "h12" };
}

/** A medium date with a short time, on the phone's clock. */
export function formatMediumDateTime(
  date: Date,
  { is24Hour }: { readonly is24Hour: boolean },
): string {
  // Hermes ignores `hourCycle` beside `timeStyle`, so spell out the fields when the locale's own
  // clock differs from the phone's.
  const { hour12 } = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions();
  return date.toLocaleString(
    undefined,
    hour12 === !is24Hour
      ? { dateStyle: "medium", timeStyle: "short" }
      : {
          year: "numeric",
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
          ...clockOptions(is24Hour),
        },
  );
}
