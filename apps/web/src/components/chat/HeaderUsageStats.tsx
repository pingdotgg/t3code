import type { StockQuote, StockQuoteResult } from "@t3tools/contracts";
import type { ClientSettings, ClientSettingsPatch } from "@t3tools/contracts/settings";
import { ChartNoAxesColumnIcon } from "lucide-react";
import { Fragment, useEffect, useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuTrigger,
} from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useNowMinute } from "../../hooks/useNowMinute";
import { parseStockSymbols } from "../../hooks/useStockQuote";
import { cn } from "~/lib/utils";
import type {
  HeaderClaudeUsage,
  HeaderCodexUsage,
  HeaderGeminiUsage,
  HeaderUsageLimit,
} from "~/lib/headerUsageLimits";
import {
  type ContextWindowSnapshot,
  formatContextWindowTokens,
  formatCostUsd,
  formatPercentage,
} from "~/lib/contextWindow";

export type HeaderUsageStatId =
  | "codex"
  | "geminiSession"
  | "geminiWeekly"
  | "stock"
  | "context"
  | "spend"
  | "session"
  | "weekly"
  | "scopedWeekly";

export type HeaderUsageStatsVisibility = Readonly<Record<HeaderUsageStatId, boolean>>;

export const FALLBACK_SCOPED_WEEKLY_LABEL = "Scoped";

interface HeaderUsageStatDefinition {
  readonly id: HeaderUsageStatId;
  /** Wording of the show/hide toggle in the header usage menu. */
  readonly menuLabel: (scopedWeeklyLabel: string) => string;
  /**
   * Accent color for the big readout. The `--color-accent-*` tokens keep the
   * same hue in both light and dark themes, so no `dark:` variant is needed.
   */
  readonly colorClass: string;
  readonly patch: (visible: boolean) => ClientSettingsPatch;
}

export const HEADER_USAGE_STAT_DEFINITIONS: ReadonlyArray<HeaderUsageStatDefinition> = [
  {
    id: "codex",
    menuLabel: () => "Codex usage",
    colorClass: "text-accent-orange",
    patch: (visible) => ({ headerUsageCodexVisible: visible }),
  },
  {
    id: "geminiSession",
    menuLabel: () => "Gemini session",
    colorClass: "text-accent-yellow",
    patch: (visible) => ({ headerUsageGeminiSessionVisible: visible }),
  },
  {
    id: "geminiWeekly",
    menuLabel: () => "Gemini weekly",
    colorClass: "text-accent-green",
    patch: (visible) => ({ headerUsageGeminiWeeklyVisible: visible }),
  },
  {
    id: "stock",
    menuLabel: () => "Stock ticker",
    // Color is chosen per-render from the price direction, so this is only a
    // neutral fallback (used before a quote loads).
    colorClass: "text-foreground",
    patch: (visible) => ({ headerUsageStockVisible: visible }),
  },
  {
    id: "context",
    menuLabel: () => "Context window",
    colorClass: "text-accent-cyan",
    patch: (visible) => ({ headerUsageContextVisible: visible }),
  },
  {
    id: "spend",
    menuLabel: () => "Spend (est.)",
    colorClass: "text-accent-green",
    patch: (visible) => ({ headerUsageSpendVisible: visible }),
  },
  {
    id: "session",
    menuLabel: () => "Claude session",
    colorClass: "text-accent-blue",
    patch: (visible) => ({ headerUsageSessionVisible: visible }),
  },
  {
    id: "weekly",
    menuLabel: () => "Claude weekly",
    colorClass: "text-accent-violet",
    patch: (visible) => ({ headerUsageWeeklyVisible: visible }),
  },
  {
    id: "scopedWeekly",
    menuLabel: (scopedWeeklyLabel) => `Claude weekly · ${scopedWeeklyLabel}`,
    colorClass: "text-accent-magenta",
    patch: (visible) => ({ headerUsageScopedWeeklyVisible: visible }),
  },
];

function contextTooltip(
  contextWindow: ContextWindowSnapshot,
  locale: string | undefined,
): string | undefined {
  const percentage = formatPercentage(contextWindow.usedPercentage);
  if (contextWindow.maxTokens == null || !percentage) return undefined;
  return `${percentage} of the ${formatContextWindowTokens(contextWindow.maxTokens, locale)} context window used`;
}

