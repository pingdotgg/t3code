const DIFF_COUNT_FORMAT = new Intl.NumberFormat();

export function formatDiffCount(count: number): string {
  return DIFF_COUNT_FORMAT.format(count);
}

let localized: { locale: string; format: (count: number) => string } | undefined;

/** `formatDiffCount` for a locale other than the host's. One formatter serves every row. */
export function diffCountFormat(locale: string | undefined): (count: number) => string {
  if (locale === undefined) return formatDiffCount;
  if (localized !== undefined && localized.locale === locale) return localized.format;
  const { format } = new Intl.NumberFormat(locale);
  localized = { locale, format };
  return format;
}
