import type { EnvironmentId, OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { keptProviderTurns } from "@t3tools/client-runtime/state/context-window";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useState, type ReactNode } from "react";

import { ChevronDownIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { useChildThreadInputs, useQuietThreadProjection } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  formatUsd,
  parsePriceTable,
  addLiveTurns,
  liveTurnsOf,
  mergeTotals,
  priceThread,
  sumThreadTotals,
  type CostParts,
  type PriceTable,
  type ThreadCost,
  type LiveTurn,
  type ThreadTotals,
} from "./ThreadDetailsTotals.logic";
import {
  observeLiveTurns,
  reportThreadTotals,
  saveThreadCost,
  useLiveEstimates,
  useReportedTotals,
} from "./threadCostStore";

const PRICES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const CACHE_KEY = "custom-ui:litellm-prices:v1";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

let pricePromise: Promise<PriceTable> | null = null;

function loadPrices(): Promise<PriceTable> {
  pricePromise ??= (async () => {
    try {
      const cached = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null") as {
        at: number;
        doc: unknown;
      } | null;
      if (cached && Date.now() - cached.at < CACHE_TTL_MS) return parsePriceTable(cached.doc);
    } catch {
      // Storage can be unavailable; fall through to the network.
    }
    const response = await fetch(PRICES_URL);
    if (!response.ok) throw new Error(`prices ${response.status}`);
    const doc: unknown = await response.json();
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), doc }));
    } catch {
      // Too large or blocked: the table still works for this session.
    }
    return parsePriceTable(doc);
  })().catch((error) => {
    pricePromise = null;
    throw error;
  });
  return pricePromise;
}