export function selectHeaderUsageStatsVisibility(
  settings: ClientSettings,
): HeaderUsageStatsVisibility {
  return {
    codex: settings.headerUsageCodexVisible,
    geminiSession: settings.headerUsageGeminiSessionVisible,
    geminiWeekly: settings.headerUsageGeminiWeeklyVisible,
    stock: settings.headerUsageStockVisible,
    context: settings.headerUsageContextVisible,
    spend: settings.headerUsageSpendVisible,
    session: settings.headerUsageSessionVisible,
    weekly: settings.headerUsageWeeklyVisible,
    scopedWeekly: settings.headerUsageScopedWeeklyVisible,
  };
}

function findLimit(usage: HeaderClaudeUsage | null, kind: string): HeaderUsageLimit | null {
  return usage?.limits.find((limit) => limit.kind === kind) ?? null;
}

/** Display label for the scoped weekly limit (e.g. a model-family scope). */
export function resolveScopedWeeklyLabel(usage: HeaderClaudeUsage | null): string {
  return findLimit(usage, "weekly_scoped")?.scopeLabel ?? FALLBACK_SCOPED_WEEKLY_LABEL;
}

export interface HeaderUsageStatItem {
  readonly id: HeaderUsageStatId;
  /** Small muted caption rendered above the value (uppercased by CSS). */
  readonly label: string;
  /** Terse caption for the compact (drive) strip, e.g. "5h"; falls back to `label`. */
  readonly shortLabel?: string;
  /** Big formatted readout, e.g. "167k" or "42%". */
  readonly value: string;
  readonly colorClass: string;
  /** Optional caveat shown on hover (e.g. spend is an estimate, not a bill). */
  readonly tooltip?: string;
  /**
   * ISO timestamp when this limit's window resets, when applicable. Rendered on
   * hover as a relative countdown (e.g. "Resets in 3d12h6m").
   */
  readonly resetsAt?: string;
}

/**
 * Relative countdown until `resetsAt`, e.g. "36m", "4h36m", "3d12h6m". Seconds
 * are intentionally dropped. Returns null for a missing/invalid timestamp or
 * one already in the past (the next usage refresh will clear it).
 */
export function formatResetCountdown(resetsAt: string, nowMs: number): string | null {
  const target = new Date(resetsAt).getTime();
  if (Number.isNaN(target)) {
    return null;
  }
  const remainingMs = target - nowMs;
  if (remainingMs <= 0) {
    return null;
  }
  const totalMinutes = Math.floor(remainingMs / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) {
    parts.push(`${days}d`);
  }
  if (days > 0 || hours > 0) {
    parts.push(`${hours}h`);
  }
  parts.push(`${minutes}m`);
  return parts.join("");
}

export const SPEND_STAT_TOOLTIP =
  "Estimated API-equivalent cost from token counts at list prices. Not a bill — subscription (Max / ChatGPT plan) usage is included in your plan.";

/** Shown instead when part of the thread's usage has no list price. */
export const SPEND_STAT_PARTIAL_TOOLTIP = `${SPEND_STAT_TOOLTIP} Part of this thread's usage ran on a model with no published list price and is not included in this total.`;

function formatLimitPercent(limit: HeaderUsageLimit): string {
  return `${Math.round(limit.percent)}%`;
}

/**
 * Hover tooltip for the Codex usage stat: the 5-hour and weekly windows with
 * their used percentage and reset countdowns. The big readout shows only the
 * 5h percentage; the rest lives here.
 */
function formatCodexUsageTooltip(usage: HeaderCodexUsage | null): string {
  const now = Date.now();
  const segments: string[] = [];
  const describe = (
    label: string,
    window: { readonly usedPercent: number; readonly resetsAt?: string } | null,
  ): void => {
    if (!window) {
      return;
    }
    const countdown =
      window.resetsAt !== undefined ? formatResetCountdown(window.resetsAt, now) : null;
    segments.push(
      `${label} ${Math.round(window.usedPercent)}%${countdown ? ` · resets in ${countdown}` : ""}`,
    );
  };
  describe("5h", usage?.primary ?? null);
  describe("Weekly", usage?.secondary ?? null);
  return segments.join(" · ");
}

