import { threadUsageRuns } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import type { OrchestrationV2DelegatedTaskUsage } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Table, TableBody, TableCell, TableRow } from "../ui/table";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_CHEVRON_CLASS } from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

type Tokens = OrchestrationV2DelegatedTaskUsage["tokens"];
type Reading = OrchestrationV2DelegatedTaskUsage["subscription"]["windows"][number];

function QuotaReading({ reading }: { readonly reading: Reading }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const {
    beforeUsedPercent: before,
    afterUsedPercent: after,
    observedDeltaPercentagePoints: delta,
  } = reading;
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 10 });
  const value = after ?? before;
  const status =
    reading.status === "reset"
      ? gt`reset`
      : reading.status === "stale"
        ? gt`stale`
        : gt`unavailable`;
  return (
    <div className="flex flex-wrap justify-between gap-x-2 py-1">
      <span className="min-w-0 break-words">{reading.label}</span>
      <span className="ms-auto text-end tabular-nums">
        {reading.status === "available" && delta !== null && before !== null && after !== null
          ? gt`${{ before: format.format(before) }}% → ${{ after: format.format(after) }}% (${{ delta: (delta >= 0 ? "+" : "") + format.format(delta) }} pp)`
          : value === null
            ? status
            : gt`${{ percent: format.format(value) }}% (${{ status }})`}
      </span>
    </div>
  );
}

function RunQuota({ run }: { readonly run: ReturnType<typeof threadUsageRuns>[number] }) {
  const gt = useGT();
  const subscription = run.usage?.subscription;
  const shared = subscription?.sharedThreadCount ?? 0;
  return (
    <div className="px-2.5 py-1 text-xs text-foreground/90">
      <div className="flex justify-between gap-2 font-medium">
        <Tooltip>
          <TooltipTrigger render={<span />}>{gt`Account quota`}</TooltipTrigger>
          <TooltipPopup>{gt`Observed account change. Other activity on this account can affect the reading.`}</TooltipPopup>
        </Tooltip>
        <span>{gt`Run ${{ number: run.ordinal }}`}</span>
      </div>
      {subscription?.windows.length ? (
        subscription.windows.map((reading) => <QuotaReading key={reading.id} reading={reading} />)
      ) : (
        <div className="py-1">{gt`Unavailable`}</div>
      )}
      {shared > 0 && (
        <div className="py-0.5">
          {shared === 1
            ? gt`Shared with 1 other thread`
            : gt`Shared with ${{ shared }} other threads`}
        </div>
      )}
    </div>
  );
}

function Chevron() {
  return (
    <ChevronDownIcon
      aria-hidden
      className={cn(
        THREAD_DETAILS_PANEL_CHEVRON_CLASS,
        "-rotate-90 group-aria-expanded/usage:rotate-0",
      )}
    />
  );
}

export function ThreadDetailsThreadUsage({
  threadTokens: tokens,
  runs,
}: {
  readonly threadTokens: Tokens;
  readonly runs: Parameters<typeof threadUsageRuns>[0];
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [latest, ...earlier] = threadUsageRuns(runs);
  const rows = [
    [gt`Input`, tokens.inputTokens],
    [gt`Cached`, tokens.cachedInputTokens],
    [gt`Cache creation`, tokens.cacheCreationTokens],
    [gt`Output`, tokens.outputTokens],
    [gt`Reasoning`, tokens.reasoningTokens],
  ] as const;
  const total = tokens.totalTokens.toLocaleString(locale);
  return (
    <ThreadDetailsSection headingId="thread-details-thread-usage-heading" title={gt`Thread usage`}>
      {tokens.status === "unavailable" ? (
        <div className="px-2.5 py-1 text-xs">{gt`Tokens unavailable`}</div>
      ) : (
        <Collapsible>
          <CollapsibleTrigger render={<ThreadDetailsControl multiline />} className="group/usage">
            {gt`Tokens`}
            <span className="ms-auto min-w-0 text-end whitespace-normal tabular-nums">
              {tokens.status === "partial" ? gt`${{ total }} (partial)` : total}
            </span>
            <Chevron />
          </CollapsibleTrigger>
          <CollapsiblePanel data-thread-details-usage-list>
            <Table aria-label={gt`Token breakdown`}>
              <TableBody>
                {rows.map(([label, count]) => (
                  <TableRow key={label}>
                    <TableCell>{label}</TableCell>
                    <TableCell className="text-end">{count.toLocaleString(locale)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CollapsiblePanel>
        </Collapsible>
      )}
      {latest && <RunQuota run={latest} />}
      {earlier.length > 0 && (
        <Collapsible>
          <CollapsibleTrigger render={<ThreadDetailsControl />} className="group/usage">
            <span className="me-auto">{gt`Earlier runs`}</span>
            <span className="tabular-nums">{earlier.length.toLocaleString(locale)}</span>
            <Chevron />
          </CollapsibleTrigger>
          <CollapsiblePanel data-thread-details-usage-list>
            {earlier.map((run) => (
              <RunQuota key={run.id} run={run} />
            ))}
          </CollapsiblePanel>
        </Collapsible>
      )}
    </ThreadDetailsSection>
  );
}
