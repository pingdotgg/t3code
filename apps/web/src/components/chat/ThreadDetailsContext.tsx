import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type {
  ContextBreakdownDetailGroup,
  ContextBreakdownDetailItem,
  EnvironmentId,
  ThreadContextBreakdown,
  ThreadId,
} from "@t3tools/contracts";
import { ChevronDownIcon } from "~/lib/appIcons";
import { msg, T, useGT, useLocale, useMessages, Var, type Msg } from "gt-react";
import { useState } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  buildContextMeterModel,
  formatContextSegmentPercent,
  FREE_DITHER,
  FREE_SWATCH,
  LIMIT_DITHER,
  type ContextMeterModel,
} from "./ThreadDetailsContext.logic";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const DETAIL_GROUP_ORDER: ReadonlyArray<{
  readonly id: ContextBreakdownDetailGroup;
  readonly label: string | Msg;
}> = [
  { id: "system_prompt", label: msg("System prompt sections") },
  { id: "system_tools", label: msg("System tools") },
  { id: "mcp_tools", label: msg("MCP tools") },
  { id: "mcp_instructions", label: msg("MCP instructions") },
  { id: "memory_files", label: msg("Memory files") },
  { id: "skills", label: msg("Skills") },
  { id: "custom_agents", label: msg("Custom agents") },
];

function formatCost(amount: number, currency: string, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      maximumFractionDigits: 4,
    }).format(amount);
  } catch {
    return `${amount.toFixed(4)} ${currency}`;
  }
}

