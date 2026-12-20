import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import {
  mergeBotTokenUsages,
  tokenTotal,
  type BotMachineTokenUsageRunningEntry,
} from "@t3tools/client-runtime/state/bot-token-usage";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";

import { closeBotPane } from "../../botPane";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useShowBotWorkTab } from "../BotWorkSidebar";
import { WorkingDuration } from "../sidebar/SidebarThreadRow";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { OWN_WORK_FILL, SOURCE_COLORS, botTokenUsageItemTitle } from "./botTokenUsagePresentation";
import { useBotTokenUsage } from "./useBotTokenUsage";

const MAX_CHIPS = 3;

/**
 * The last 24 hours of the bot room under its conversation, aggregated across connected paired
 * machines: what the user asked for beside what the bot did on its own, and running turns.
 */
export function BotTokenStrip({ target }: { readonly target: BotTarget }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const showTab = useShowBotWorkTab();
  const { supported, sources } = useBotTokenUsage(target, "24h", { poll: true });
  const merged = mergeBotTokenUsages(sources, "all");
  if (!supported || merged === null) return null;
  const { asked, own, costUsd } = merged.live;
  const total = asked + own;
  const chips = merged.running.slice(0, MAX_CHIPS);
  const hiddenChips = merged.running.length - chips.length;
  return (
    <div className="flex min-h-8 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/60 px-3 py-1 text-2xs text-muted-foreground">
      <SharedTooltipTrigger
        label={gt`Token usage in the last 24 hours. Open the Tokens tab for the breakdown.`}
        side="top"
        render={
          <button
            type="button"
            className="flex min-w-0 max-w-full shrink-0 flex-wrap cursor-pointer items-center gap-x-2 gap-y-0.5 rounded-md px-1 py-0.5 tabular-nums transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
            onClick={() => showTab("tokens")}
          />
        }
      >
        <span className="shrink-0 whitespace-nowrap text-foreground">
          {gt({
            context: "short for the last 24 hours",
          })`24h`}
        </span>
        {total > 0 ? (
          <span
            aria-hidden
            className="flex h-1.5 w-16 shrink-0 gap-px overflow-hidden rounded-full"
          >
            {asked > 0 ? (
              <span
                className="h-full"
                style={{ flex: `${asked} 1 0`, background: SOURCE_COLORS.main }}
              />
            ) : null}
            {own > 0 ? (
              <span className="h-full" style={{ flex: `${own} 1 0`, background: OWN_WORK_FILL }} />
            ) : null}
          </span>
        ) : null}
        <span className="whitespace-nowrap">{gt`Asked ${{ tokens: formatTokens(asked, locale) }}`}</span>
        <span className="whitespace-nowrap">{gt`On its own ${{ tokens: formatTokens(own, locale) }}`}</span>
        {costUsd === null ? null : (
          <span className="whitespace-nowrap">{formatUsd(costUsd, locale)}</span>
        )}
      </SharedTooltipTrigger>
      {chips.length > 0 || hiddenChips > 0 ? (
        <span
          className={cn(
            "flex min-w-0 flex-1 flex-nowrap items-center justify-end gap-1.5 overflow-hidden",
            chips.length >= 3 ? "basis-80" : chips.length === 2 ? "basis-56" : "basis-32",
          )}
        >
          {chips.map((entry) => (
            <RunningChip
              key={`${entry.item.machineKey}:${entry.threadId}:${entry.startedAt}`}
              entry={entry}
              showMachine={merged.multiMachine}
            />
          ))}
          {hiddenChips > 0 ? (
            <span className="shrink-0 whitespace-nowrap">+{hiddenChips}</span>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

const CHIP_CLASS =
  "flex min-w-0 max-w-48 items-center gap-1 overflow-hidden whitespace-nowrap rounded-md border border-border/70 px-1.5 py-0.5 tabular-nums";

function RunningChip({
  entry,
  showMachine,
}: {
  readonly entry: BotMachineTokenUsageRunningEntry;
  readonly showMachine: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const navigate = useNavigate();
  const title = botTokenUsageItemTitle(entry.item, m);
  const labelTitle = showMachine ? `${title} · ${entry.machineLabel}` : title;
  const content = (
    <>
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-info" />
      <span className="min-w-0 truncate text-foreground">{title}</span>
      {entry.totals === null ? null : (
        <span className="shrink-0 whitespace-nowrap">
          {formatTokens(tokenTotal(entry.totals), locale)}
        </span>
      )}
      <span className="shrink-0 whitespace-nowrap">
        <WorkingDuration environmentId={entry.environmentId} startedAt={entry.startedAt} />
      </span>
    </>
  );
  const detail =
    entry.contextTokens === null
      ? labelTitle
      : gt`${{ title: labelTitle }}, context ${{ tokens: formatTokens(entry.contextTokens, locale) }}`;
  if (entry.item.source !== "delegation" || entry.item.threadId === null) {
    return (
      <SharedTooltipTrigger label={detail} side="top" render={<span className={CHIP_CLASS} />}>
        {content}
      </SharedTooltipTrigger>
    );
  }
  const threadId = entry.item.threadId;
  return (
    <SharedTooltipTrigger
      label={detail}
      side="top"
      render={
        <button
          type="button"
          className={`${CHIP_CLASS} cursor-pointer transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70`}
          onClick={() => {
            closeBotPane();
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(scopeThreadRef(entry.environmentId, threadId)),
            });
          }}
        />
      }
    >
      {content}
    </SharedTooltipTrigger>
  );
}
