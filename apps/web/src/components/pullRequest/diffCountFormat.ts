let cached: { locale: string | undefined; format: (count: number) => string } | undefined;

/** One formatter for every row of a list. Callers pass `useFormattingLocale()`. */
export function diffCountFormat(locale: string | undefined): (count: number) => string {
  if (cached !== undefined && cached.locale === locale) return cached.format;
  const { format } = new Intl.NumberFormat(locale);
  cached = { locale, format };
  return format;
}