export function ContextMeterBar({
  model,
  activeSegmentId,
  onActiveSegmentChange,
  showThresholdCaption,
}: {
  readonly model: ContextMeterModel;
  readonly activeSegmentId: string | null;
  readonly onActiveSegmentChange: (segmentId: string | null) => void;
  readonly showThresholdCaption: boolean;
}) {
  const gt = useGT();
  const denominator = model.denominator;
  const compactPercent = model.compactAt !== null ? Math.round(model.compactAt * 100) : null;
  const roundedUsedPercent =
    model.usedPercentage !== null ? Math.round(model.usedPercentage) : undefined;
  const freeTrackStyle =
    model.compactAt !== null ? { ...FREE_DITHER, width: `${model.compactAt * 100}%` } : FREE_DITHER;

  return (
    <div>
      <div className="relative py-0.5" onPointerLeave={() => onActiveSegmentChange(null)}>
        <div
          role="meter"
          aria-label={gt`Context window usage`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={roundedUsedPercent}
          className="relative h-2 overflow-hidden rounded-full bg-track/60"
        >
          {model.compactAt !== null ? (
            <>
              <span
                aria-hidden
                className="absolute inset-y-0 left-0 bg-muted-foreground/35"
                style={freeTrackStyle}
              />
              <span
                aria-hidden
                className="absolute inset-y-0 right-0 bg-error/50"
                style={{ ...LIMIT_DITHER, width: `${(1 - model.compactAt) * 100}%` }}
              />
            </>
          ) : (
            <span
              aria-hidden
              className="absolute inset-0 bg-muted-foreground/35"
              style={freeTrackStyle}
            />
          )}
          <div className="relative flex h-full">
            {denominator !== null
              ? model.segments.map((segment, index) => (
                  <span
                    key={segment.id}
                    className={cn(
                      "h-full min-w-[3px] transition-[width,opacity] duration-500 ease-out motion-reduce:transition-none",
                      index > 0 && "ml-px",
                      segment.colorClass,
                      activeSegmentId !== null && activeSegmentId !== segment.id && "opacity-30",
                    )}
                    onPointerEnter={() => onActiveSegmentChange(segment.id)}
                    style={{ width: `${(segment.tokens / denominator) * 100}%` }}
                  />
                ))
              : null}
          </div>
        </div>
        {model.compactAt !== null ? (
          <span
            aria-hidden
            className="pointer-events-none absolute top-0 bottom-0 w-px -translate-x-1/2 bg-foreground/45"
            style={{ left: `clamp(1px, ${model.compactAt * 100}%, calc(100% - 1px))` }}
          />
        ) : null}
      </div>
      {showThresholdCaption && compactPercent !== null ? (
        <p className="mt-1 text-right text-2xs text-muted-foreground tabular-nums">
          {gt`Compacts at ${{ percent: compactPercent }}%`}
        </p>
      ) : null}
    </div>
  );
}

export function ContextBreakdownList({
  model,
  activeSegmentId,
  onActiveSegmentChange,
}: {
  readonly model: ContextMeterModel;
  readonly activeSegmentId: string | null;
  readonly onActiveSegmentChange: (segmentId: string | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formattingLocale = useFormattingLocale();

  return (
    <dl className="mt-1.5 space-y-0.5 text-xs">
      {model.segments.map((segment) => {
        const share = formatContextSegmentPercent(segment.tokens, model.denominator);
        return (
          <div
            key={segment.id}
            className={cn(
              "flex items-center gap-2 rounded-lg px-2 py-1 transition-colors duration-150",
              activeSegmentId === segment.id && "bg-black/[0.045] dark:bg-white/[0.08]",
            )}
            onPointerEnter={() => onActiveSegmentChange(segment.id)}
            onPointerLeave={() => onActiveSegmentChange(null)}
          >
            <dt className="flex min-w-0 flex-1 items-center gap-2">
              <span aria-hidden className={cn("size-2 shrink-0 rounded-xs", segment.colorClass)} />
              <span className="min-w-0 truncate text-foreground/85">{m(segment.label)}</span>
            </dt>
            <dd className="flex shrink-0 items-center gap-2 tabular-nums">
              <span className="text-muted-foreground">
                {formatContextWindowTokens(segment.tokens, formattingLocale)}
              </span>
              {share !== null ? (
                <span className="w-11 text-right text-muted-foreground/80">{share}</span>
              ) : null}
            </dd>
          </div>
        );
      })}
      {model.freeTokens !== null ? (
        <div className="flex items-center gap-2 px-2 py-1 text-xs">
          <dt className="flex min-w-0 flex-1 items-center gap-2">
            <span
              aria-hidden
              className="size-2 shrink-0 rounded-xs bg-muted-foreground/60"
              style={FREE_SWATCH}
            />
            <span className="min-w-0 truncate text-muted-foreground">
              {gt({ context: "free context window space" })`Free`}
            </span>
          </dt>
          <dd className="flex shrink-0 items-center gap-2 tabular-nums">
            <span className="text-muted-foreground">
              {formatContextWindowTokens(model.freeTokens, formattingLocale)}
            </span>
            {model.denominator !== null ? (
              <span className="w-11 text-right text-muted-foreground/80">
                {formatContextSegmentPercent(model.freeTokens, model.denominator)}
              </span>
            ) : null}
          </dd>
        </div>
      ) : null}
    </dl>
  );
}

export function ThreadContextDetailsDialog({
  open,
  onOpenChange,
  environmentId,
  threadId,
  isServerThread,
  usage,
  initialBreakdown = null,
  canCompact,
  compactDisabled,
  onCompact,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly isServerThread: boolean;
  readonly usage: ContextWindowSnapshot;
  readonly initialBreakdown?: ThreadContextBreakdown | null;
  readonly canCompact: boolean;
  readonly compactDisabled: boolean;
  readonly onCompact: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const formattingLocale = useFormattingLocale();
  const [activeSegmentId, setActiveSegmentId] = useState<string | null>(null);
  const fullQuery = useEnvironmentQuery(
    open && isServerThread && threadId !== null
      ? orchestrationEnvironment.threadContextBreakdown({
          environmentId,
          input: {
            threadId,
            detail: "full",
            revision: usage.updatedAt,
          },
        })
      : null,
  );
  const isPending = fullQuery.isPending;
  const breakdown = fullQuery.data?.breakdown ?? initialBreakdown ?? null;
  const model = buildContextMeterModel({ usage, breakdown });

  const groupedDetails = new Map<ContextBreakdownDetailGroup, Array<ContextBreakdownDetailItem>>();
  for (const item of breakdown?.details ?? []) {
    const existing = groupedDetails.get(item.group);
    if (existing) {
      existing.push(item);
    } else {
      groupedDetails.set(item.group, [item]);
    }
  }

  const usedFormatted = model.usedTokens.toLocaleString(locale);
  const maxFormatted = model.maxTokens !== null ? model.maxTokens.toLocaleString(locale) : null;
  const inputTokens = usage.inputTokens ?? null;
  const cachedInputTokens = usage.cachedInputTokens ?? null;
  const outputTokens = usage.outputTokens ?? null;
  const reasoningOutputTokens = usage.reasoningOutputTokens ?? null;
  const toolUses = usage.toolUses ?? null;
  const cost = usage.cost ?? null;
  const compactionMessage = formatContextWindowCompactionMessage(
    model.autoCompactThreshold,
    m,
    locale,
  );
  const metrics: ReadonlyArray<{ readonly label: string; readonly value: string }> = [
    { label: gt`Used`, value: gt`${{ tokens: usedFormatted }} tokens` },
    ...(maxFormatted !== null
      ? [{ label: gt`Window limit`, value: gt`${{ tokens: maxFormatted }} tokens` }]
      : []),
    ...(model.freeTokens !== null
      ? [
          {
            label: gt`Remaining`,
            value: gt`${{ tokens: model.freeTokens.toLocaleString(locale) }} tokens`,
          },
        ]
      : []),
    ...(model.autoCompactThreshold !== null
      ? [
          {
            label: gt`Auto-compact`,
            value: gt`${{ tokens: model.autoCompactThreshold.toLocaleString(locale) }} tokens`,
          },
        ]
      : []),
    ...(inputTokens !== null
      ? [
          {
            label: gt`Input`,
            value: gt`${{ tokens: inputTokens.toLocaleString(locale) }} tokens`,
          },
        ]
      : []),
    ...(cachedInputTokens !== null
      ? [
          {
            label: gt`Cached input`,
            value:
              inputTokens !== null && inputTokens > 0
                ? `${cachedInputTokens.toLocaleString(locale)} (${Math.round((cachedInputTokens / inputTokens) * 100)}%)`
                : cachedInputTokens.toLocaleString(locale),
          },
        ]
      : []),
    ...(outputTokens !== null
      ? [
          {
            label: gt`Output`,
            value: gt`${{ tokens: outputTokens.toLocaleString(locale) }} tokens`,
          },
        ]
      : []),
    ...(reasoningOutputTokens !== null && reasoningOutputTokens > 0
      ? [
          {
            label: gt`Reasoning`,
            value: gt`${{ tokens: reasoningOutputTokens.toLocaleString(locale) }} tokens`,
          },
        ]
      : []),
    ...(toolUses !== null
      ? [{ label: gt`Tool uses`, value: toolUses.toLocaleString(locale) }]
      : []),
    ...(cost !== null
      ? [{ label: gt`Cost`, value: formatCost(cost.amount, cost.currency, locale) }]
      : []),
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Context details</T>
          </DialogTitle>
          <DialogDescription>
            {model.maxTokens !== null && model.usedPercentage !== null ? (
              <T>
                <Var>{formatContextWindowTokens(model.usedTokens, formattingLocale)}</Var> of{" "}
                <Var>{formatContextWindowTokens(model.maxTokens, formattingLocale)}</Var> tokens
                used (<Var>{Math.round(model.usedPercentage)}%</Var>)
              </T>
            ) : (
              <T>
                <Var>{formatContextWindowTokens(model.usedTokens, formattingLocale)}</Var> tokens
                used
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ContextMeterBar
            model={model}
            activeSegmentId={activeSegmentId}
            onActiveSegmentChange={setActiveSegmentId}
            showThresholdCaption
          />
          <ContextBreakdownList
            model={model}
            activeSegmentId={activeSegmentId}
            onActiveSegmentChange={setActiveSegmentId}
          />
          <p className="text-xs text-muted-foreground">{compactionMessage}</p>
          <div className="grid grid-cols-2 gap-2 pt-3 text-xs sm:grid-cols-3">
            {metrics.map((metric) => (
              <div key={metric.label} className="rounded-lg bg-muted/40 px-2.5 py-2">
                <div className="text-xs text-muted-foreground">{metric.label}</div>
                <div className="mt-0.5 font-medium text-foreground tabular-nums">
                  {metric.value}
                </div>
              </div>
            ))}
          </div>
          {isPending && breakdown === null ? (
            <p className="text-xs text-muted-foreground">
              <T>Loading provider context breakdown…</T>
            </p>
          ) : null}
          {DETAIL_GROUP_ORDER.map((group) => {
            const items = groupedDetails.get(group.id);
            if (!items || items.length === 0) return null;
            return (
              <div key={group.id} className="space-y-1 pt-3">
                <h4 className="text-xs font-medium text-muted-foreground">{m(group.label)}</h4>
                <ul className="space-y-1 text-xs">
                  {items.map((item) => {
                    const share = formatContextSegmentPercent(item.tokens, model.denominator);
                    return (
                      <li
                        key={`${group.id}:${item.name}:${item.secondary ?? ""}`}
                        className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-muted/40"
                      >
                        <span className="min-w-0 flex-1 truncate text-foreground">{item.name}</span>
                        {item.secondary ? (
                          <span className="max-w-32 truncate text-2xs text-muted-foreground">
                            {item.secondary}
                          </span>
                        ) : null}
                        <span className="text-muted-foreground tabular-nums">
                          {formatContextWindowTokens(item.tokens, formattingLocale)}
                        </span>
                        {share !== null ? (
                          <span className="w-11 text-right text-muted-foreground/80 tabular-nums">
                            {share}
                          </span>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
          {!isPending && (breakdown === null || breakdown.details.length === 0) ? (
            <p className="pt-3 text-xs text-muted-foreground">
              <T>
                Detailed prompt, tool, and memory breakdowns appear when supported by an active
                provider session.
              </T>
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          {canCompact ? (
            <Button
              variant="default"
              size="sm-pill"
              disabled={compactDisabled}
              onClick={() => {
                onCompact();
                onOpenChange(false);
              }}
            >
              {gt`Compact now`}
            </Button>
          ) : null}
          <DialogClose render={<Button variant="outline" size="sm-pill" />}>
            {gt`Close`}
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Collapsible context window breakdown meter for the Thread Details card. */
export function ThreadDetailsContext({
  environmentId,
  threadId,
  isServerThread,
  usage,
  compact = false,
  defaultExpanded = !compact,
  canCompact,
  compactDisabled,
  onCompact,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly isServerThread: boolean;
  readonly usage: ContextWindowSnapshot;
  readonly compact?: boolean;
  readonly defaultExpanded?: boolean;
  readonly canCompact: boolean;
  readonly compactDisabled: boolean;
  readonly onCompact: () => void;
}) {
  const gt = useGT();
  const formattingLocale = useFormattingLocale();
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null);
  const [activeSegmentId, setActiveSegmentId] = useState<string | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);

  const expanded = expandedOverride ?? defaultExpanded;

  const summaryQuery = useEnvironmentQuery(
    expanded && isServerThread
      ? orchestrationEnvironment.threadContextBreakdown({
          environmentId,
          input: {
            threadId,
            detail: "summary",
            revision: usage.updatedAt,
          },
        })
      : null,
  );
  const summaryBreakdown = summaryQuery.data?.breakdown ?? null;
  const model = buildContextMeterModel({
    usage,
    breakdown: summaryBreakdown,
  });

  const usedFormatted = formatContextWindowTokens(model.usedTokens, formattingLocale);
  const maxFormatted =
    model.maxTokens !== null ? formatContextWindowTokens(model.maxTokens, formattingLocale) : null;
  const roundedUsedPercent =
    model.usedPercentage !== null ? Math.round(model.usedPercentage) : null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title={gt`Context`}
      showHeading={false}
    >
      <div>
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={
            roundedUsedPercent !== null
              ? gt`Context: ${{ percent: roundedUsedPercent }}% used`
              : gt`Context: ${{ tokens: usedFormatted }} tokens used`
          }
          className="flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 text-xs outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.08]"
          onClick={() => setExpandedOverride(!expanded)}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="font-medium text-foreground/90">{gt`Context`}</span>
            {roundedUsedPercent !== null ? (
              <span
                className={cn(
                  "font-medium tabular-nums",
                  model.tone === "error"
                    ? "text-error-foreground"
                    : model.tone === "warning"
                      ? "text-warning-foreground"
                      : "text-muted-foreground",
                )}
              >
                {gt`${{ percent: roundedUsedPercent }}% used`}
              </span>
            ) : null}
          </span>
          <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground tabular-nums">
            <span>
              {maxFormatted !== null ? `${usedFormatted} / ${maxFormatted}` : usedFormatted}
            </span>
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3.5 transition-transform", !expanded && "-rotate-90")}
            />
          </span>
        </button>

        <div className="px-2.5 pt-1 pb-0.5">
          <ContextMeterBar
            model={model}
            activeSegmentId={activeSegmentId}
            onActiveSegmentChange={setActiveSegmentId}
            showThresholdCaption={expanded}
          />
        </div>

        {expanded ? (
          <div className="px-0.5">
            <ContextBreakdownList
              model={model}
              activeSegmentId={activeSegmentId}
              onActiveSegmentChange={setActiveSegmentId}
            />
            <div className="mt-2 flex items-center justify-between gap-2 px-2 pt-2.5">
              {canCompact ? (
                <Button
                  variant="default"
                  size="sm-pill"
                  disabled={compactDisabled}
                  onClick={onCompact}
                >
                  {gt`Compact now`}
                </Button>
              ) : (
                <span />
              )}
              <Button variant="secondary" size="sm-pill" onClick={() => setDetailsOpen(true)}>
                {gt`Details`}
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {detailsOpen ? (
        <ThreadContextDetailsDialog
          open={detailsOpen}
          onOpenChange={setDetailsOpen}
          environmentId={environmentId}
          threadId={threadId}
          isServerThread={isServerThread}
          usage={usage}
          initialBreakdown={summaryBreakdown}
          canCompact={canCompact}
          compactDisabled={compactDisabled}
          onCompact={onCompact}
        />
      ) : null}
    </ThreadDetailsSection>
  );
}