const CURRENCY_PREFIXES: Readonly<Record<string, string>> = {
  USD: "$",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
};

/** Compact price readout, e.g. "$612.34" or "1,234.50". */
function formatStockPrice(quote: StockQuote): string {
  const formatted = new Intl.NumberFormat(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(quote.price);
  const prefix = quote.currency ? (CURRENCY_PREFIXES[quote.currency] ?? "") : "";
  return `${prefix}${formatted}`;
}

/** Green when up, red when down, muted when the change is unknown. */
function stockColorClass(quote: StockQuote | null): string {
  if (!quote || quote.changePercent === null) {
    return "text-muted-foreground";
  }
  return quote.changePercent >= 0 ? "text-accent-green" : "text-accent-red";
}

const STOCK_SESSION_LABELS = {
  pre: "Pre-market",
  regular: "Regular session",
  post: "After hours",
  overnight: "Overnight",
} as const;

/**
 * Hover tooltip: the percent change, or a muted caveat. Quotes that know their
 * session (the 24/5 feed) also name it and carry the close it is measured
 * against, the bid/ask and when the last trade printed — detail that would be
 * too much text inline.
 */
function formatStockChangeTooltip(quote: StockQuote | null): string {
  if (!quote) {
    return "Quote unavailable";
  }
  if (quote.changePercent === null) {
    return "Change unavailable";
  }
  const sign = quote.changePercent >= 0 ? "+" : "";
  const change = `${sign}${quote.changePercent.toFixed(2)}%`;
  if (!quote.session) {
    return `${change} today`;
  }
  const money = (value: number) => formatStockPrice({ ...quote, price: value });
  const extended = quote.session !== "regular";
  const parts = [
    `${STOCK_SESSION_LABELS[quote.session]} ${change}${extended ? " vs close" : " today"}${
      quote.referenceClose ? ` ${money(quote.referenceClose)}` : ""
    }`,
  ];
  if (quote.bid != null && quote.ask != null) {
    parts.push(`Bid ${money(quote.bid)} · Ask ${money(quote.ask)}`);
  }
  if (quote.tradedAt != null) {
    const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(
      quote.tradedAt * 1000,
    );
    parts.push(`Last trade ${time}`);
  }
  return parts.join(" · ");
}

/**
 * Resolve which big usage readouts to render. A stat is included only when it
 * is toggled on AND its data is available — unavailable stats render nothing
 * rather than a placeholder. The stock ticker is the exception: once toggled on
 * with a symbol it always renders (a muted "—" until a quote arrives), so it
 * stays a stable, editable anchor.
 */
export function selectHeaderUsageStats(input: {
  readonly visibility: HeaderUsageStatsVisibility;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly claudeUsage: HeaderClaudeUsage | null;
  readonly codexUsage?: HeaderCodexUsage | null;
  readonly geminiUsage?: HeaderGeminiUsage | null;
  readonly stockQuote?: StockQuoteResult;
  readonly stockSymbol?: string;
  /** From `useFormattingLocale()`. */
  readonly locale?: string | undefined;
}): HeaderUsageStatItem[] {
  const { visibility, contextWindow, claudeUsage } = input;
  const codexUsage = input.codexUsage ?? null;
  const geminiUsage = input.geminiUsage ?? null;
  const stockQuote = input.stockQuote ?? null;
  const stats: HeaderUsageStatItem[] = [];
  for (const definition of HEADER_USAGE_STAT_DEFINITIONS) {
    if (!visibility[definition.id]) {
      continue;
    }
    switch (definition.id) {
      case "codex": {
        // Some plans (ChatGPT prolite) publish only a weekly window and no 5h
        // one; show that instead of hiding Codex, labelled so it is not read as 5h.
        const primary = codexUsage?.primary ?? null;
        const shown = primary ?? codexUsage?.secondary ?? null;
        if (shown) {
          stats.push({
            id: definition.id,
            label: primary ? "Codex" : "Codex Weekly",
            ...(primary ? {} : { shortLabel: "CxWk" }),
            value: `${Math.round(shown.usedPercent)}%`,
            colorClass: definition.colorClass,
            tooltip: formatCodexUsageTooltip(codexUsage),
          });
        }
        break;
      }
      case "geminiSession": {
        const window = geminiUsage?.session ?? null;
        if (window) {
          stats.push({
            id: definition.id,
            label: "Gemini 5h",
            shortLabel: "G5h",
            value: `${Math.round(window.usedPercent)}%`,
            colorClass: definition.colorClass,
            ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
          });
        }
        break;
      }
      case "geminiWeekly": {
        const window = geminiUsage?.weekly ?? null;
        if (window) {
          stats.push({
            id: definition.id,
            label: "Gemini Weekly",
            shortLabel: "GWk",
            value: `${Math.round(window.usedPercent)}%`,
            colorClass: definition.colorClass,
            ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
          });
        }
        break;
      }
      case "stock": {
        const symbol = input.stockSymbol?.trim();
        if (symbol) {
          stats.push({
            id: definition.id,
            label: stockQuote?.symbol ?? symbol.toUpperCase(),
            value: stockQuote ? formatStockPrice(stockQuote) : "—",
            colorClass: stockColorClass(stockQuote),
            tooltip: formatStockChangeTooltip(stockQuote),
          });
        }
        break;
      }
      case "context": {
        if (contextWindow) {
          const tooltip = contextTooltip(contextWindow, input.locale);
          stats.push({
            id: definition.id,
            label: "Context",
            shortLabel: "Ctx",
            value: formatContextWindowTokens(contextWindow.usedTokens, input.locale),
            colorClass: definition.colorClass,
            ...(tooltip ? { tooltip } : {}),
          });
        }
        break;
      }
      case "spend": {
        const value = formatCostUsd(contextWindow?.threadTotalCostUsd ?? null);
        if (value !== null) {
          const partial = contextWindow?.threadTotalCostUsdIncomplete === true;
          stats.push({
            id: definition.id,
            label: partial ? "Spend (partial)" : "Spend",
            value,
            colorClass: definition.colorClass,
            tooltip: partial ? SPEND_STAT_PARTIAL_TOOLTIP : SPEND_STAT_TOOLTIP,
          });
        }
        break;
      }
      case "session": {
        const limit = findLimit(claudeUsage, "session");
        if (limit) {
          stats.push({
            id: definition.id,
            label: "Session",
            shortLabel: "5h",
            value: formatLimitPercent(limit),
            colorClass: definition.colorClass,
            ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}),
          });
        }
        break;
      }
      case "weekly": {
        const limit = findLimit(claudeUsage, "weekly_all");
        if (limit) {
          stats.push({
            id: definition.id,
            label: "Weekly",
            shortLabel: "Wk",
            value: formatLimitPercent(limit),
            colorClass: definition.colorClass,
            ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}),
          });
        }
        break;
      }
      case "scopedWeekly": {
        const limit = findLimit(claudeUsage, "weekly_scoped");
        if (limit) {
          stats.push({
            id: definition.id,
            label: limit.scopeLabel ?? FALLBACK_SCOPED_WEEKLY_LABEL,
            value: formatLimitPercent(limit),
            colorClass: definition.colorClass,
            ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}),
          });
        }
        break;
      }
    }
  }
  return stats;
}

