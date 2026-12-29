import { useFormattingLocale } from "~/i18n/I18nProvider";

let compactFormat: { locale: string | undefined; format: Intl.NumberFormat } | undefined;
function compactDiffFormat(locale: string | undefined): Intl.NumberFormat {
  if (compactFormat === undefined || compactFormat.locale !== locale) {
    compactFormat = { locale, format: new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }) };
  }
  return compactFormat.format;
}

function formatCompactDiffCount(value: number, decimal: Intl.NumberFormat): string {
  if (value < 1000) return decimal.format(value);
  if (value < 999_500) {
    const k = value / 1000;
    return `${decimal.format(k < 10 ? Math.round(value / 100) / 10 : Math.round(k))}k`;
  }
  if (value < 999_500_000) {
    const m = value / 1_000_000;
    return `${decimal.format(m < 10 ? Math.round(value / 100_000) / 10 : Math.round(m))}m`;
  }
  const b = value / 1_000_000_000;
  return `${decimal.format(b < 10 ? Math.round(value / 100_000_000) / 10 : Math.round(b))}b`;
}

/**
 * Exact counts below 100,000, then the short form (123k, 2.3m). For rows that keep their totals
 * on one line beside a label, where a seven-digit count would run out of the row.
 */
export function useDiffTotalFormat(): (count: number) => string {
  const locale = useFormattingLocale();
  const exact = new Intl.NumberFormat(locale);
  const decimal = compactDiffFormat(locale);
  return (count) =>
    count < 100_000 ? exact.format(count) : formatCompactDiffCount(count, decimal);
}
