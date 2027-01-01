let cached: { locale: string | undefined; format: Intl.NumberFormat } | undefined;

/** Pass the app's formatting locale. Lists call this per row, so the formatter is kept until it changes. */
export function formatDiffCount(count: number, locale: string | undefined): string {
  if (cached === undefined || cached.locale !== locale) {
    cached = { locale, format: new Intl.NumberFormat(locale) };
  }
  return cached.format.format(count);
}
