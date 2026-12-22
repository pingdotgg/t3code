import { threadUsageRuns } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import type {
  EnvironmentId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DelegatedTaskUsage,
  ThreadId,
  ThreadLimitShares,
} from "@t3tools/contracts";
import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { formatModelSlugName } from "@t3tools/shared/model";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatPercent } from "@t3tools/shared/usageFormat";
import * as DateTime from "effect/DateTime";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import type { ReactNode } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsControl, ThreadDetailsMoreButton } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_HEADING_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
} from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { userMessagePreview } from "./timelineMinimapItems";

type Tokens = OrchestrationV2DelegatedTaskUsage["tokens"];
type Account = ThreadLimitShares["accounts"][number];
type TurnShares = ThreadLimitShares["turns"][number]["windows"];
type Run = ReturnType<typeof threadUsageRuns>[number];

const RECENT_TURNS = 8;

/** Every number column in the card, so figures line up from the limits down through the turns. */
const FIGURE_CLASS = "w-12 shrink-0 text-end text-xs font-normal text-foreground tabular-nums";

/** An estimate, so it is marked as one and keeps a decimal only while small. */
function formatShare(percent: number, locale: string | undefined) {
  const text = formatPercent(percent / 100, percent >= 10 ? 0 : 1, locale);
  return text.startsWith("<") ? text : `~${text}`;
}

// Providers count cached tokens as part of the input.
function tokenShares({ inputTokens, cachedInputTokens, outputTokens }: Tokens) {
  const cached = Math.min(cachedInputTokens, inputTokens);
  return { cached, fresh: inputTokens - cached, output: outputTokens };
}

/** Bars share the accent colour, so a longer bar always means more tokens or more of a limit. */
function Bar({ percent }: { readonly percent: number }) {
  return percent > 0 ? (
    <span
      aria-hidden
      className="block h-1.5 rounded-full bg-info forced-colors:bg-[Highlight]"
      style={{ width: `max(${percent}%, 3px)` }}
    />
  ) : null;
}

function Rows({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <ul
      aria-label={label}
      className="grid grid-cols-[minmax(4rem,auto)_minmax(0,1fr)_minmax(2.75rem,auto)] gap-x-2.5 text-xs text-foreground/80"
    >
      {children}
    </ul>
  );
}

