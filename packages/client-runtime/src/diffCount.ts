let cached: { locale: string | undefined; formatter: Intl.NumberFormat } | undefined;

/** Formats with `locale`; without one, with the host's default locale. */
export function formatDiffCount(count: number, locale?: string): string {
  if (!cached || cached.locale !== locale) {
    cached = { locale, formatter: new Intl.NumberFormat(locale) };
  }
  return cached.formatter.format(count);
}
