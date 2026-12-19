import { useAtomValue } from "@effect/atom-react";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type {
  EnvironmentId,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  UsageBucket,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useMemo } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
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
  readonly isServerThread: boolean;
  readonly hasMoreHistory: boolean;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly visibleTurnItems: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
}

const UTF8_ENCODER = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
const NON_STEP_TYPES = new Set(["user_message", "assistant_message", "reasoning", "checkpoint"]);
const RING_RADIUS = 5.2;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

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

function aggregateSummaryCache(
  buckets: ReadonlyArray<UsageBucket>,
  day: string,
  providerHint: string | null,
  modelHint: string | null,
): CacheMetrics | null {
  if (buckets.length === 0) return null;
  const prov = providerHint?.toLowerCase() ?? "";
  const mod = modelHint?.toLowerCase() ?? "";
  const provKey = prov.split("-")[0] ?? "";

  let pool: ReadonlyArray<UsageBucket> = [];
  let scope: "model" | "provider" | "all" = "all";

  if (provKey && mod) {
    pool = buckets.filter((b) => {
      const bp = b.provider.toLowerCase();
      const bm = b.model.toLowerCase();
      return bp.includes(provKey) && (bm === mod || bm.includes(mod) || mod.includes(bm));
    });
    if (pool.length > 0) scope = "model";
  }
  if (pool.length === 0 && provKey) {
    pool = buckets.filter((b) => b.provider.toLowerCase().includes(provKey));
    if (pool.length > 0) scope = "provider";
  }
  if (pool.length === 0 && mod) {
    pool = buckets.filter((b) => {
      const bm = b.model.toLowerCase();
      return bm === mod || bm.includes(mod) || mod.includes(bm);
    });
    if (pool.length > 0) scope = "model";
  }
  if (pool.length === 0) pool = buckets;

  let uncached = 0;
  let cached = 0;
  let output = 0;
  let reasoning = 0;
  const modelNames = new Set<string>();

  for (const bucket of pool) {
    uncached += bucket.totals.uncachedInputTokens;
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

function computeVisibleStats(
  runs: ReadonlyArray<OrchestrationV2Run>,
  visibleTurnItems: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
) {
  let maxRunOrdinal = 0;
  for (const run of runs) {
    if (Number.isFinite(run.ordinal) && run.ordinal > maxRunOrdinal) {
      maxRunOrdinal = run.ordinal;
    }
  }

  let userMessages = 0;
  let assistantMessages = 0;
  let steps = 0;
  let reasoningSteps = 0;
  let chatBytes = 0;
  let reasoningBytes = 0;
  let toolBytes = 0;

  for (const entry of visibleTurnItems) {
    const item = entry.item as unknown as Record<string, unknown>;
    const type = typeof item.type === "string" ? item.type : "";
    if (type === "user_message") {
      userMessages += 1;
      chatBytes += utf8Bytes(item.text);
      if (Array.isArray(item.attachments)) toolBytes += utf8Bytes(item.attachments);
    } else if (type === "assistant_message") {
      assistantMessages += 1;
      chatBytes += utf8Bytes(item.text);
    } else if (type === "reasoning") {
      reasoningSteps += 1;
      reasoningBytes += utf8Bytes(item.text);
    } else if (type !== "checkpoint") {
      if (!NON_STEP_TYPES.has(type)) steps += 1;
      toolBytes +=
        utf8Bytes(item.toolName) +
        utf8Bytes(item.title) +
        utf8Bytes(item.text) +
        utf8Bytes(item.input) +
        utf8Bytes(item.output) +
        utf8Bytes(item.fileName) +
        utf8Bytes(item.diffStr) +
        utf8Bytes(item.content) +
        utf8Bytes(item.summary) +
        utf8Bytes(item.detail) +
        utf8Bytes(item.result) +
        utf8Bytes(item.error);
    }
  }

  const turns = Math.max(maxRunOrdinal, runs.length, userMessages);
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

/**
 * Compact composer footer status strip showing cache hit rate ring,
 * turns & steps count, and visible context size breakdown.
 */
export function ComposerSessionStats({
  environmentId,
  isServerThread,
  hasMoreHistory,
  runs,
  visibleTurnItems,
  contextWindow,
  providerInstanceId,
  model,
}: ComposerSessionStatsProps) {
  const locale = useFormattingLocale();
  const isZh = locale.toLowerCase().startsWith("zh");

  const stats = useMemo(
    () => computeVisibleStats(runs, visibleTurnItems),
    [runs, visibleTurnItems],
  );

  const liveCache = useMemo(() => {
    if (!contextWindow) return null;
    const last = calcCacheMetrics(
      contextWindow.lastInputTokens,
      contextWindow.lastCachedInputTokens,
    );
    if (last && last.total > 0) return last;
    const total = calcCacheMetrics(contextWindow.inputTokens, contextWindow.cachedInputTokens);
    return total && total.total > 0 ? total : null;
  }, [contextWindow]);

  const sessionCache = useMemo(
    () =>
      contextWindow
        ? calcCacheMetrics(contextWindow.inputTokens, contextWindow.cachedInputTokens)
        : null,
    [contextWindow],
  );

  const today = useMemo(() => localDayString(), []);
  const timeZone = useMemo(
    () =>
      (typeof Intl !== "undefined" && Intl.DateTimeFormat().resolvedOptions().timeZone) || "UTC",
    [],
  );

  const summaryResult = useAtomValue(
    serverEnvironment.usageSummary({
      environmentId,
      input: {
        sinceDay: today,
        untilDay: today,
        timeZone,
        resolution: "day",
      },
    }),
  );

  const summaryCache = useMemo(() => {
    if (liveCache !== null) return null;
    const summary = AsyncResult.getOrElse(summaryResult, () => null);
    if (!summary) return null;
    return aggregateSummaryCache(
      summary.buckets,
      summary.untilDay || summary.sinceDay || today,
      providerInstanceId,
      model,
    );
  }, [liveCache, summaryResult, today, providerInstanceId, model]);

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

  return (
    <div
      data-t3-composer-stats="true"
      className="me-2 inline-flex min-w-0 shrink items-center gap-1 select-none whitespace-nowrap font-medium text-[11px] text-muted-foreground tabular-nums"
    >
      {/* Cache Hit Rate Ring + Popover */}
      <Popover>
        <PopoverTrigger
          aria-label={
            hasCacheData
              ? isZh
                ? `缓存命中率 ${cachePct}%`
                : `Cache hit rate ${cachePct}%`
              : isZh
                ? "缓存命中率暂无数据"
                : "Cache hit rate unavailable"
          }
          className={cn(
            "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-transparent px-1.5 py-0.5 transition-colors hover:border-border/60 hover:bg-accent/60 hover:text-foreground",
            !hasCacheData && "opacity-60",
          )}
        >
          <svg
            aria-hidden="true"
            className="size-3.5 shrink-0 -rotate-90"
            viewBox="0 0 14 14"
          >
            <circle
              cx={7}
              cy={7}
              r={RING_RADIUS}
              className={cn("fill-none stroke-current/20 stroke-[2.2]", !hasCacheData && "[stroke-dasharray:2.6_2.6]")}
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
        </PopoverTrigger>
        <PopoverPopup
          align="start"
          padding="compact"
          side="top"
          sideOffset={8}
          width="sm"
          className="text-xs"
        >
          <div className="mb-2 flex items-center justify-between gap-2 border-b border-border/60 pb-1.5">
            <span className="font-semibold text-foreground">
              {isZh ? "缓存命中率" : "Cache Hit Rate"}
            </span>
            <span
              className={cn(
                "rounded-full px-1.5 py-0.5 font-semibold text-[10.5px]",
                badgeToneClass(cachePct),
              )}
            >
              {hasCacheData ? `${cachePct}%` : isZh ? "暂无数据" : "N/A"}
            </span>
          </div>

          {hasCacheData ? (
            <div className="space-y-1 text-[11.5px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  {isSummaryFallback
                    ? isZh
                      ? activeCache.scope === "model"
                        ? "今日该模型命中 / 输入"
                        : "今日通道命中 / 输入"
                      : "Today cached / input"
                    : isZh
                      ? "命中 / 总输入"
                      : "Cached / input"}
                </span>
                <span className="font-medium text-foreground tabular-nums">
                  {formatCompactTokens(activeCache.cached)} / {formatCompactTokens(activeCache.total)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  {isZh ? "未命中输入" : "Uncached input"}
                </span>
                <span className="font-medium text-foreground tabular-nums">
                  {activeCache.uncached.toLocaleString(locale)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  {isZh ? "预估节省（输入成本）" : "Est. input savings"}
                </span>
                <span className="font-medium text-foreground tabular-nums">
                  ~{activeCache.savingPct}%
                </span>
              </div>
              {isSummaryFallback && activeCache.models && activeCache.models.length > 0 ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="shrink-0 text-muted-foreground">
                    {isZh ? "统计模型" : "Model"}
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
                    {isZh ? "累计命中率" : "Session hit rate"}
                  </span>
                  <span className="font-medium text-foreground tabular-nums">
                    {sessionCache.pct}% ({formatCompactTokens(sessionCache.cached)} /{" "}
                    {formatCompactTokens(sessionCache.total)})
                  </span>
                </div>
              ) : null}
              {contextWindow?.usedTokens != null &&
              contextWindow.maxTokens != null &&
              contextWindow.maxTokens > 0 ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    {isZh ? "上下文窗口" : "Context window"}
                  </span>
                  <span className="font-medium text-foreground tabular-nums">
                    {formatCompactTokens(contextWindow.usedTokens)} /{" "}
                    {formatCompactTokens(contextWindow.maxTokens)} (
                    {Math.round(
                      Math.min(100, (contextWindow.usedTokens / contextWindow.maxTokens) * 100),
                    )}
                    %)
                  </span>
                </div>
              ) : null}
              <p className="pt-1 text-[10.5px] leading-snug text-muted-foreground/80">
                {isSummaryFallback
                  ? isZh
                    ? `当前通道单轮未推送 cachedInputTokens，已自动回退至今日用量汇总 (${activeCache.day})。`
                    : `No per-turn cachedInputTokens reported; showing today's usage summary (${activeCache.day}).`
                  : isZh
                    ? "按缓存读取约为原价 0.1x 估算节省比例。"
                    : "Savings estimated assuming cache reads cost ~0.1x of uncached input."}
              </p>
            </div>
          ) : (
            <p className="text-[11px] leading-snug text-muted-foreground">
              {isZh
                ? "当前模型/通道尚未返回 cachedInputTokens 字段。"
                : "No cachedInputTokens reported by this provider yet."}
            </p>
          )}
        </PopoverPopup>
      </Popover>

      <span aria-hidden="true" className="opacity-40">
        ·
      </span>

      {/* Turns & Steps Badge + Tooltip */}
      <Tooltip>
        <TooltipTrigger className="shrink-0 cursor-default px-1 py-0.5 transition-colors hover:text-foreground">
          {isZh
            ? `${stats.turns} 轮 · ${prefix}${stats.steps} 步`
            : `${stats.turns}t · ${prefix}${stats.steps}s`}
        </TooltipTrigger>
        <TooltipPopup side="top" sideOffset={8}>
          <div className="space-y-0.5 text-[11px]">
            <div>
              {isZh
                ? `对话轮数：${stats.turns}（提问 ${stats.userMessages} / 回复 ${stats.assistantMessages}）`
                : `Turns: ${stats.turns} (${stats.userMessages} user / ${stats.assistantMessages} assistant)`}
            </div>
            <div>
              {isZh
                ? `执行步数：${prefix}${stats.steps}（思考 ${prefix}${stats.reasoningSteps}）`
                : `Steps: ${prefix}${stats.steps} (${prefix}${stats.reasoningSteps} reasoning)`}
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
          aria-label={isZh ? `上下文体积 ${prefix}${sizeText}` : `Context size ${prefix}${sizeText}`}
          className="shrink-0 cursor-pointer rounded-md border border-transparent px-1.5 py-0.5 transition-colors hover:border-border/60 hover:bg-accent/60 hover:text-foreground"
        >
          {prefix}
          {sizeText}
        </PopoverTrigger>
        <PopoverPopup
          align="start"
          padding="compact"
          side="top"
          sideOffset={8}
          width="sm"
          className="text-xs"
        >
          <div className="mb-2 flex items-center justify-between gap-2 border-b border-border/60 pb-1.5">
            <span className="font-semibold text-foreground">
              {isZh ? "上下文体积" : "Context Size"}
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
                {isZh ? "对话历史" : "Messages"}
              </span>
              <span className="font-medium text-foreground tabular-nums">
                {formatBytes(stats.chatBytes)} ({chatPct}%)
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <span className="size-1.5 rounded-full bg-sky-400" />
                {isZh ? "思考过程" : "Reasoning"}
              </span>
              <span className="font-medium text-foreground tabular-nums">
                {formatBytes(stats.reasoningBytes)} ({reasoningPct}%)
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <span className="size-1.5 rounded-full bg-emerald-400" />
                {isZh ? "工具与附件" : "Tools & attachments"}
              </span>
              <span className="font-medium text-foreground tabular-nums">
                {formatBytes(stats.toolBytes)} ({toolPct}%)
              </span>
            </div>

            <div className="mt-1 space-y-1 border-t border-border/50 pt-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  {isZh ? "精确字节数 (UTF-8)" : "Exact bytes (UTF-8)"}
                </span>
                <span className="font-medium text-foreground tabular-nums">
                  {prefix}
                  {stats.bytes.toLocaleString(locale)} B
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  {isZh ? "估算 token" : "Est. tokens"}
                </span>
                <span className="font-medium text-foreground tabular-nums">
                  ~{prefix}
                  {estTokens.toLocaleString(locale)}
                </span>
              </div>
              {contextWindow?.usedTokens != null ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    {isZh ? "通道实报 token" : "Reported tokens"}
                  </span>
                  <span className="font-medium text-foreground tabular-nums">
                    {contextWindow.usedTokens.toLocaleString(locale)}
                  </span>
                </div>
              ) : null}
            </div>

            {hasMoreHistory ? (
              <p className="pt-1 text-[10.5px] leading-snug text-muted-foreground/80">
                {isZh
                  ? "尚有更早历史未展开，向上滚动加载后可补齐全量统计。"
                  : "Scroll up to load earlier history for full totals."}
              </p>
            ) : null}
          </div>
        </PopoverPopup>
      </Popover>
    </div>
  );
}
