import { useGT, plural, part } from "gt-react";
import { memo } from "react";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";

function formatCompactDiffCount(value: number, decimal: Intl.NumberFormat): string {
  if (value < 1000) return String(value);
  if (value < 999_500) {
    const k = value / 1000;
    return `${k < 10 ? decimal.format(Math.round(value / 100) / 10) : Math.round(k)}k`;
  }
  if (value < 999_500_000) {
    const m = value / 1_000_000;
    return `${m < 10 ? decimal.format(Math.round(value / 100_000) / 10) : Math.round(m)}m`;
  }
  const b = value / 1_000_000_000;
  return `${b < 10 ? decimal.format(Math.round(value / 100_000_000) / 10) : Math.round(b)}b`;
}

export const DiffStatLabel = memo(function DiffStatLabel(props: {
  additions: number;
  deletions: number;
  className?: string;
  layout?: "aligned" | "inline";
}) {
  const { additions, deletions, className, layout = "aligned" } = props;
  const gt = useGT();
  const decimal = new Intl.NumberFormat(useFormattingLocale(), { maximumFractionDigits: 1 });
  return (
    <span
      role="group"
      aria-label={gt`${plural(
        { additions },
        { one: part`${{ additions }} addition`, other: part`${{ additions }} additions` },
      )}, ${plural(
        { deletions },
        { one: part`${{ deletions }} deletion`, other: part`${{ deletions }} deletions` },
      )}`}
      className={cn(
        layout === "inline"
          ? "inline-flex items-center gap-1 tabular-nums align-middle"
          : "inline-grid grid-cols-[4ch_4ch] gap-2 text-right tabular-nums align-middle",
        className,
      )}
    >
      <span aria-hidden="true" className="font-mono text-diff-addition-foreground">
        +{formatCompactDiffCount(additions, decimal)}
      </span>
      <span aria-hidden="true" className="font-mono text-diff-deletion-foreground">
        -{formatCompactDiffCount(deletions, decimal)}
      </span>
    </span>
  );
});
