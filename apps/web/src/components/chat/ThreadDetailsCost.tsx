import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { formatPercent, formatUsd } from "@t3tools/shared/usageFormat";
import { isModelCostUnknown, type MergedUsage, type ModelTotals } from "@t3tools/shared/usageMerge";
import { msg, part, plural, useGT, useLocale, useMessages } from "gt-react";
import { Fragment, type ReactNode } from "react";

import type {
  ThreadCost,
  ThreadCostGap,
  ThreadCostUnavailableReason,
} from "@t3tools/client-runtime/state/usage";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { useThreadCost } from "../../state/usage";
import { costTypeSegments } from "../usage/usageBreakdown";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const UNAVAILABLE_COPY: Record<ThreadCostUnavailableReason, string> = {
  noAccess: msg("Your session can't read usage"),
  unsupportedServer: msg("Update this server to see thread cost"),
  readFailed: msg("Couldn't read usage"),
  unreadable: msg("Usage for this thread can't be read"),
  noUsage: msg("No usage recorded for this thread yet"),
  unpriced: msg("No known price for these models"),
};

export function ThreadDetailsCost({
  environmentId,
  threadId,
  showTotal,
  showPerModel,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly showTotal: boolean;
  readonly showPerModel: boolean;
}) {
  const gt = useGT();
  const cost = useThreadCost({ environmentId, threadId });
  if (cost === null || (!showTotal && !showPerModel)) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-cost-heading"
      title={gt({ context: "thread cost row label" })`Cost`}
      showHeading={false}
    >
      <CostContent cost={cost} showTotal={showTotal} showPerModel={showPerModel} />
    </ThreadDetailsSection>
  );
}

function CostContent({
  cost,
  showTotal,
  showPerModel,
}: {
  readonly cost: ThreadCost;
  readonly showTotal: boolean;
  readonly showPerModel: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  if (cost.status === "unavailable") {
    return (
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <CostFigureRow
          label={gt({ context: "thread cost row label" })`Cost`}
          value={gt`Unavailable`}
          tooltip={<span className="text-foreground">{m(UNAVAILABLE_COPY[cost.reason])}</span>}
        />
      </div>
    );
  }

  const partial = cost.status === "partial";
  const showTotalCost = showTotal;
  const models = cost.usage.models.toSorted((left, right) => right.costUsd - left.costUsd);
  const gaps = cost.gaps;
  const includeThreadCount = cost.scope.threads > 1;
  return (
    <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
      {showPerModel
        ? models.map((model) => (
            <ModelCostRow key={`${model.provider}:${model.model}`} model={model} />
          ))
        : null}
      {showPerModel && showTotalCost ? (
        <div className="col-span-3 mx-2.5 my-1 border-t border-border/65" />
      ) : null}
      {showTotalCost ? (
        <CostRow
          usage={cost.usage}
          label={
            showPerModel
              ? gt({ context: "thread cost total row label" })`Total`
              : gt({ context: "thread details item: what the thread cost" })`Total cost`
          }
          partial={partial}
          tooltip={
            showPerModel ? (
              <>
                {includeThreadCount ? <ThreadCount count={cost.scope.threads} /> : null}
                {partial ? (
                  <GapReasons
                    gaps={gaps}
                    share={cost.unpricedShare}
                    unreadThreads={cost.scope.unreadThreads}
                  />
                ) : null}
              </>
            ) : (
              <TotalCostTooltip
                usage={cost.usage}
                includeThreadCount={includeThreadCount ? cost.scope.threads : null}
                partial={partial}
                gaps={gaps}
                unpricedShare={cost.unpricedShare}
                unreadThreads={cost.scope.unreadThreads}
              />
            )
          }
        />
      ) : null}
      {showPerModel && !showTotalCost && partial ? (
        <PartialFooter
          gaps={gaps}
          share={cost.unpricedShare}
          unreadThreads={cost.scope.unreadThreads}
        />
      ) : null}
    </div>
  );
}

function CostRow({
  usage,
  label,
  partial,
  tooltip,
}: {
  readonly usage: MergedUsage;
  readonly label: string;
  readonly partial: boolean;
  readonly tooltip: ReactNode;
}) {
  const gt = useGT();
  const locale = useLocale();
  const value = formatCost(usage.costUsd, locale);
  return (
    <CostFigureRow
      label={label}
      ariaValue={partial ? gt`${{ cost: value }} · Partial` : value}
      value={
        <>
          {value}
          {partial ? (
            <span className="ml-1 font-normal text-muted-foreground">{gt`Partial`}</span>
          ) : null}
        </>
      }
      tooltip={tooltip}
    />
  );
}

function CostFigureRow({
  label,
  value,
  ariaValue,
  tooltip,
}: {
  readonly label: string;
  readonly value: ReactNode;
  readonly ariaValue?: string;
  readonly tooltip: ReactNode;
}) {
  const gt = useGT();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            tabIndex={0}
            aria-label={gt`${{ label }}: ${{ value: ariaValue ?? String(value) }}`}
            className="col-span-3 grid h-6 grid-cols-[auto_minmax(3rem,1fr)_auto] items-center gap-x-3 rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]"
          />
        }
      >
        <span className="max-w-28 truncate text-muted-foreground">{label}</span>
        <span className="col-span-2 text-end font-medium tabular-nums text-foreground/80">
          {value}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">{tooltip}</div>
      </TooltipPopup>
    </Tooltip>
  );
}

