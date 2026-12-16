import { useGT } from "gt-react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "~/lib/contextWindow";
import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** Whole-percent figures, so a token tick that does not move the percent leaves the composer alone. */
export interface ComposerContextUsage {
  readonly percent: number;
  readonly usedTokens: number;
  readonly maxTokens: number;
  readonly costAmount: number | null;
  readonly costCurrency: string | null;
}

export function ComposerContextChip({
  usage,
  size,
}: {
  usage: ComposerContextUsage;
  size: "sm" | "xs";
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const { percent, costAmount, costCurrency } = usage;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            data-composer-context-chip
            className={cn(
              "inline-flex shrink-0 items-center px-1 tabular-nums",
              size === "xs" ? "text-xs" : "text-sm",
              percent >= 80 ? "text-warning-foreground" : "text-muted-foreground",
            )}
          />
        }
      >
        {gt`${{ percent }}%`}
      </TooltipTrigger>
      <TooltipPopup>
        <div className="flex flex-col">
          <span>{gt`Context: ${{ used: percent }}% used`}</span>
          <span className="text-muted-foreground">
            {gt`${{ used: formatContextWindowTokens(usage.usedTokens, locale) }} of ${{ max: formatContextWindowTokens(usage.maxTokens, locale) }} tokens`}
          </span>
          {costAmount !== null && costCurrency !== null ? (
            <span className="text-muted-foreground">
              {gt`Cost: ${{ cost: `${costAmount.toFixed(2)} ${costCurrency}` }}`}
            </span>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