const LIMIT_STAT_IDS: Readonly<Record<HeaderUsageLimit["kind"], HeaderUsageStatId>> = {
  session: "session",
  weekly_all: "weekly",
  weekly_scoped: "scopedWeekly",
};

/** Short name of a Claude limit, matching its big readout's label. */
export function claudeLimitName(limit: HeaderUsageLimit): string {
  switch (limit.kind) {
    case "session":
      return "Session";
    case "weekly_all":
      return "Weekly";
    case "weekly_scoped":
      return limit.scopeLabel ?? FALLBACK_SCOPED_WEEKLY_LABEL;
  }
}

/**
 * Which of the small header badges still earn their place. A badge mirrors a
 * big readout, so it only shows when that readout is not on screen:
 * - `tokens`: the thread-total badge, unless the context readout already
 *   shows the same figure (they differ on providers that report cumulative
 *   processed tokens).
 * - `claudeLimit`: the fullest Claude limit whose own readout is hidden, or
 *   null when every limit is already read out (or none are known).
 */
export function selectHeaderUsageBadges(input: {
  readonly stats: ReadonlyArray<HeaderUsageStatItem>;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly claudeUsage: HeaderClaudeUsage | null;
  readonly locale?: string | undefined;
}): { readonly tokens: boolean; readonly claudeLimit: HeaderUsageLimit | null } {
  const { stats, contextWindow, claudeUsage } = input;
  const shown = new Set(stats.map((stat) => stat.id));
  const contextStat = stats.find((stat) => stat.id === "context");
  const tokens =
    contextWindow !== null &&
    contextStat?.value !== formatContextWindowTokens(contextWindow.threadTotalTokens, input.locale);
  let claudeLimit: HeaderUsageLimit | null = null;
  for (const limit of claudeUsage?.limits ?? []) {
    if (shown.has(LIMIT_STAT_IDS[limit.kind])) continue;
    if (claudeLimit === null || limit.percent > claudeLimit.percent) claudeLimit = limit;
  }
  return { tokens, claudeLimit };
}

