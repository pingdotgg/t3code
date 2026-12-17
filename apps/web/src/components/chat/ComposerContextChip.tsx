import type { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "~/lib/contextWindow";
import { cn } from "~/lib/utils";
import { serverEnvironment } from "../../state/server";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ContextBreakdownPopup, LIMIT_LEVEL_TEXT } from "./ContextBreakdownPopup";
import { bindingLimitWindow, limitLevel, planLimitWindows } from "./contextBreakdown.logic";

/** Primitives only, so a token tick that does not move the percent leaves the composer alone. */
export interface ComposerContextUsage {
  readonly percent: number;
  readonly usedTokens: number;
  readonly maxTokens: number;
  readonly costAmount: number | null;
  readonly costCurrency: string | null;
  readonly autoCompactThreshold: number | null;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly providerInstanceId: ProviderInstanceId | null;
}

function LimitRing({ usedPercent }: { usedPercent: number }) {
  const circumference = 2 * Math.PI * 6;
  return (
    <svg
      viewBox="0 0 16 16"
      className={cn("me-1 size-3.5 shrink-0 -rotate-90", LIMIT_LEVEL_TEXT[limitLevel(usedPercent)])}
      aria-hidden="true"
    >
      <circle
        cx="8"
        cy="8"
        r="6"
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.2}
        strokeWidth="2.2"
      />
      <circle
        cx="8"
        cy="8"
        r="6"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeDasharray={`${(Math.max(0, Math.min(100, usedPercent)) / 100) * circumference} ${circumference}`}
      />
    </svg>
  );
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
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const { percent, costAmount, costCurrency } = usage;
  // A number, so a provider refresh that leaves the binding limit alone does not re-render.
  const limitPercent = useAtomValue(
    serverEnvironment.providersValueAtom(usage.environmentId),
    (providers) => {
      const provider = providers?.find((entry) => entry.instanceId === usage.providerInstanceId);
      const window = bindingLimitWindow(planLimitWindows(provider));
      return window ? Math.round(window.usedPercent) : null;
    },
  );
  const limitLabel = useAtomValue(
    serverEnvironment.providersValueAtom(usage.environmentId),
    (providers) =>
      bindingLimitWindow(
        planLimitWindows(providers?.find((entry) => entry.instanceId === usage.providerInstanceId)),
      )?.label ?? null,
  );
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
                  aria-label={gt`Context: ${{ used: percent }}% used, open breakdown`}
                  className={cn(
                    "ms-1.5 inline-flex shrink-0 cursor-pointer items-center px-1 tabular-nums",
                    size === "xs" ? "text-xs" : "text-sm",
                    percent >= 80 ? "text-warning-foreground" : "text-muted-foreground",
                  )}
                />
              }
            />
          }
        >
          {limitPercent !== null ? <LimitRing usedPercent={limitPercent} /> : null}
          {gt`${{ percent }}%`}
        </TooltipTrigger>
        <TooltipPopup>
          <div className="flex flex-col">
            <span>{gt`Context: ${{ used: percent }}% used`}</span>
            <span className="text-muted-foreground">
              {gt`${{ used: formatContextWindowTokens(usage.usedTokens, locale) }} of ${{ max: formatContextWindowTokens(usage.maxTokens, locale) }} tokens`}
            </span>
            {limitPercent !== null ? (
              <span className="text-muted-foreground">
                {showUsed
                  ? gt`${{ label: limitLabel }}: ${{ used: limitPercent }}% used`
                  : gt`${{ label: limitLabel }}: ${{ remaining: 100 - limitPercent }}% left`}
              </span>
            ) : null}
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
          autoCompactThreshold={usage.autoCompactThreshold}
          environmentId={usage.environmentId}
          threadId={usage.threadId}
          workspaceRoot={usage.workspaceRoot}
          providerInstanceId={usage.providerInstanceId}
        />
      </PopoverPopup>
    </Popover>
  );
}
