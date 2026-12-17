import { useGT } from "gt-react";
import { useState } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "~/lib/contextWindow";
import { cn } from "~/lib/utils";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ContextBreakdownPopup } from "./ContextBreakdownPopup";
import type { ContextCategory, FileReadCount } from "./contextBreakdown.logic";

/** Whole-percent figures, so a token tick that does not move the percent leaves the composer alone. */
export interface ComposerContextUsage {
  readonly percent: number;
  readonly usedTokens: number;
  readonly maxTokens: number;
  readonly costAmount: number | null;
  readonly costCurrency: string | null;
  readonly categories: readonly ContextCategory[] | null;
  readonly autoCompactThreshold: number | null;
  readonly fileReads: readonly FileReadCount[];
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
  const [open, setOpen] = useState(false);
  const { percent, costAmount, costCurrency } = usage;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip disabled={open}>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <button
                  type="button"
                  data-composer-context-chip
                  className={cn(
                    "inline-flex shrink-0 cursor-pointer items-center px-1 tabular-nums",
                    size === "xs" ? "text-xs" : "text-sm",
                    percent >= 80 ? "text-warning-foreground" : "text-muted-foreground",
                  )}
                />
              }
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
      <PopoverPopup side="top" align="end" padding="compact">
        <ContextBreakdownPopup
          usedTokens={usage.usedTokens}
          maxTokens={usage.maxTokens}
          categories={usage.categories}
          autoCompactThreshold={usage.autoCompactThreshold}
          fileReads={usage.fileReads}
        />
      </PopoverPopup>
    </Popover>
  );
}
