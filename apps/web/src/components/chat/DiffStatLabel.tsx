import { useGT } from "gt-react";
import { memo } from "react";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";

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

export const DiffStatLabel = memo(function DiffStatLabel(props: {
  additions: number;
  deletions: number;
  className?: string;
  layout?: "aligned" | "inline";
  /** For a diff's file header: a one-sided change shows only its own count. */
  hideZero?: boolean;
}) {
  const { additions, deletions, className, layout = "aligned", hideZero = false } = props;
  const gt = useGT();
  const decimal = compactDiffFormat(useFormattingLocale());
  return (
    <span
      role="group"
      aria-label={gt`${{ additions }} additions, ${{ deletions }} deletions`}
      className={cn(
        layout === "inline"
          ? "inline-flex items-center gap-1 tabular-nums align-middle"
          : "inline-grid grid-cols-[4ch_4ch] gap-2 text-right tabular-nums align-middle",
        className,
      )}
    >
      {hideZero && additions === 0 && deletions > 0 ? null : (
        <span aria-hidden="true" className="font-mono text-diff-addition-foreground">
          +{formatCompactDiffCount(additions, decimal)}
        </span>
      )}
      {hideZero && deletions === 0 && additions > 0 ? null : (
        <span aria-hidden="true" className="col-start-2 font-mono text-diff-deletion-foreground">
          -{formatCompactDiffCount(deletions, decimal)}
        </span>
      )}
    </span>
  );
});