function TotalCostTooltip({
  usage,
  includeThreadCount,
  partial,
  gaps,
  unpricedShare,
  unreadThreads,
}: {
  readonly usage: MergedUsage;
  readonly includeThreadCount: number | null;
  readonly partial: boolean;
  readonly gaps: ReadonlyArray<ThreadCostGap>;
  readonly unpricedShare: number;
  readonly unreadThreads: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const formattingLocale = useFormattingLocale();
  const value = formatCost(usage.costUsd, locale);
  const tokens = gt`${{ tokens: formatContextWindowTokens(usage.totalTokens, formattingLocale) }} tokens`;
  const parts = costTypeSegments(usage.categoryCost).filter((part) => part.value >= 0.005);
  return (
    <>
      <span className="text-foreground">{gt`Cost: ${{ value }} · API estimate`}</span>
      {parts.length > 0 ? (
        <span className="my-1 grid grid-cols-[1fr_auto] gap-x-6 gap-y-0.5">
          {parts.map((part) => (
            <Fragment key={m(part.label)}>
              <span className="text-muted-foreground">{m(part.label)}</span>
              <span className="text-end text-foreground tabular-nums">
                {formatUsd(part.value, locale)}
              </span>
            </Fragment>
          ))}
        </span>
      ) : null}
      <span className="text-muted-foreground">{tokens}</span>
      {unpricedShare > 0 && !gaps.includes("unpriced") ? (
        <span className="text-muted-foreground">
          {gt`Excludes ${{ share: formatPercent(unpricedShare) }} unpriced records`}
        </span>
      ) : null}
      {includeThreadCount !== null ? <ThreadCount count={includeThreadCount} /> : null}
      {partial ? (
        <GapReasons gaps={gaps} share={unpricedShare} unreadThreads={unreadThreads} />
      ) : null}
    </>
  );
}

function ModelCostRow({ model }: { readonly model: ModelTotals }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const unpriced = isModelCostUnknown(model);
  const parts = unpriced
    ? []
    : costTypeSegments(model.categoryCost)
        .filter((part) => part.value >= 0.005)
        .map((part) => gt`${{ label: m(part.label) }} ${{ value: formatUsd(part.value, locale) }}`);
  return (
    <div className="col-span-3 grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 rounded-lg px-2.5 py-1 text-xs">
      <span className="truncate text-muted-foreground">{model.model}</span>
      <span className="text-end font-medium tabular-nums text-foreground/80">
        {unpriced ? gt`Unpriced` : formatCost(model.costUsd, locale)}
      </span>
      {unpriced || parts.length === 0 ? null : (
        <span className="col-span-2 text-muted-foreground">{parts.join(" · ")}</span>
      )}
    </div>
  );
}

function PartialFooter({
  gaps,
  share,
  unreadThreads,
}: {
  readonly gaps: ReadonlyArray<ThreadCostGap>;
  readonly share: number;
  readonly unreadThreads: number;
}) {
  const gt = useGT();
  return (
    <div className="col-span-3 px-2.5 pt-1 text-xs text-muted-foreground">
      <Tooltip>
        <TooltipTrigger
          render={
            <span tabIndex={0} className="cursor-help outline-none">
              {gt`Partial`}
            </span>
          }
        />
        <TooltipPopup side="left" sideOffset={16}>
          <GapReasons gaps={gaps} share={share} unreadThreads={unreadThreads} />
        </TooltipPopup>
      </Tooltip>
    </div>
  );
}

function GapReasons({
  gaps,
  share,
  unreadThreads,
}: {
  readonly gaps: ReadonlyArray<ThreadCostGap>;
  readonly share: number;
  readonly unreadThreads: number;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-0.5">
      {gaps.map((gap) => (
        <span className="text-muted-foreground" key={gap}>
          {gap === "remoteTasks"
            ? gt`Tasks run in linked environments are not included`
            : gap === "inferredTasks"
              ? gt`Some older tasks are counted from their first run only`
              : gap === "unreadThreads"
                ? gt`${plural(
                    { count: unreadThreads },
                    {
                      one: part`${{ count: unreadThreads }} thread's usage can't be read`,
                      other: part`${{ count: unreadThreads }} threads' usage can't be read`,
                    },
                  )}`
                : gap === "unreadSources"
                  ? gt`Some usage couldn't be read or assigned to this thread`
                  : gt`Excludes ${{ share: formatPercent(share) }} unpriced records`}
        </span>
      ))}
    </div>
  );
}

function ThreadCount({ count }: { readonly count: number }) {
  const gt = useGT();
  return (
    <span className="text-muted-foreground">
      {gt`Includes ${plural({ count }, { one: part`${{ count }} thread`, other: part`${{ count }} threads` })}`}
    </span>
  );
}

/** A cost that rounds to no cents still cost something. */
function formatCost(usd: number, locale: string): string {
  return usd > 0 && usd < 0.005 ? `<${formatUsd(0.01, locale)}` : formatUsd(usd, locale);
}