/**
 * Big usage readouts filling the chat header's otherwise-blank middle area.
 *
 * On a regular desktop header they are hidden below the `md` breakpoint and
 * scroll sideways when the title leaves too little room. A
 * `condensed` header (phone viewport or touch / car layout) always shows them,
 * in a smaller type that grows back to full size at `xl`, inside a strip that
 * scrolls horizontally rather than overflowing. On a phone the strip drops to
 * its own full-width row under the title (the header wraps, see ChatHeader) beside the header actions,
 * spread edge to edge, so nothing gets squeezed or clipped.
 *
 * `compact` (drive density: the touch layout in a car-sized viewport) trades
 * the big readouts for "LABEL value" pairs that wrap into a right-aligned
 * stack at most two lines tall inside the 52px header (the width fits two or three readouts per line), e.g. the ticker on one
 * line and "5H 42%  WK 61%" under it. The stack never shrinks, so the thread
 * title truncates before the readouts do.
 */
export function HeaderUsageStats(props: {
  stats: ReadonlyArray<HeaderUsageStatItem>;
  condensed?: boolean;
  compact?: boolean;
}) {
  const { stats, condensed = false, compact = false } = props;
  const nowMinute = useNowMinute();
  if (stats.length === 0) {
    return null;
  }
  const now = Date.parse(`${nowMinute}:00Z`);
  return (
    <div
      data-header-usage-stats
      className={
        compact
          ? "flex max-h-[var(--workspace-topbar-height)] max-w-60 shrink-0 flex-wrap items-center justify-end gap-x-2.5 overflow-hidden"
          : condensed
            ? "flex min-w-0 shrink items-center gap-3 overflow-x-auto overscroll-x-contain [scrollbar-width:none] max-md:-ml-[calc(var(--workspace-titlebar-content-left)-var(--workspace-gutter-start))] max-md:flex-[1_1_8rem] max-md:justify-between max-md:gap-2.5 max-md:pb-1.5 md:gap-5 xl:gap-8 [&::-webkit-scrollbar]:hidden"
            : "hidden min-w-0 shrink items-center gap-5 overflow-x-auto overscroll-x-contain [scrollbar-width:none] md:flex xl:gap-8 [&::-webkit-scrollbar]:hidden"
      }
    >
      {stats.map((stat) => {
        const resetCountdown = stat.resetsAt ? formatResetCountdown(stat.resetsAt, now) : null;
        const tooltipContent =
          stat.tooltip ?? (resetCountdown ? `Resets in ${resetCountdown}` : null);
        const block = compact ? (
          <div key={stat.id} className="flex shrink-0 items-baseline gap-1 leading-tight">
            <span className="whitespace-nowrap text-2xs font-medium uppercase tracking-wider text-muted-foreground">
              {stat.shortLabel ?? stat.label}
            </span>
            <span
              className={cn(
                "whitespace-nowrap text-sm font-semibold tabular-nums",
                stat.colorClass,
              )}
            >
              {stat.value}
            </span>
          </div>
        ) : (
          <div key={stat.id} className="flex shrink-0 flex-col items-start">
            <span className="whitespace-nowrap text-3xs font-medium uppercase leading-tight tracking-wider text-muted-foreground">
              {stat.label}
            </span>
            <span
              className={cn(
                "whitespace-nowrap font-semibold leading-none tabular-nums",
                condensed ? "text-base md:text-xl xl:text-2xl" : "text-2xl",
                stat.colorClass,
              )}
            >
              {stat.value}
            </span>
          </div>
        );
        if (!tooltipContent) {
          return block;
        }
        return (
          <Tooltip key={stat.id}>
            <TooltipTrigger render={block} />
            <TooltipPopup className="max-w-72">{tooltipContent}</TooltipPopup>
          </Tooltip>
        );
      })}
    </div>
  );
}

