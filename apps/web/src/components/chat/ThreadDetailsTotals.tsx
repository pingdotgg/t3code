import type { EnvironmentId, OrchestrationV2ThreadSpendThread, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { keptProviderTurns } from "@t3tools/client-runtime/state/context-window";
import {
  addLiveTurns,
  liveTurnsOf,
  sumThreadTotals,
  type ThreadTotals,
} from "@t3tools/shared/threadSpend";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { ChevronDownIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { useChildThreadInputs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  formatUsd,
  mergeTotals,
  priceTableFromRates,
  priceThread,
  totalsFromSpend,
  type CostParts,
  type PriceTable,
  type ThreadCost,
} from "./ThreadDetailsTotals.logic";
import { observeLiveTurns, saveThreadCost, useLiveEstimates } from "./threadCostStore";

const SUBAGENT_POLL_MS = 5_000;

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const full = new Intl.NumberFormat();

// One hue per cost part, balanced across light and dark surfaces.
const PART_STYLE: Record<keyof CostParts, { label: string; color: string }> = {
  fresh: { label: msg("Fresh input"), color: "bg-sky-500 dark:bg-sky-400" },
  cacheRead: { label: msg("Cache read"), color: "bg-emerald-500 dark:bg-emerald-400" },
  cacheWrite: { label: msg("Cache write"), color: "bg-amber-500 dark:bg-amber-400" },
  output: { label: msg("Output"), color: "bg-violet-500 dark:bg-violet-400" },
};
const PART_ORDER = ["fresh", "cacheRead", "cacheWrite", "output"] as const;

function shortModel(model: string) {
  return model.replace(/^(anthropic|openai)\//u, "").replace(/-\d{8}$/u, "");
}

function formatShare(value: number, total: number) {
  if (total <= 0 || value <= 0) return "0%";
  const rounded = Math.round((value / total) * 100);
  return rounded === 0 ? "<1%" : `${rounded}%`;
}

function Hint({
  children,
  tip,
  className,
}: {
  readonly children: ReactNode;
  readonly tip: ReactNode;
  readonly className?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={<div className={cn("min-w-0", className)} />}>
        {children}
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={14}>
        <div className="flex max-w-72 flex-col gap-0.5 text-xs">{tip}</div>
      </TooltipPopup>
    </Tooltip>
  );
}

function Label({ children }: { readonly children: ReactNode }) {
  return (
    <div className="pb-1.5 text-2xs font-medium text-muted-foreground select-none">{children}</div>
  );
}

function SpendBar({ cost }: { readonly cost: ThreadCost }) {
  const gt = useGT();
  const m = useMessages();
  const total = cost.usd;
  return (
    <div className="flex flex-col gap-2">
      <div
        className={cn(
          "flex h-2 w-full gap-0.5 overflow-hidden rounded-full",
          total <= 0 && "bg-muted-foreground/20",
        )}
        role="img"
        aria-label={gt`Cost breakdown by token type`}
      >
        {total > 0
          ? PART_ORDER.map((part) => {
              const value = cost.parts[part];
              if (value <= 0) return null;
              const share = (value / total) * 100;
              return (
                <Tooltip key={part}>
                  <TooltipTrigger
                    render={
                      <div
                        className={cn(
                          PART_STYLE[part].color,
                          "h-full min-w-[3px] rounded-xs transition-[width] duration-500 first:rounded-l-full last:rounded-r-full",
                        )}
                        style={{ width: `${share}%` }}
                      />
                    }
                  />
                  <TooltipPopup side="left" sideOffset={14}>
                    <div className="text-xs">{`${m(PART_STYLE[part].label)}: ${formatUsd(value)} (${formatShare(value, total)})`}</div>
                  </TooltipPopup>
                </Tooltip>
              );
            })
          : null}
      </div>
      <div className="flex flex-col gap-1 text-xs">
        {PART_ORDER.map((part) => {
          const value = cost.parts[part];
          const empty = value <= 0;
          return (
            <div
              key={part}
              className={cn("flex min-w-0 items-center gap-1.5", empty && "opacity-45")}
            >
              <span className={cn("size-2 shrink-0 rounded-xs", PART_STYLE[part].color)} />
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                {m(PART_STYLE[part].label)}
              </span>
              <span className="w-14 shrink-0 text-right whitespace-nowrap text-foreground tabular-nums">
                {formatUsd(value)}
              </span>
              <span className="w-8 shrink-0 text-right whitespace-nowrap text-muted-foreground tabular-nums">
                {formatShare(value, total)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Ticks every second until `until`, then stops, so an expired countdown stops rendering. */
function useNowUntil(until: number | null) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a one-second timer that ticks the cache countdown until it expires.
  useEffect(() => {
    if (until === null || until <= Date.now()) return;
    const id = setInterval(() => {
      const next = Date.now();
      setNow(next);
      if (next >= until) clearInterval(id);
    }, 1000);
    return () => clearInterval(id);
  }, [until]);
  return now;
}

function formatCountdown(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m.toString().padStart(2, "0")}m`;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function CacheStatus({ totals }: { readonly totals: ThreadTotals }) {
  const gt = useGT();
  const hit = totals.inputTokens > 0 ? (totals.cachedInputTokens / totals.inputTokens) * 100 : null;
  const hitPercent = hit === null ? null : Math.round(hit);
  const expiresAt = totals.cacheExpiresAt;
  const now = useNowUntil(expiresAt);
  const remaining = expiresAt === null ? null : expiresAt - now;
  const warm = remaining !== null && remaining > 0;
  const closing = warm && remaining < 60_000;

  const hitTip = (
    <>
      <span className="text-foreground">
        {hitPercent === null
          ? gt`No input tokens yet`
          : gt`${{ hitPercent }}% of input tokens came from the prompt cache`}
      </span>
      <span className="text-muted-foreground">
        {gt`${{ cached: full.format(totals.cachedInputTokens) }} cached of ${{ input: full.format(totals.inputTokens) }} input tokens.`}
      </span>
    </>
  );

  const hitValue = (
    <span
      className={cn(
        "font-medium tabular-nums",
        hitPercent !== null && hitPercent < 50 ? "text-warning-foreground" : "text-foreground",
      )}
    >
      {hitPercent === null ? "–" : `${hitPercent}%`}
    </span>
  );

  if (expiresAt === null) {
    return (
      <div className="border-t border-border/50 pt-2.5">
        <Hint tip={hitTip}>
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="text-muted-foreground">{gt`Cache hit`}</span>
            {hitValue}
          </div>
        </Hint>
      </div>
    );
  }

  return (
    <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2.5 text-xs">
      <Hint tip={hitTip}>
        <div className="flex items-center gap-1.5">
          <span className="text-muted-foreground">{gt`Cache hit`}</span>
          {hitValue}
        </div>
      </Hint>
      <Hint
        className="shrink-0"
        tip={
          <>
            <span className="text-foreground">
              {warm ? gt`Prompt cache is warm` : gt`Prompt cache has expired`}
            </span>
            <span className="text-muted-foreground">
              {warm
                ? gt`Replying now reads the context from cache at a fraction of the price.`
                : gt`The next message re-sends the whole context at full input price.`}
            </span>
          </>
        }
      >
        <div
          className={cn(
            "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-2xs font-medium",
            warm
              ? closing
                ? "bg-warning/10 text-warning-foreground dark:bg-warning/16"
                : "bg-success/10 text-success-foreground dark:bg-success/16"
              : "bg-foreground/[0.06] text-muted-foreground dark:bg-foreground/[0.08]",
          )}
        >
          <span
            className={cn(
              "inline-flex size-1.5 shrink-0 rounded-full",
              warm ? (closing ? "bg-warning" : "bg-success") : "bg-muted-foreground/60",
            )}
          />
          <span>{warm ? gt`Warm` : gt`Cold`}</span>
          {warm ? <span className="tabular-nums">{formatCountdown(remaining)}</span> : null}
        </div>
      </Hint>
    </div>
  );
}

interface ShareSegment {
  readonly key: string;
  readonly label: string;
  readonly hint?: string;
  readonly usd: number;
  readonly tokens: number;
}

// Neutral steps, so these bars never read as the four cost-part colours above.
const SHARE_TONES = [
  "bg-foreground/80",
  "bg-foreground/55",
  "bg-foreground/35",
  "bg-foreground/20",
];
const shareTone = (index: number) => SHARE_TONES[Math.min(index, SHARE_TONES.length - 1)]!;

/** A share-of-spend bar with one line per entry: name, tokens and dollars. */
function ShareBar({
  segments,
  total,
  label,
}: {
  readonly segments: ReadonlyArray<ShareSegment>;
  readonly total: number;
  readonly label: string;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div
        className={cn(
          "flex h-2 w-full gap-0.5 overflow-hidden rounded-full",
          total <= 0 && "bg-muted-foreground/20",
        )}
        role="img"
        aria-label={label}
      >
        {total > 0
          ? segments.map((segment, index) => {
              if (segment.usd <= 0) return null;
              return (
                <Tooltip key={segment.key}>
                  <TooltipTrigger
                    render={
                      <div
                        className={cn(
                          shareTone(index),
                          "h-full min-w-[3px] rounded-xs transition-[width] duration-500 first:rounded-l-full last:rounded-r-full",
                        )}
                        style={{ width: `${(segment.usd / total) * 100}%` }}
                      />
                    }
                  />
                  <TooltipPopup side="left" sideOffset={14}>
                    <div className="text-xs">{`${segment.label}: ${formatUsd(segment.usd)} (${formatShare(segment.usd, total)})`}</div>
                  </TooltipPopup>
                </Tooltip>
              );
            })
          : null}
      </div>
      <div className="flex max-h-[13.5rem] flex-col gap-1 overflow-y-auto pr-1 text-xs">
        {segments.map((segment, index) => (
          <div key={segment.key} className="flex min-w-0 items-center gap-1.5">
            <span className={cn("size-2 shrink-0 rounded-xs", shareTone(index))} />
            <Tooltip>
              <TooltipTrigger
                render={<span className="min-w-0 flex-1 truncate text-muted-foreground" />}
              >
                {segment.label}
              </TooltipTrigger>
              <TooltipPopup side="left" sideOffset={14}>
                <div className="max-w-72 text-xs">{segment.hint ?? segment.label}</div>
              </TooltipPopup>
            </Tooltip>
            <span className="w-10 shrink-0 text-right text-2xs whitespace-nowrap text-muted-foreground tabular-nums">
              {compact.format(segment.tokens)}
            </span>
            <span className="w-11 shrink-0 text-right whitespace-nowrap text-foreground tabular-nums">
              {formatUsd(segment.usd)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

interface Subagent {
  readonly spend: OrchestrationV2ThreadSpendThread;
  readonly totals: ThreadTotals;
}

function AgentBreakdown({
  subagents,
  totals,
  cost,
  totalUsd,
  prices,
}: {
  readonly subagents: ReadonlyArray<Subagent>;
  readonly totals: ThreadTotals;
  readonly cost: ThreadCost | null;
  readonly totalUsd: number;
  readonly prices: PriceTable | null;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const otherTokens = totals.otherInputTokens + totals.otherOutputTokens;
  const hasOther = otherTokens > 0;
  const threads = subagents.filter((subagent) => subagent.totals.turns > 0);
  if (!hasOther && threads.length === 0) return null;

  const segments: ShareSegment[] = [
    {
      key: "self",
      label: gt`This agent`,
      usd: cost ? cost.usd - cost.otherUsd : 0,
      tokens: totals.totalTokens - otherTokens,
    },
  ];
  if (hasOther) {
    segments.push({
      key: "inline",
      label: gt`Inline subagents`,
      hint: gt`Subagents and compaction the provider ran inside this thread's own turns. It reports only token totals, so they are priced at this thread's average rate.`,
      usd: cost?.otherUsd ?? 0,
      tokens: otherTokens,
    });
  }
  segments.push(
    ...threads
      .map((subagent) => ({
        key: subagent.spend.threadId,
        label: subagent.spend.title,
        usd: prices ? priceThread(subagent.totals, prices).usd : 0,
        tokens: subagent.totals.totalTokens,
      }))
      .toSorted((a, b) => b.usd - a.usd),
  );

  return (
    <div className="border-t border-border/50 pt-2.5">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="-mx-1 flex w-[calc(100%+0.5rem)] items-center gap-2 rounded-md px-1 py-0.5 text-left text-2xs font-medium text-muted-foreground select-none hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
      >
        <span className="flex-1">{gt`Agents`}</span>
        <span className="font-normal tabular-nums">{segments.length}</span>
        <span className="text-xs font-normal text-foreground tabular-nums">
          {formatUsd(totalUsd)}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3.5 shrink-0 transition-transform", !expanded && "-rotate-90")}
        />
      </button>
      {expanded ? (
        <div className="mt-2">
          <ShareBar segments={segments} total={totalUsd} label={gt`Spend by agent`} />
        </div>
      ) : null}
    </div>
  );
}

export function ThreadDetailsTotals({
  environmentId,
  threadId,
  projection,
  model,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projection: Parameters<typeof keptProviderTurns>[0];
  readonly model: string | null;
}) {
  const gt = useGT();
  const threadKey = scopedThreadKey(scopeThreadRef(environmentId, threadId));
  const turns = keptProviderTurns(projection);
  const settled = sumThreadTotals(turns, model);
  const liveTurns = liveTurnsOf(turns);
  const estimates = useLiveEstimates();
  const totals = addLiveTurns(settled, liveTurns, estimates, model);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records this thread's in-flight usage snapshots in the shared live store.
  useEffect(() => {
    observeLiveTurns(threadKey, liveTurns);
  }, [threadKey, liveTurns]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops this thread's live usage state from the shared store when the card closes.
  useEffect(() => () => observeLiveTurns(threadKey, []), [threadKey]);

  const models = [...totals.byModel.keys()].toSorted();
  const spend = useEnvironmentQuery(
    orchestrationEnvironment.threadSpend({ environmentId, input: { threadId, models } }),
  );

  // Subagent totals are settled on the server, so refetch when a turn here or a subagent's run state changes.
  const children = useChildThreadInputs(scopeThreadRef(environmentId, threadId));
  const refreshKey = `${settled.turns}|${children
    .map((child) => `${child.id}:${child.latestRun?.runId ?? ""}:${child.latestRun?.status ?? ""}`)
    .join(",")}`;
  const lastRefreshKey = useRef(refreshKey);
  const refreshSpend = spend.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refetches the server's subagent spend when this thread or a subagent settles work.
  useEffect(() => {
    if (lastRefreshKey.current === refreshKey) return;
    lastRefreshKey.current = refreshKey;
    refreshSpend();
  }, [refreshKey, refreshSpend]);

  // A running subagent's live snapshot is only on the server, so poll while one is working.
  const subagentRunning = spend.data?.subagents.some((subagent) => subagent.running) === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server's subagent spend while a subagent turn is in flight.
  useEffect(() => {
    if (!subagentRunning) return;
    const id = setInterval(refreshSpend, SUBAGENT_POLL_MS);
    return () => clearInterval(id);
  }, [subagentRunning, refreshSpend]);

  const pricesUnavailable =
    spend.data === null ? spend.error !== null : spend.data.pricingStatus === "unavailable";
  const prices = spend.data && !pricesUnavailable ? priceTableFromRates(spend.data.rates) : null;
  const subagents = (spend.data?.subagents ?? []).map((entry) => ({
    spend: entry,
    totals: totalsFromSpend(entry),
  }));
  // The cost bar and cache status describe this thread; spend and models add its subagent threads.
  const combined = subagents.reduce((sum, subagent) => mergeTotals(sum, subagent.totals), totals);
  const cost = prices ? priceThread(totals, prices) : null;
  const combinedCost = prices ? priceThread(combined, prices) : null;
  const approx = combined.partial || (combinedCost?.unpriced.length ?? 0) > 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the computed spend into the persisted cost store that the sidebar reads.
  useEffect(() => {
    if (!combinedCost || combined.turns === 0) return;
    saveThreadCost(threadKey, {
      usd: combinedCost.usd,
      tokens: combined.totalTokens,
      approx,
    });
  }, [approx, combinedCost, threadKey, combined.totalTokens, combined.turns]);

  const notes = [
    combined.partial ? gt`Some turns reported no usage, so totals may undercount.` : null,
    combinedCost && combinedCost.unpriced.length > 0
      ? gt`No list price for ${{ models: combinedCost.unpriced.join(", ") }}, counted as $0.`
      : null,
  ].filter((entry): entry is string => entry !== null);

  return (
    <ThreadDetailsSection
      headingId="thread-details-totals-heading"
      title={gt`Thread spend`}
      showHeading={false}
    >
      <div className="flex flex-col gap-3 px-2.5 pt-0.5">
        <div className="flex flex-col gap-2.5">
          <Hint
            tip={
              <>
                <span className="text-foreground">
                  <T>Estimated from list prices</T>
                </span>
                <span className="text-muted-foreground">
                  <T>Token counts times LiteLLM public prices. This is not your bill.</T>
                </span>
                {notes.map((line) => (
                  <span key={line} className="text-muted-foreground">
                    {line}
                  </span>
                ))}
              </>
            }
          >
            <div className="flex flex-col gap-0.5">
              <span className="text-2xs font-medium text-muted-foreground select-none">
                <T>Spend</T>
              </span>
              <span className="text-xl leading-tight font-semibold tracking-tight text-foreground tabular-nums">
                {combinedCost ? formatUsd(combinedCost.usd) : pricesUnavailable ? "–" : "…"}
              </span>
              <span className="text-2xs text-muted-foreground tabular-nums">
                {combined.turns === 1
                  ? gt`${{ tokens: compact.format(combined.totalTokens) }} tokens · ${{ turns: combined.turns }} turn`
                  : gt`${{ tokens: compact.format(combined.totalTokens) }} tokens · ${{ turns: combined.turns }} turns`}
              </span>
            </div>
          </Hint>

          {pricesUnavailable ? (
            <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
              <span>{gt`List prices are unavailable right now.`}</span>
              <button
                type="button"
                onClick={() => spend.refresh()}
                disabled={spend.isPending}
                className="shrink-0 rounded-md px-1 py-0.5 font-medium text-foreground hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50"
              >
                {gt`Retry`}
              </button>
            </div>
          ) : null}

          {cost && cost.usd > 0 ? (
            <div className="flex flex-col gap-1.5">
              {subagents.length > 0 ? <Label>{gt`This thread`}</Label> : null}
              <SpendBar cost={cost} />
            </div>
          ) : null}
        </div>

        <CacheStatus totals={totals} />

        {combinedCost && combinedCost.models.length > 0 ? (
          <div className="border-t border-border/50 pt-2.5">
            <Label>{gt`Models`}</Label>
            <ShareBar
              segments={combinedCost.models.map((entry) => ({
                key: entry.model,
                label: shortModel(entry.model),
                usd: entry.usd,
                tokens: entry.tokens,
              }))}
              total={combinedCost.usd}
              label={gt`Spend by model`}
            />
          </div>
        ) : null}

        <AgentBreakdown
          subagents={subagents}
          totals={totals}
          cost={cost}
          totalUsd={combinedCost?.usd ?? 0}
          prices={prices}
        />

        {notes.length > 0 ? (
          <p className="text-2xs leading-snug text-muted-foreground">{notes.join(" ")}</p>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