export function usePriceTable(): PriceTable | null {
  const [table, setTable] = useState<PriceTable | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the shared LiteLLM price table (network + localStorage cache) while mounted.
  useEffect(() => {
    let live = true;
    loadPrices().then(
      (next) => live && setTable(next),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);
  return table;
}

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

function useNowSeconds(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a one-second timer that ticks the cache countdown while mounted.
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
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
  const now = useNowSeconds(expiresAt !== null);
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
          <span className="relative flex size-1.5 shrink-0">
            {closing ? (
              <span className="animate-status-ping absolute inline-flex size-full rounded-full bg-warning opacity-60" />
            ) : null}
            <span
              className={cn(
                "relative inline-flex size-1.5 rounded-full",
                warm ? (closing ? "bg-warning" : "bg-success") : "bg-muted-foreground/60",
              )}
            />
          </span>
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

type ThreadLike = Pick<OrchestrationV2ThreadShell, "id" | "title" | "lineage" | "modelSelection">;

interface SubagentRef {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly title: string;
  readonly model: string;
}

/** Every subagent thread under `rootId`, nested ones included, from the family and live shells. */
function collectSubagents(
  environmentId: EnvironmentId,
  rootId: ThreadId,
  threads: ReadonlyArray<ThreadLike>,
): SubagentRef[] {
  const byParent = new Map<string, ThreadLike[]>();
  for (const thread of threads) {
    if (thread.lineage.relationshipToParent !== "subagent") continue;
    const parent = thread.lineage.parentThreadId;
    if (parent === null) continue;
    byParent.set(parent, [...(byParent.get(parent) ?? []), thread]);
  }
  const found: SubagentRef[] = [];
  const queue: string[] = [rootId];
  const seen = new Set<string>(queue);
  while (queue.length > 0) {
    for (const thread of byParent.get(queue.shift()!) ?? []) {
      if (seen.has(thread.id)) continue;
      seen.add(thread.id);
      queue.push(thread.id);
      found.push({
        environmentId,
        id: thread.id,
        title: thread.title,
        model: thread.modelSelection.model,
      });
    }
  }
  return found;
}

/** Loads one subagent thread and hands its totals to the store; it draws nothing itself. */
function ChildAgentReporter({
  environmentId,
  threadId,
  model,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly model: string;
}) {
  const detail = useQuietThreadProjection(scopeThreadRef(environmentId, threadId));
  const projection = detail?.projection ?? null;
  const turns = projection ? keptProviderTurns(projection) : null;
  const liveTurns = turns ? liveTurnsOf(turns) : [];
  const estimates = useLiveEstimates();
  const totals = turns
    ? addLiveTurns(sumThreadTotals(turns, model), liveTurns, estimates, model)
    : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records this subagent's in-flight usage snapshots in the shared live store.
  useEffect(() => {
    observeLiveTurns(liveTurns);
  }, [liveTurns]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands this subagent thread's totals to the parent card through the shared store.
  useEffect(() => {
    if (totals)
      reportThreadTotals(scopedThreadKey(scopeThreadRef(environmentId, threadId)), totals);
  }, [environmentId, threadId, totals]);

  return null;
}

function AgentBreakdown({
  subagents,
  totals,
  cost,
  totalUsd,
  prices,
}: {
  readonly subagents: ReadonlyArray<SubagentRef>;
  readonly totals: ThreadTotals;
  readonly cost: ThreadCost | null;
  readonly totalUsd: number;
  readonly prices: PriceTable | null;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const reported = useReportedTotals();
  const hasOther = totals.otherInputTokens + totals.otherOutputTokens > 0;
  if (!hasOther && subagents.length === 0) return null;

  const otherTokens = totals.otherInputTokens + totals.otherOutputTokens;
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
  const threads = subagents.flatMap((thread) => {
    const entry = reported.get(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
    if (!entry || entry.turns === 0) return [];
    return [
      {
        key: thread.id,
        label: thread.title,
        usd: prices ? priceThread(entry, prices).usd : 0,
        tokens: entry.totalTokens,
      },
    ];
  });
  segments.push(...threads.toSorted((a, b) => b.usd - a.usd));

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
      {/* Reporters stay mounted while collapsed: they feed the spend figure above. */}
      {subagents.map((thread) => (
        <ChildAgentReporter
          key={thread.id}
          environmentId={thread.environmentId}
          threadId={thread.id}
          model={thread.model}
        />
      ))}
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
  totals: settled,
  liveTurns,
  model,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly totals: ThreadTotals;
  readonly liveTurns: ReadonlyArray<LiveTurn>;
  readonly model: string | null;
}) {
  const gt = useGT();
  const prices = usePriceTable();
  const estimates = useLiveEstimates();
  const totals = addLiveTurns(settled, liveTurns, estimates, model);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records this thread's in-flight usage snapshots in the shared live store.
  useEffect(() => {
    observeLiveTurns(liveTurns);
  }, [liveTurns]);

  const children = useChildThreadInputs(scopeThreadRef(environmentId, threadId));
  // Shells leave out idle subagents, so the thread family fills in the finished ones.
  const family = useEnvironmentQuery(
    orchestrationEnvironment.threadFamily({ environmentId, input: { threadId } }),
  );
  const liveCount = children.length;
  const refreshFamily = family.refresh;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refetches the server's thread family when a subagent starts, so finished ones stay counted.
  useEffect(() => {
    if (liveCount > 0) refreshFamily();
  }, [liveCount, refreshFamily]);

  const known = new Map<string, ThreadLike>();
  for (const thread of family.data?.threads ?? []) known.set(thread.id, thread);
  for (const thread of children) known.set(thread.id, thread);
  const subagents = collectSubagents(environmentId, threadId, [...known.values()]);
  const reported = useReportedTotals();
  const loaded = subagents.flatMap((thread) => {
    const entry = reported.get(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
    return entry ? [entry] : [];
  });
  // The cost bar and cache status describe this thread; spend and models add its subagent threads.
  const combined = loaded.reduce(mergeTotals, totals);
  const cost = prices ? priceThread(totals, prices) : null;
  const combinedCost = prices ? priceThread(combined, prices) : null;
  const approx = combined.partial || (combinedCost?.unpriced.length ?? 0) > 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the computed spend into the persisted cost store that the sidebar reads.
  useEffect(() => {
    if (!combinedCost || combined.turns === 0) return;
    saveThreadCost(scopedThreadKey(scopeThreadRef(environmentId, threadId)), {
      usd: combinedCost.usd,
      tokens: combined.totalTokens,
      approx,
    });
  }, [approx, combinedCost, environmentId, threadId, combined.totalTokens, combined.turns]);

  const notes = [
    combined.partial ? gt`Some turns reported no usage, so totals may undercount.` : null,
    combinedCost && combinedCost.unpriced.length > 0
      ? gt`No list price for ${{ models: combinedCost.unpriced.join(", ") }}, counted as $0.`
      : null,
    loaded.length < subagents.length
      ? gt`${{ loaded: loaded.length }} of ${{ total: subagents.length }} subagent threads have loaded.`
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
                {combinedCost ? formatUsd(combinedCost.usd) : "…"}
              </span>
              <span className="text-2xs text-muted-foreground tabular-nums">
                {combined.turns === 1
                  ? gt`${{ tokens: compact.format(combined.totalTokens) }} tokens · ${{ turns: combined.turns }} turn`
                  : gt`${{ tokens: compact.format(combined.totalTokens) }} tokens · ${{ turns: combined.turns }} turns`}
              </span>
            </div>
          </Hint>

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
