import type { WrappedFamily } from "@t3tools/contracts";

export const count = (n: number, locale: string) => n.toLocaleString(locale);

export const percent = (share: number, locale: string) =>
  share.toLocaleString(locale, { style: "percent", maximumFractionDigits: 0 });

/** "3%", or "0.4%" for the rarest places. */
export const topPercent = (value: number, locale: string) =>
  (value / 100).toLocaleString(locale, {
    style: "percent",
    maximumFractionDigits: value < 1 ? 1 : 0,
    minimumFractionDigits: 0,
  });

const date = (day: string, locale: string, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(Date.parse(day));

export const longDay = (day: string, locale: string) =>
  date(day, locale, { month: "long", day: "numeric" });
export const shortDay = (day: string, locale: string) =>
  date(day, locale, { month: "short", day: "numeric" });
export const shortMonth = (day: string, locale: string) => date(day, locale, { month: "short" });
export const longMonth = (day: string, locale: string) => date(day, locale, { month: "long" });

export const FAMILY_NAME: Record<WrappedFamily, string> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  other: "",
};

/** "Opus 5.5" is "Opus" and "GPT-6.1 Sol" is "Sol", as people say them. */
export function nickname(name: string): string {
  const words = name.split(" ").filter((word) => !/\d/u.test(word));
  return words.at(-1) ?? name;
}
