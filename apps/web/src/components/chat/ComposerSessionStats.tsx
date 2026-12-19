import { useAtomValue } from "@effect/atom-react";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type {
  EnvironmentId,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  ScopedThreadRef,
  UsageBucket,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import { useEffect, useRef, useSyncExternalStore } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useThreadVisibleTurnItems } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

interface CacheMetrics {
  readonly total: number;
  readonly cached: number;
  readonly uncached: number;
  readonly rate: number;
  readonly pct: number;
  readonly savingPct: number;
  readonly scope?: "model" | "provider" | "all";
  readonly models?: readonly string[];
  readonly output?: number;
  readonly reasoning?: number;
  readonly day?: string;
}

export interface ComposerSessionStatsProps {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
  readonly isServerThread: boolean;
  readonly hasMoreHistory: boolean;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
}

const UTF8_ENCODER = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
const RING_RADIUS = 5.2;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const LOCAL_DAY_POLL_MS = 60_000;
const SUMMARY_REFRESH_INTERVAL_MS = 60_000;
const SETTLED_RUN_STATUSES = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

function utf8Bytes(value: unknown): number {
  if (value == null || value === "") return 0;
  let str: string;
  if (typeof value === "string") {
    str = value;
  } else {
    try {
      str = JSON.stringify(value);
    } catch {
      return 0;
    }
  }
  if (!str) return 0;
  return UTF8_ENCODER ? UTF8_ENCODER.encode(str).length : str.length * 2;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  const kb = bytes / 1024;
  if (kb < 1024) {
    return kb < 100 ? `${kb.toFixed(1)} KB` : `${Math.round(kb)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(tokens < 10_000 ? 1 : 0)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

function formatLocaleInt(value: number, locale: string | undefined): string {
  return value.toLocaleString(locale);
}

function calcCacheMetrics(
  inputRaw: number | null | undefined,
  cachedRaw: number | null | undefined,
): CacheMetrics | null {
  if (inputRaw == null || cachedRaw == null) return null;
  if (!Number.isFinite(inputRaw) || !Number.isFinite(cachedRaw) || inputRaw < 0 || cachedRaw < 0) {
    return null;
  }
  if (inputRaw === 0 && cachedRaw === 0) {
    return { total: 0, cached: 0, uncached: 0, rate: 0, pct: 0, savingPct: 0 };
  }
  // OpenAI/Gemini report inputTokens inclusive of cachedInputTokens (cached <= input).
  // Anthropic reports uncached inputTokens separately (cached can exceed input).
  const total = cachedRaw > inputRaw ? inputRaw + cachedRaw : inputRaw;
  const uncached = Math.max(0, total - cachedRaw);
  const rate = total > 0 ? Math.max(0, Math.min(1, cachedRaw / total)) : 0;
  return {
    total,
    cached: cachedRaw,
    uncached,
    rate,
    pct: Math.round(rate * 100),
    // Typical cache-read pricing is ~0.1x of uncached input; saved share ≈ rate * 90%.
    savingPct: Math.round(rate * 90),
  };
}

function modelMatchScore(bucketModel: string, hint: string): number {
  const bm = bucketModel.toLowerCase().trim();
  const hm = hint.toLowerCase().trim();
  if (!bm || !hm) return 0;
  if (bm === hm) return 3;
  if (bm.includes(hm) || hm.includes(bm)) return 2;
  // Match semantic model tokens across versioned IDs (e.g. "gemini-helium" <-> "gemini-4-helium").
  const hTokens = hm.split(/[-_\s/]+/).filter((t) => t.length >= 2 && !/^\d+(\.\d+)*$/.test(t));
  const bTokens = new Set(bm.split(/[-_\s/]+/).filter(Boolean));
  if (hTokens.length >= 2 && hTokens.every((t) => bTokens.has(t))) return 1;
  return 0;
}

function filterBestModelBuckets(
  list: ReadonlyArray<UsageBucket>,
  mod: string,
): ReadonlyArray<UsageBucket> {
  let bestScore = 0;
  for (const bucket of list) {
    const score = modelMatchScore(bucket.model, mod);
    if (score > bestScore) bestScore = score;
  }
  if (bestScore === 0) return [];
  return list.filter((bucket) => modelMatchScore(bucket.model, mod) === bestScore);
}

function aggregateSummaryCache(
  buckets: ReadonlyArray<UsageBucket>,
  day: string,
  providerHint: string | null,
  modelHint: string | null,
): CacheMetrics | null {
  if (buckets.length === 0) return null;
  const prov = providerHint?.toLowerCase() ?? "";
  const mod = modelHint?.toLowerCase() ?? "";
  const provKey = prov ? (prov.split(/[-_:.]/)[0] ?? "") : "";
  const hasFilter = Boolean(provKey || mod);

  let pool: ReadonlyArray<UsageBucket> = [];
  let scope: "model" | "provider" | "all" = "all";
  const provPool = provKey
    ? buckets.filter((b) => b.provider.toLowerCase().includes(provKey))
    : [];

  if (provPool.length > 0 && mod) {
    pool = filterBestModelBuckets(provPool, mod);
    if (pool.length > 0) scope = "model";
  }
  if (pool.length === 0 && provPool.length > 0) {
    pool = provPool;
    scope = "provider";
  }
  if (pool.length === 0 && mod) {
    pool = filterBestModelBuckets(buckets, mod);
    if (pool.length > 0) scope = "model";
  }
  if (pool.length === 0) {
    // Do not silently substitute unrelated providers/models when a filter is active.
    if (hasFilter) return null;
    pool = buckets;
    scope = "all";
  }

  let uncached = 0;
  let cached = 0;
  let output = 0;
  let reasoning = 0;
  const modelNames = new Set<string>();

  for (const bucket of pool) {
    // UsageTokenTotals defines total input as uncached + cache reads + cache writes.
    uncached += bucket.totals.uncachedInputTokens + bucket.totals.cacheCreationTokens;
    cached += bucket.totals.cachedInputTokens;
    output += bucket.totals.outputTokens;
    reasoning += bucket.totals.reasoningTokens;
    if (bucket.model) modelNames.add(bucket.model);
  }

  const total = uncached + cached;
  if (total <= 0) return null;
  const rate = Math.max(0, Math.min(1, cached / total));
  return {
    scope,
    models: [...modelNames].slice(0, 3),
    total,
    cached,
    uncached,
    output,
    reasoning,
    rate,
    pct: Math.round(rate * 100),
    savingPct: Math.round(rate * 90),
    day,
  };
}

function localDayString(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function subscribeLocalDay(onChange: () => void): () => void {
  const timer = setInterval(onChange, LOCAL_DAY_POLL_MS);
  return () => clearInterval(timer);
}

function useLocalDay(): string {
  return useSyncExternalStore(subscribeLocalDay, localDayString, localDayString);
}

function ringColorClass(pct: number | null): string {
  if (pct === null) return "stroke-muted-foreground/30";
  if (pct >= 70) return "stroke-emerald-400";
  if (pct >= 40) return "stroke-sky-400";
  return "stroke-amber-400";
}

function badgeToneClass(pct: number | null): string {
  if (pct === null) return "bg-muted text-muted-foreground";
  if (pct >= 70) return "bg-emerald-500/15 text-emerald-400";
  if (pct >= 40) return "bg-sky-500/15 text-sky-400";
  return "bg-amber-500/15 text-amber-400";
}

function turnItemToolBytes(item: OrchestrationV2TurnItem): number {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
    case "checkpoint":
      return 0;
    case "proposed_plan":
      return utf8Bytes(item.markdown);
    case "todo_list":
      return utf8Bytes(item.steps) + utf8Bytes(item.explanation);
    case "user_input_request":
      return utf8Bytes(item.questions) + utf8Bytes(item.questionAnswer);
    case "file_change":
      return (
        utf8Bytes(item.fileName) +
        utf8Bytes(item.diffStr) +
        utf8Bytes(item.oldStr) +
        utf8Bytes(item.newStr) +
        utf8Bytes(item.changes)
      );
    case "command_execution":
      return utf8Bytes(item.input) + utf8Bytes(item.description) + utf8Bytes(item.output);
    case "file_search":
      return utf8Bytes(item.pattern) + utf8Bytes(item.results);
    case "web_search":
      return utf8Bytes(item.patterns) + utf8Bytes(item.results);
    case "approval_request":
      return utf8Bytes(item.prompt) + utf8Bytes(item.reason) + utf8Bytes(item.options);
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
      return utf8Bytes(item.message);
    case "error":
      return utf8Bytes(item.failure);
    case "compaction":
    case "handoff":
      return utf8Bytes(item.summary);
    case "subagent":
      return utf8Bytes(item.prompt) + utf8Bytes(item.progress) + utf8Bytes(item.result);
    case "dynamic_tool":
      return utf8Bytes(item.toolName) + utf8Bytes(item.input) + utf8Bytes(item.output);
    case "notification":
      return utf8Bytes(item.summary) + utf8Bytes(item.detail);
    case "fork":
    case "thread_created":
      return 0;
    default: {
      const record = item as unknown as Record<string, unknown>;
      return (
        utf8Bytes(record.message) +
        utf8Bytes(record.prompt) +
        utf8Bytes(record.text) +
        utf8Bytes(record.summary) +
        utf8Bytes(record.detail)
      );
    }
  }
}

function computeVisibleStats(
  runs: ReadonlyArray<OrchestrationV2Run>,
  visibleTurnItems: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
) {
  let userMessages = 0;
  let assistantMessages = 0;
  let steps = 0;
  let reasoningSteps = 0;
  let chatBytes = 0;
  let reasoningBytes = 0;
  let toolBytes = 0;

  for (const entry of visibleTurnItems) {
    const item = entry.item;
    switch (item.type) {
      case "user_message":
        userMessages += 1;
        chatBytes += utf8Bytes(item.text);
        if (item.context) toolBytes += utf8Bytes(item.context);
        if (item.attachments.length > 0) toolBytes += utf8Bytes(item.attachments);
        break;
      case "assistant_message":
        assistantMessages += 1;
        chatBytes += utf8Bytes(item.text);
        if (item.attachments && item.attachments.length > 0) {
          toolBytes += utf8Bytes(item.attachments);
        }
        break;
      case "reasoning":
        reasoningSteps += 1;
        reasoningBytes += utf8Bytes(item.text);
        break;
      case "checkpoint":
        break;
      default:
        steps += 1;
        toolBytes += turnItemToolBytes(item);
        break;
    }
  }

  // Derive turn count from actual loaded runs/messages rather than run.ordinal (which may have gaps).
  const turns = Math.max(runs.length, userMessages);
  const bytes = chatBytes + reasoningBytes + toolBytes;
  return {
    turns,
    steps,
    reasoningSteps,
    userMessages,
    assistantMessages,
    chatBytes,
    reasoningBytes,
    toolBytes,
    bytes,
  };
}

function resolveLiveCache(contextWindow: ContextWindowSnapshot | null): CacheMetrics | null {
  if (!contextWindow) return null;
  const last = calcCacheMetrics(contextWindow.lastInputTokens, contextWindow.lastCachedInputTokens);
  if (last && last.total > 0) return last;
  const total = calcCacheMetrics(contextWindow.inputTokens, contextWindow.cachedInputTokens);
  return total && total.total > 0 ? total : null;
}

/**
 * Compact composer footer status strip showing cache hit rate ring,
 * turns & steps count, and visible context size breakdown.
 */
export function ComposerSessionStats({
  environmentId,
  threadRef,
  isServerThread,
  hasMoreHistory,
  runs,
  contextWindow,
  providerInstanceId,
  model,
}: ComposerSessionStatsProps) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const visibleTurnItems = useThreadVisibleTurnItems(threadRef);
  const stats = computeVisibleStats(runs, visibleTurnItems);

  const liveCache = resolveLiveCache(contextWindow);
  const sessionCache = contextWindow
    ? calcCacheMetrics(contextWindow.inputTokens, contextWindow.cachedInputTokens)
    : null;

  const today = useLocalDay();
  const timeZone =
    (typeof Intl !== "undefined" && Intl.DateTimeFormat().resolvedOptions().timeZone) || "UTC";

  const summaryAtom = serverEnvironment.usageSummary({
    environmentId,
    input: {
      sinceDay: today,
      untilDay: today,
      timeZone,
      resolution: "day",
    },
  });
  const summaryResult = useAtomValue(summaryAtom);

  const settledRunCount = runs.reduce(
    (count, run) => (SETTLED_RUN_STATUSES.has(run.status) ? count + 1 : count),
    0,
  );
  const lastSettledCountRef = useRef(settledRunCount);

  useEffect(() => {
    if (liveCache !== null) {
      lastSettledCountRef.current = settledRunCount;
      return;
    }
    if (settledRunCount > lastSettledCountRef.current) {
      lastSettledCountRef.current = settledRunCount;
      appAtomRegistry.refresh(summaryAtom);
      return;
    }
    lastSettledCountRef.current = settledRunCount;
  }, [liveCache, settledRunCount, summaryAtom]);

  useEffect(() => {
    if (liveCache !== null) return;
    const timer = setInterval(() => {
      appAtomRegistry.refresh(summaryAtom);
    }, SUMMARY_REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [liveCache, summaryAtom]);

  const summary = AsyncResult.getOrElse(summaryResult, () => null);
  const summaryCache =
    liveCache === null && summary !== null
      ? aggregateSummaryCache(
          summary.buckets,
          summary.untilDay || summary.sinceDay || today,
          providerInstanceId,
          model,
        )
      : null;

  if (!isServerThread && stats.turns === 0) return null;

  const activeCache = liveCache ?? summaryCache;
  const isSummaryFallback = liveCache === null && summaryCache !== null;
  const hasCacheData = activeCache !== null && activeCache.total > 0;
  const cachePct = hasCacheData ? activeCache.pct : null;
  const dashOffset = hasCacheData
    ? RING_CIRCUMFERENCE * (1 - activeCache.rate)
    : RING_CIRCUMFERENCE;

  const prefix = hasMoreHistory ? "≥" : "";
  const sizeText = formatBytes(stats.bytes);
  const totalBytes = Math.max(1, stats.bytes);
  const chatPct = Math.round((stats.chatBytes / totalBytes) * 100);
  const reasoningPct = Math.round((stats.reasoningBytes / totalBytes) * 100);
  const toolPct = Math.round((stats.toolBytes / totalBytes) * 100);
  const estTokens = Math.round(stats.bytes / 3.5);
  const formattedBytes = `${prefix}${formatLocaleInt(stats.bytes, locale)}`;
  const formattedEstTokens = `~${prefix}${formatLocaleInt(estTokens, locale)}`;
  const contextWindowPct =
    contextWindow?.usedTokens != null &&
    contextWindow.maxTokens != null &&
    contextWindow.maxTokens > 0
      ? Math.round(Math.min(100, (contextWindow.usedTokens / contextWindow.maxTokens) * 100))
      : null;

  return (
    <div
      data-t3-composer-stats="true"
      className="me-2 inline-flex min-w-0 shrink items-center gap-0.5 select-none whitespace-nowrap text-[11px] text-muted-foreground tabular-nums"
    >
      {/* Cache Hit Rate Ring + Popover */}
      <Popover>
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="micro"
              aria-label={
                cachePct !== null
                  ? gt`Cache hit rate ${{ percent: cachePct }}%`
                  : gt`Cache hit rate unavailable`
              }
              className="shrink-0"
            />
          }
        >
          <span className={cn("inline-flex items-center gap-1", !hasCacheData && "opacity-60")}>
            <svg aria-hidden="true" className="size-3.5 shrink-0 -rotate-90" viewBox="0 0 14 14">
              <circle
                cx={7}
                cy={7}
                r={RING_RADIUS}
                className={cn(
                  "fill-none stroke-current/20 stroke-[2.2]",
                  !hasCacheData && "[stroke-dasharray:2.6_2.6]",
                )}
              />
              {hasCacheData ? (
                <circle
                  cx={7}
                  cy={7}
                  r={RING_RADIUS}
                  strokeDasharray={RING_CIRCUMFERENCE}
                  strokeDashoffset={dashOffset}
                  strokeLinecap="round"
                  className={cn(
                    "fill-none stroke-[2.2] transition-[stroke-dashoffset,stroke] duration-200",
                    ringColorClass(cachePct),
                  )}
                />
              ) : null}
            </svg>
            <span>{hasCacheData ? `${cachePct}%` : "—"}</span>
          </span>
        </PopoverTrigger>
        <PopoverPopup align="start" padding="compact" side="top" sideOffset={8} width="sm">
          <div className="text-xs">
            <div className="mb-2 flex items-center justify-between gap-2 border-b border-border/60 pb-1.5">
              <span className="font-semibold text-foreground">
                <T>Cache Hit Rate</T>
              </span>
              <span
                className={cn(
                  "rounded-full px-1.5 py-0.5 font-semibold text-[10.5px]",
                  badgeToneClass(cachePct),
                )}
              >
                {hasCacheData ? `${cachePct}%` : <T>N/A</T>}
              </span>
            </div>

            {hasCacheData ? (
              <div className="space-y-1 text-[11.5px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    {isSummaryFallback ? (
                      activeCache.scope === "model" ? (
                        <T>Today (model) cached / input</T>
                      ) : activeCache.scope === "provider" ? (
                        <T>Today (provider) cached / input</T>
                      ) : (
                        <T>Today (all providers) cached / input</T>
                      )
                    ) : (
                      <T>Cached / input</T>
                    )}
                  </span>
                  <span className="font-medium text-foreground tabular-nums">
                    {formatCompactTokens(activeCache.cached)} /{" "}
                    {formatCompactTokens(activeCache.total)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    <T>Uncached input</T>
                  </span>
                  <span className="font-medium text-foreground tabular-nums">
                    {formatLocaleInt(activeCache.uncached, locale)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    <T>Est. input savings</T>
                  </span>
                  <span className="font-medium text-foreground tabular-nums">
                    ~{activeCache.savingPct}%
                  </span>
                </div>
                {isSummaryFallback && activeCache.models && activeCache.models.length > 0 ? (
                  <div className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-muted-foreground">
                      <T>Model</T>
                    </span>
                    <span className="truncate font-medium text-foreground">
                      {activeCache.models.join(", ")}
                    </span>
                  </div>
                ) : null}
                {!isSummaryFallback &&
                sessionCache &&
                contextWindow?.lastInputTokens != null &&
                sessionCache.total > 0 ? (
                  <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-1">
                    <span className="text-muted-foreground">
                      <T>Session hit rate</T>
                    </span>
                    <span className="font-medium text-foreground tabular-nums">
                      {sessionCache.pct}% ({formatCompactTokens(sessionCache.cached)} /{" "}
                      {formatCompactTokens(sessionCache.total)})
                    </span>
                  </div>
                ) : null}
                {contextWindow?.usedTokens != null &&
                contextWindow.maxTokens != null &&
                contextWindowPct !== null ? (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">
                      <T>Context window</T>
                    </span>
                    <span className="font-medium text-foreground tabular-nums">
                      {formatCompactTokens(contextWindow.usedTokens)} /{" "}
                      {formatCompactTokens(contextWindow.maxTokens)} ({contextWindowPct}%)
                    </span>
                  </div>
                ) : null}
                <p className="pt-1 text-[10.5px] leading-snug text-muted-foreground/80">
                  {isSummaryFallback ? (
                    activeCache.scope === "model" ? (
                      <T>
                        No per-turn cachedInputTokens reported; showing today&apos;s model summary (
                        <Var>{activeCache.day}</Var>).
                      </T>
                    ) : activeCache.scope === "provider" ? (
                      <T>
                        No per-turn cachedInputTokens reported; showing today&apos;s provider
                        summary (<Var>{activeCache.day}</Var>).
                      </T>
                    ) : (
                      <T>
                        No per-turn cachedInputTokens reported; showing today&apos;s summary across
                        all providers (<Var>{activeCache.day}</Var>).
                      </T>
                    )
                  ) : (
                    <T>Savings estimated assuming cache reads cost ~0.1x of uncached input.</T>
                  )}
                </p>
              </div>
            ) : (
              <p className="text-[11px] leading-snug text-muted-foreground">
                <T>No cachedInputTokens reported by this provider yet.</T>
              </p>
            )}
          </div>
        </PopoverPopup>
      </Popover>

      <span aria-hidden="true" className="opacity-40">
        ·
      </span>

      {/* Turns & Steps Badge + Tooltip */}
      <Tooltip>
        <TooltipTrigger
          render={<Button type="button" variant="ghost-muted" size="micro" className="shrink-0" />}
        >
          <T>
            <Var>{stats.turns}</Var>t · <Var>{`${prefix}${stats.steps}`}</Var>s
          </T>
        </TooltipTrigger>
        <TooltipPopup side="top" sideOffset={8}>
          <div className="space-y-0.5 text-[11px]">
            <div>
              <T>
                Turns: <Var>{formatLocaleInt(stats.turns, locale)}</Var> (
                <Var>{formatLocaleInt(stats.userMessages, locale)}</Var> user /{" "}
                <Var>{formatLocaleInt(stats.assistantMessages, locale)}</Var> assistant)
              </T>
            </div>
            <div>
              <T>
                Steps: <Var>{`${prefix}${formatLocaleInt(stats.steps, locale)}`}</Var> (
                <Var>{`${prefix}${formatLocaleInt(stats.reasoningSteps, locale)}`}</Var> reasoning)
              </T>
            </div>
          </div>
        </TooltipPopup>
      </Tooltip>

      <span aria-hidden="true" className="opacity-40">
        ·
      </span>

      {/* Context Size Badge + Breakdown Popover */}
      <Popover>
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="micro"
              aria-label={gt`Context size ${{ size: `${prefix}${sizeText}` }}`}
              className="shrink-0"
            />
          }
        >
          {prefix}
          {sizeText}
        </PopoverTrigger>
        <PopoverPopup align="start" padding="compact" side="top" sideOffset={8} width="sm">
          <div className="text-xs">
            <div className="mb-2 flex items-center justify-between gap-2 border-b border-border/60 pb-1.5">
              <span className="font-semibold text-foreground">
                <T>Context Size</T>
              </span>
              <span className="rounded-full bg-sky-500/15 px-1.5 py-0.5 font-semibold text-[10.5px] text-sky-400">
                {prefix}
                {sizeText}
              </span>
            </div>

            <div className="mb-2 flex h-1.5 w-full overflow-hidden rounded-full bg-muted">
              {stats.chatBytes > 0 ? (
                <div
                  className="h-full bg-violet-400"
                  style={{ width: `${Math.max(2, chatPct)}%` }}
                />
              ) : null}
              {stats.reasoningBytes > 0 ? (
                <div
                  className="h-full bg-sky-400"
                  style={{ width: `${Math.max(2, reasoningPct)}%` }}
                />
              ) : null}
              {stats.toolBytes > 0 ? (
                <div
                  className="h-full bg-emerald-400"
                  style={{ width: `${Math.max(2, toolPct)}%` }}
                />
              ) : null}
            </div>

            <div className="space-y-1 text-[11.5px]">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <span className="size-1.5 rounded-full bg-violet-400" />
                  <T>Messages</T>
                </span>
                <span className="font-medium text-foreground tabular-nums">
                  {formatBytes(stats.chatBytes)} ({chatPct}%)
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <span className="size-1.5 rounded-full bg-sky-400" />
                  <T>Reasoning</T>
                </span>
                <span className="font-medium text-foreground tabular-nums">
                  {formatBytes(stats.reasoningBytes)} ({reasoningPct}%)
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <span className="size-1.5 rounded-full bg-emerald-400" />
                  <T>Tools & attachments</T>
                </span>
                <span className="font-medium text-foreground tabular-nums">
                  {formatBytes(stats.toolBytes)} ({toolPct}%)
                </span>
              </div>

              <div className="mt-1 space-y-1 border-t border-border/50 pt-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    <T>Exact bytes (UTF-8)</T>
                  </span>
                  <span className="font-medium text-foreground tabular-nums">
                    {formattedBytes} B
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    <T>Est. tokens</T>
                  </span>
                  <span className="font-medium text-foreground tabular-nums">
                    {formattedEstTokens}
                  </span>
                </div>
                {contextWindow?.usedTokens != null ? (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">
                      <T>Reported tokens</T>
                    </span>
                    <span className="font-medium text-foreground tabular-nums">
                      {formatLocaleInt(contextWindow.usedTokens, locale)}
                    </span>
                  </div>
                ) : null}
              </div>

              {hasMoreHistory ? (
                <p className="pt-1 text-[10.5px] leading-snug text-muted-foreground/80">
                  <T>Scroll up to load earlier history for full totals.</T>
                </p>
              ) : null}
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </div>
  );
}
