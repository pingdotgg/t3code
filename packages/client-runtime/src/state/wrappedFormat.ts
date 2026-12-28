export const count = (n: number, locale: string) => n.toLocaleString(locale);

export const percent = (share: number, locale: string) =>
  share.toLocaleString(locale, { style: "percent", maximumFractionDigits: 0 });

/** "8 hours" */
export const unit = (
  n: number,
  name: "minute" | "hour" | "day" | "week" | "month",
  locale: string,
) => n.toLocaleString(locale, { style: "unit", unit: name, unitDisplay: "long" });

/** "3%", or "0.4%" for the rarest places. */
export const topPercent = (value: number, locale: string) =>
  (value / 100).toLocaleString(locale, {
    style: "percent",
    maximumFractionDigits: value < 1 ? 1 : 0,
    minimumFractionDigits: 0,
  });

/** "93%", or "99.6%" for the rarest places. */
export const beatPercent = (top: number, locale: string) =>
  ((100 - top) / 100).toLocaleString(locale, {
    style: "percent",
    maximumFractionDigits: top < 1 ? 1 : 0,
    minimumFractionDigits: 0,
  });

export const dollars = (usd: number, locale: string) =>
  Math.round(usd).toLocaleString(locale, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  });

const date = (day: string | number, locale: string, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(
    typeof day === "string" ? Date.parse(day) : day,
  );

export const longDay = (day: string, locale: string) =>
  date(day, locale, { month: "long", day: "numeric" });
/** "December 14 – 19" */
export const longDays = (first: string, last: string, locale: string) =>
  new Intl.DateTimeFormat(locale, { month: "long", day: "numeric", timeZone: "UTC" }).formatRange(
    Date.parse(first),
    Date.parse(last),
  );
export const shortDay = (day: string | number, locale: string) =>
  date(day, locale, { month: "short", day: "numeric" });
export const shortMonth = (day: string, locale: string) => date(day, locale, { month: "short" });
export const longMonth = (day: string, locale: string) => date(day, locale, { month: "long" });

/** "Opus 5.5" is "Opus" and "GPT-6.1 Sol" is "Sol", as people say them. "Grok Build" stays. */
export function nickname(name: string): string {
  if (!/\d/u.test(name)) return name;
  const words = name.split(" ").filter((word) => !/\d/u.test(word));
  return words.at(-1) ?? name;
}

/** "3 PM" in English, the locale's own hour elsewhere. */
export function formatHourLabel(hr: number, locale: string): string {
  const n = ((hr % 24) + 24) % 24;
  if (!locale.startsWith("en")) {
    return new Intl.DateTimeFormat(locale, { timeZone: "UTC", hour: "numeric" }).format(
      n * 3_600_000,
    );
  }
  return `${n % 12 === 0 ? 12 : n % 12} ${n < 12 ? "AM" : "PM"}`;
}