function Row({
  label,
  bar,
  value,
  tooltip,
}: {
  readonly label: ReactNode;
  readonly bar?: ReactNode;
  readonly value: string;
  readonly tooltip?: ReactNode;
}) {
  const className = "col-span-full grid min-h-5 grid-cols-subgrid items-center";
  const content = (
    <>
      <span className={cn("wrap-break-word", !bar && value.length < 8 && "col-span-2")}>
        {label}
      </span>
      {bar}
      <span
        className={cn(
          "text-end text-foreground tabular-nums",
          !bar && value.length >= 8 && "col-span-2",
        )}
      >
        {value}
      </span>
    </>
  );
  return tooltip ? (
    <Tooltip>
      <TooltipTrigger
        render={
          <li
            tabIndex={0}
            className={cn(
              className,
              "rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            )}
          />
        }
      >
        {content}
      </TooltipTrigger>
      <TooltipPopup side="right" sideOffset={16}>
        {tooltip}
      </TooltipPopup>
    </Tooltip>
  ) : (
    <li className={className}>{content}</li>
  );
}

function TokenRows({ tokens }: { readonly tokens: Tokens }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const shares = tokenShares(tokens);
  const other = tokens.otherUsage;
  const row = (label: string, count: number, part?: string | false) => {
    const share = count / Math.max(1, tokens.totalTokens);
    return (
      <Row
        label={label}
        bar={<Bar percent={share * 100} />}
        value={formatContextWindowTokens(count, locale)}
        tooltip={
          <div className="flex flex-col gap-0.5 tabular-nums">
            <span>
              {gt`${{ count: count.toLocaleString(locale) }} tokens, ${{ share: formatPercent(share, 1, locale) }}`}
            </span>
            {part ? <span>{part}</span> : null}
          </div>
        }
      />
    );
  };
  return (
    <Rows label={gt`Tokens by type`}>
      {row(gt`Cached`, shares.cached)}
      {row(
        gt`New input`,
        shares.fresh,
        tokens.cacheCreationTokens > 0 &&
          gt`${{ count: tokens.cacheCreationTokens.toLocaleString(locale) }} saved to cache`,
      )}
      {row(
        gt`Output`,
        shares.output,
        tokens.reasoningTokens > 0 &&
          gt`${{ count: tokens.reasoningTokens.toLocaleString(locale) }} thinking`,
      )}
      {/* Providers report these beside the turn's own counts, so no total here includes them. */}
      {other ? (
        <Row
          label={gt`Subagents and compaction`}
          value={`+${formatContextWindowTokens(other.inputTokens + other.outputTokens, locale)}`}
        />
      ) : null}
    </Rows>
  );
}

function LimitRow({
  label,
  percent,
  before,
}: {
  readonly label: string;
  readonly percent: number;
  /** What the whole account had used when the turn started. */
  readonly before: number | null;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  return (
    <Row
      label={label}
      bar={
        <span
          aria-hidden
          className="flex h-1.5 overflow-hidden rounded-full bg-foreground/10 forced-colors:outline"
        >
          <span className="bg-foreground/35" style={{ width: `${before ?? 0}%` }} />
          <span
            className="min-w-0.5 bg-info forced-colors:bg-[Highlight]"
            style={{ width: `${percent}%` }}
          />
        </span>
      }
      value={formatShare(percent, locale)}
      tooltip={
        before === null
          ? null
          : gt`The account was at ${{ percent: formatPercent(before / 100, 0, locale) }} when this turn started`
      }
    />
  );
}

function FigureRow({
  label,
  values,
  tooltip,
}: {
  readonly label: string;
  readonly values: ReadonlyArray<{ readonly id: string; readonly value: string }>;
  readonly tooltip?: string;
}) {
  const cells = (
    <>
      <th scope="row" className="h-5 text-start font-normal">
        {label}
      </th>
      {values.map(({ id, value }) => (
        <td key={id} className="w-14.5 text-end text-foreground tabular-nums">
          {value}
        </td>
      ))}
    </>
  );
  return tooltip ? (
    <Tooltip>
      <TooltipTrigger
        render={
          <tr
            tabIndex={0}
            className="outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        {cells}
      </TooltipTrigger>
      <TooltipPopup side="right" sideOffset={16}>
        {tooltip}
      </TooltipPopup>
    </Tooltip>
  ) : (
    <tr>{cells}</tr>
  );
}

function AccountLimits({
  account,
  shares,
}: {
  readonly account: Account;
  readonly shares: ThreadLimitShares;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const { finishedTurns, countedTurns, model, plan } = account;
  const known = account.windows.flatMap(({ share, ...window }) =>
    share ? [{ ...window, ...share }] : [],
  );
  const waiting =
    countedTurns === 0
      ? []
      : account.windows.filter(
          (window) => window.observedPercentagePoints < shares.neededPercentagePoints,
        );
  const tokens = known.flatMap(({ id, tokensPerPercent }) =>
    tokensPerPercent ? [{ id, ...tokensPerPercent }] : [],
  );
  const percent = (value: number) => formatPercent(value / 100, 0, locale);
  const basis = known
    .map(
      (window) =>
        gt`${{ label: window.label }}: learned from ${{ percent: percent(window.observedPercentagePoints) }} of use in the last ${{ days: shares.lookbackDays }} days.`,
    )
    .concat(
      gt`Use outside T3 Code makes these shares read too high.`,
      known.some((window) => window.threadPercent > 100)
        ? gt`Over 100% means the thread used more than one full limit.`
        : [],
    )
    .join(" ");
  const tokenRow = (label: string, kind: "mixed" | "cached" | "newInput" | "output") => (
    <FigureRow
      label={label}
      values={tokens.map((window) => ({
        id: window.id,
        value: formatContextWindowTokens(window[kind], locale),
      }))}
    />
  );
  return (
    <div className="mx-px flex flex-col gap-1 px-2.5 pb-1.5 text-xs text-foreground/80">
      {known.length > 0 ? (
        <table className="w-full">
          <thead>
            <tr className="h-8">
              <th scope="col" className={cn("text-start", THREAD_DETAILS_PANEL_HEADING_CLASS)}>
                {gt`Share of limits`}
              </th>
              {known.map((window) => (
                <th key={window.id} scope="col" className="w-14.5 text-end font-normal">
                  {window.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <FigureRow
              label={gt`This thread`}
              values={known.map((window) => ({
                id: window.id,
                value: formatShare(window.threadPercent, locale),
              }))}
              tooltip={basis}
            />
            <FigureRow
              label={gt`Average turn`}
              values={known.map((window) => ({
                id: window.id,
                value: formatShare(window.averageTurnPercent, locale),
              }))}
            />
          </tbody>
          {tokens.length === known.length ? (
            <tbody>
              <tr>
                <th
                  scope="rowgroup"
                  colSpan={known.length + 1}
                  className="pt-2.5 pb-1 text-start font-normal"
                >
                  <span
                    className={cn("block", THREAD_DETAILS_PANEL_HEADING_CLASS)}
                  >{gt`1% in tokens`}</span>
                  {model === null
                    ? plan
                    : plan === null
                      ? formatModelSlugName(model)
                      : gt`${{ model: formatModelSlugName(model) }} on ${{ plan }}`}
                </th>
              </tr>
              {tokenRow(gt`Mixed like this thread`, "mixed")}
              {tokenRow(gt`Only cached`, "cached")}
              {tokenRow(gt`Only new input`, "newInput")}
              {tokenRow(gt`Only output`, "output")}
            </tbody>
          ) : null}
        </table>
      ) : (
        <span
          className={cn("flex h-8 items-center", THREAD_DETAILS_PANEL_HEADING_CLASS)}
        >{gt`Share of limits`}</span>
      )}
      {waiting.map((window) => (
        <span key={window.id}>
          {gt`${{ label: window.label }} needs ${{ needed: percent(shares.neededPercentagePoints) }} of use to estimate, ${{ seen: percent(window.observedPercentagePoints) }} so far`}
        </span>
      ))}
      {countedTurns < finishedTurns ? (
        <span>
          {gt`Counts ${{ counted: countedTurns }} of ${{ turns: finishedTurns }} turns. The rest have no token count or no known price.`}
        </span>
      ) : null}
    </div>
  );
}

function TurnDetails({
  run,
  shares,
  labels,
}: {
  readonly run: Run;
  readonly shares: TurnShares;
  readonly labels: ReadonlyMap<string, string>;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const { tokens, subscription } = run.usage ?? {};
  const models = tokens?.models ?? [run.modelSelection.model];
  return (
    <div className="flex flex-col gap-3 mx-px ps-6 pe-2.5 pt-1 pb-3">
      {tokens && tokens.status !== "unavailable" ? <TokenRows tokens={tokens} /> : null}
      {shares.length > 0 ? (
        <div className="flex flex-col gap-0.5 text-xs">
          <span className="font-medium text-foreground">{gt`Share of limits`}</span>
          <Rows label={gt`Share of limits`}>
            {shares.map(({ id, percent }) => (
              <LimitRow
                key={id}
                label={labels.get(id) ?? id}
                percent={percent}
                before={
                  subscription?.windows.find((window) => window.id === id)?.beforeUsedPercent ??
                  null
                }
              />
            ))}
          </Rows>
        </div>
      ) : null}
      <Rows label={gt`Turn details`}>
        {models.map((model, index) => (
          <Row
            key={model}
            label={index === 0 ? gt`Model` : null}
            value={formatModelSlugName(model)}
          />
        ))}
        {run.startedAt ? (
          <Row
            label={gt`Started`}
            value={formatDayAwareTimestamp(
              DateTime.formatIso(run.startedAt),
              timestampFormat,
              undefined,
              undefined,
              m,
            )}
          />
        ) : null}
        {run.startedAt && run.completedAt ? (
          <Row
            label={gt`Took`}
            value={formatDuration(
              DateTime.toEpochMillis(run.completedAt) - DateTime.toEpochMillis(run.startedAt),
              m,
            )}
          />
        ) : null}
      </Rows>
    </div>
  );
}

function Turn({
  run,
  prompt,
  full,
  shares,
  labels,
  shareWindowId,
  open,
  onOpenChange,
}: {
  readonly run: Run;
  readonly prompt: string | null;
  readonly shares: TurnShares;
  readonly labels: ReadonlyMap<string, string>;
  /** The limit the list has a column for. */
  readonly shareWindowId: string | undefined;
  /** The token count a full-width bar stands for, so turns compare by length. */
  readonly full: number;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const tokens = run.usage?.tokens;
  const measured = tokens !== undefined && tokens.status !== "unavailable";
  const running = run.completedAt === null;
  const share = shares.find((window) => window.id === shareWindowId);
  const status = running
    ? gt({ context: "turn in progress" })`Running`
    : !measured
      ? gt`Unavailable`
      : tokens.status === "partial"
        ? gt`Partial count`
        : null;
  const summary = (
    <span className="grid min-w-0 flex-1 gap-1 text-start">
      <span className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate">
          {(prompt === null ? null : userMessagePreview(prompt)) ||
            gt`Turn ${{ number: run.ordinal }}`}
        </span>
        {status ? <span className="shrink-0 text-xs font-normal">{status}</span> : null}
        {running ? null : (
          <ChevronDownIcon
            aria-hidden
            className={cn(
              THREAD_DETAILS_PANEL_CHEVRON_CLASS,
              "-me-0.5 -rotate-90 group-aria-expanded/turn:rotate-0",
            )}
          />
        )}
      </span>
      {measured && !running ? (
        <span className="flex items-center gap-2.5">
          <span className="min-w-0 flex-1">
            <Bar percent={(tokens.totalTokens / full) * 100} />
          </span>
          <span className={FIGURE_CLASS}>
            {formatContextWindowTokens(tokens.totalTokens, locale)}
          </span>
          {shareWindowId === undefined ? null : (
            <span className={FIGURE_CLASS}>
              {share ? formatShare(share.percent, locale) : null}
            </span>
          )}
        </span>
      ) : null}
    </span>
  );
  if (running) {
    return (
      <li className={cn(THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS, "flex items-center")}>{summary}</li>
    );
  }
  return (
    <li>
      <Collapsible open={open} onOpenChange={onOpenChange}>
        <CollapsibleTrigger render={<ThreadDetailsControl multiline />} className="group/turn">
          {summary}
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <TurnDetails run={run} shares={shares} labels={labels} />
        </CollapsiblePanel>
      </Collapsible>
    </li>
  );
}

export function ThreadDetailsThreadUsage({
  environmentId,
  threadId,
  threadTokens: tokens,
  runs,
  messages,
  openTurns,
  onTurnOpenChange,
  showsAll,
  onShowsAllChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadTokens: Tokens;
  readonly runs: Parameters<typeof threadUsageRuns>[0];
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly openTurns: Readonly<Record<string, boolean>>;
  readonly onTurnOpenChange: (runId: string, open: boolean) => void;
  readonly showsAll: boolean;
  readonly onShowsAllChange: (showsAll: boolean) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const turns = threadUsageRuns(runs);
  const latest = turns.find((run) => run.completedAt !== null);
  const limits = useEnvironmentQuery(
    latest
      ? serverEnvironment.threadLimitShares(
          { environmentId, input: { threadId } },
          turns.find((run) => run.usage)?.id,
        )
      : null,
  );
  const shares = limits.data;
  const labels = new Map(
    shares?.accounts.flatMap(({ windows }) => windows.map(({ id, label }) => [id, label] as const)),
  );
  const sharesByRun = new Map(shares?.turns.map(({ runId, windows }) => [runId, windows]));
  const column = shares?.accounts[0]?.windows.find((window) => window.share);
  const shown = showsAll ? turns : turns.slice(0, RECENT_TURNS);
  const full = Math.max(1, ...shown.map((run) => run.usage?.tokens.totalTokens ?? 0));
  const measured = tokens.status !== "unavailable";
  const total = formatContextWindowTokens(tokens.totalTokens, locale);
  const promptOf = (run: Run) => {
    const message = messages.findLast((candidate) => candidate.id === run.userMessageId);
    // Wake-ups and workflow scripts are written by T3 Code, not by whoever sent the turn.
    return !message ||
      message.notification ||
      message.delegatedCompletion ||
      message.workflowScript ||
      isAttachmentOnlyBootstrapPrompt(message.text)
      ? null
      : message.text;
  };
  return (
    <>
      <ThreadDetailsSection
        headingId="thread-details-thread-usage-heading"
        title={gt`Tokens in this thread`}
        showHeading={false}
      >
        <div>
          <div
            className={cn(
              THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
              "flex items-center justify-between",
            )}
          >
            <span>{gt`Tokens in this thread`}</span>
            <span className="text-foreground tabular-nums">
              {measured
                ? tokens.status === "partial"
                  ? gt`${{ total }} (partial)`
                  : total
                : latest
                  ? gt`Unavailable`
                  : null}
            </span>
          </div>
          {measured ? (
            <div className="mx-px px-2.5 pb-1">
              <TokenRows tokens={tokens} />
            </div>
          ) : null}
          {shares?.accounts.map((account) => (
            <AccountLimits key={account.providerInstanceId} account={account} shares={shares} />
          ))}
          {limits.error && !shares ? (
            <div
              className={cn(
                THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
                "flex items-center justify-between",
              )}
            >
              <span>{gt`Share of limits`}</span>
              <span className="text-foreground">{gt`Unavailable`}</span>
            </div>
          ) : null}
        </div>
      </ThreadDetailsSection>
      {turns.length > 0 ? (
        <ThreadDetailsSection
          headingId="thread-details-turn-usage-heading"
          title={gt`Turns`}
          showHeading={false}
        >
          <div data-thread-details-usage-list>
            <div className={cn(THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS, "flex items-center")}>
              <span className="min-w-0 flex-1">{gt`Turns`}</span>
              <span className={cn(FIGURE_CLASS, "text-foreground/80")}>{gt`Tokens`}</span>
              {column ? (
                <span className={cn(FIGURE_CLASS, "text-foreground/80")}>{column.label}</span>
              ) : null}
            </div>
            <ul className="flex flex-col">
              {shown.map((run) => (
                <Turn
                  key={run.id}
                  run={run}
                  prompt={promptOf(run)}
                  full={full}
                  shares={sharesByRun.get(run.id) ?? []}
                  labels={labels}
                  shareWindowId={column?.id}
                  open={openTurns[run.id] ?? false}
                  onOpenChange={(open) => onTurnOpenChange(run.id, open)}
                />
              ))}
            </ul>
            {turns.length > RECENT_TURNS ? (
              <ThreadDetailsMoreButton
                expanded={showsAll}
                remaining={turns.length - RECENT_TURNS}
                onToggle={() => onShowsAllChange(!showsAll)}
              />
            ) : null}
          </div>
        </ThreadDetailsSection>
      ) : null}
    </>
  );
}