/**
 * Small header-actions menu with one switch per big usage readout. Always
 * visible, including where the strip is hidden, so the readouts stay reachable.
 */
export function HeaderUsageStatsMenu(props: {
  visibility: HeaderUsageStatsVisibility;
  scopedWeeklyLabel: string;
  stockSymbol: string;
  onPatch: (patch: ClientSettingsPatch) => void;
}) {
  const { visibility, scopedWeeklyLabel, stockSymbol, onPatch } = props;
  const [symbolDraft, setSymbolDraft] = useState(stockSymbol);
  // Keep the draft in sync when the persisted symbol changes elsewhere.
  const [syncedSymbol, setSyncedSymbol] = useState(stockSymbol);
  if (syncedSymbol !== stockSymbol) {
    setSyncedSymbol(stockSymbol);
    setSymbolDraft(stockSymbol);
  }
  const commitSymbol = () => {
    const normalized = parseStockSymbols(symbolDraft).join(", ");
    if (normalized.length === 0) {
      setSymbolDraft(stockSymbol);
      return;
    }
    setSymbolDraft(normalized);
    if (normalized !== stockSymbol) {
      onPatch({ headerUsageStockSymbol: normalized });
    }
  };
  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button
                  variant="outline"
                  size="icon-xs"
                  type="button"
                  aria-label="Configure header usage stats"
                  className="touch:size-12 max-md:touch:size-10"
                />
              }
            />
          }
        >
          <ChartNoAxesColumnIcon className="size-4 sm:size-3.5 touch:size-5" />
        </TooltipTrigger>
        <TooltipPopup>Usage stats</TooltipPopup>
      </Tooltip>
      <MenuPopup align="end" sideOffset={6} className="min-w-56 touch:min-w-72">
        <MenuGroup>
          <MenuGroupLabel>Header usage stats</MenuGroupLabel>
          {HEADER_USAGE_STAT_DEFINITIONS.map((definition) => (
            <Fragment key={definition.id}>
              <MenuCheckboxItem
                variant="switch"
                className="touch:min-h-12"
                closeOnClick={false}
                checked={visibility[definition.id]}
                onCheckedChange={(checked) => onPatch(definition.patch(checked))}
              >
                {definition.menuLabel(scopedWeeklyLabel)}
              </MenuCheckboxItem>
              {definition.id === "stock" && (
                // Symbol editor for the ticker. It lives in the popup, so guard
                // against the menu's typeahead/navigation stealing keystrokes.
                <div
                  className="px-2 pb-1.5 pt-1"
                  onPointerDown={(event) => event.stopPropagation()}
                >
                  <Input
                    size="compact"
                    value={symbolDraft}
                    aria-label="Stock ticker symbols, comma separated"
                    placeholder="TSLA, SPCX, SPY"
                    spellCheck={false}
                    autoComplete="off"
                    autoCapitalize="characters"
                    onChange={(event) => setSymbolDraft(event.target.value.toUpperCase())}
                    onBlur={commitSymbol}
                    onKeyDown={(event) => {
                      event.stopPropagation();
                      if (event.key === "Enter") {
                        event.preventDefault();
                        commitSymbol();
                        event.currentTarget.blur();
                      } else if (event.key === "Escape") {
                        setSymbolDraft(stockSymbol);
                        event.currentTarget.blur();
                      }
                    }}
                  />
                </div>
              )}
            </Fragment>
          ))}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
