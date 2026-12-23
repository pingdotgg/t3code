import type { PullRequestAction } from "@t3tools/contracts";
import { type EnvironmentPullRequestEntry } from "@t3tools/client-runtime/pull-request-list-merge";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { T, useGT, useMessages } from "gt-react";
import { EyeIcon, SearchIcon, type LucideIcon } from "lucide-react";
import { PullRequestChangeBreakdownStat } from "./PullRequestChangeBreakdownStat";
import { PullRequestStackPopover } from "./PullRequestStackPopover";
import {
  PullRequestSpeedActions,
  type PullRequestSpeedActionResult,
} from "./PullRequestSpeedActions";
import { memo, type ReactNode, type RefCallback } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { getSourceControlPresentationForKind } from "~/sourceControlPresentation";

import { PullRequestChecksPopover } from "./PullRequestChecksPopover";
import { PullRequestGlyph, type PullRequestGlyphIcon } from "./pullRequestIcons";
import { pullRequestPanelReference } from "./usePullRequestDetail";
import { openOnHostLabel, showPullRequestLinkContextMenu } from "./pullRequestLinkContextMenu";
import {
  PULL_REQUEST_PAGE_ROW_CLASS,
  PULL_REQUEST_ROW_CLASS,
  PULL_REQUEST_ROW_NUMBER_CLASS,
  PullRequestRowAuthor,
  PullRequestRowGlyph,
  PullRequestRowLines,
} from "./PullRequestListRow";
import { PullRequestPrivateMark } from "./PullRequestDetailLayout";
import {
  PullRequestDiffStat,
  PullRequestLabelChip,
  pullRequestChecksStatePresentation,
  resolvePullRequestConflict,
  resolvePullRequestState,
  reviewDecisionPresentation,
} from "./pullRequestPresentation";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const LABEL_SLOTS = [
  { overflow: "@xl/pr-row-meta:hidden" },
  { overflow: "@3xl/pr-row-meta:hidden" },
  { overflow: "" },
] as const;

function PullRequestRowLabels({ labels }: { labels: EnvironmentPullRequestEntry["labels"] }) {
  if (labels.length === 0) return null;
  return (
    <span className="flex min-w-0 items-center gap-1">
      {LABEL_SLOTS.map((slot, index) => {
        const label = labels[index];
        if (!label) return null;
        const remaining = labels.length - index - 1;
        return (
          <PullRequestLabelChip
            key={label.name}
            label={label}
            className={
              index === 0
                ? ""
                : index === 1
                  ? "hidden @xl/pr-row-meta:inline-flex"
                  : "hidden @3xl/pr-row-meta:inline-flex"
            }
          >
            {remaining > 0 ? (
              <span className={cn("shrink-0", slot.overflow)}>+{remaining}</span>
            ) : null}
          </PullRequestLabelChip>
        );
      })}
    </span>
  );
}

function PullRequestRowStatusWord({
  Icon,
  toneClassName,
  children,
}: {
  Icon: LucideIcon | PullRequestGlyphIcon;
  toneClassName?: string;
  children: ReactNode;
}) {
  return (
    <span className="flex min-w-0 items-center gap-1">
      <Icon aria-hidden className={cn("size-3 shrink-0", toneClassName)} />
      <span className="truncate">{children}</span>
    </span>
  );
}

/** The checks popover trigger's words, for a dormant row. */
function PullRequestRowChecksWord({
  checksState,
  label,
}: {
  checksState: NonNullable<EnvironmentPullRequestEntry["checksState"]>;
  label: ReactNode;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const presentation = pullRequestChecksStatePresentation(checksState, resolve);
  return (
    <span className="inline-flex min-w-0 shrink items-center gap-1">
      <presentation.Icon
        aria-hidden
        className={cn("size-3 shrink-0", presentation.toneClassName)}
      />
      {label}
      <span className="sr-only">{gt`Checks: ${{ summary: presentation.label }}`}</span>
    </span>
  );
}

/** The stack menu trigger's words, for a dormant row. */
function PullRequestRowStackWord({
  membership,
}: {
  membership: NonNullable<EnvironmentPullRequestEntry["stack"]>;
}) {
  const gt = useGT();
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs font-normal text-muted-foreground">
      <PullRequestGlyph.stack aria-hidden className="size-3" />
      <span aria-hidden>
        {membership.position}/{membership.size}
      </span>
      <span className="sr-only">
        {gt`Stack ${{ number: membership.number }}, layer ${{ position: membership.position }} of ${{ size: membership.size }}`}
      </span>
    </span>
  );
}

/**
 * What an open pull request waits on, in words: failing checks first, then conflicts, requested
 * changes, a draft, your review, running checks, a missing review, and last ready or passing.
 * Null when there is nothing to say, so the row keeps its time-only layout.
 */
function pullRequestRowStatus(
  entry: EnvironmentPullRequestEntry,
  resolve: MessageResolver,
  dormant: boolean,
) {
  if (entry.state !== "open") return null;
  const checks = (label: ReactNode) =>
    entry.checksState === undefined ? null : dormant ? (
      <PullRequestRowChecksWord
        checksState={entry.checksState}
        label={<span className="truncate">{label}</span>}
      />
    ) : (
      <PullRequestChecksPopover
        checksState={entry.checksState}
        environmentId={entry.environmentId}
        reference={{
          ...pullRequestPanelReference({ ...entry, host: entry.host.toLowerCase() }),
          allowStale: false,
        }}
        label={<span className="truncate">{label}</span>}
      />
    );
  if (entry.checksState === "failing") return checks(<T>Checks failing</T>);
  // A draft's conflict outranks the draft here; the shared resolver hides it for other callers.
  const conflict = resolvePullRequestConflict({ ...entry, isDraft: false }, resolve);
  if (conflict) {
    return (
      <SharedTooltipTrigger
        render={<span className="flex min-w-0 items-center gap-1" />}
        label={conflict.label}
      >
        <conflict.Icon aria-hidden className={cn("size-3 shrink-0", conflict.toneClassName)} />
        <span className="truncate">{conflict.label}</span>
      </SharedTooltipTrigger>
    );
  }
  const review =
    entry.reviewDecision === undefined ? null : reviewDecisionPresentation(entry.reviewDecision);
  if (review && entry.reviewDecision === "changes-requested") {
    return (
      <PullRequestRowStatusWord Icon={review.Icon} toneClassName={review.toneClassName}>
        {resolve(review.label)}
      </PullRequestRowStatusWord>
    );
  }
  if (entry.isDraft) {
    const draft = resolvePullRequestState(entry, resolve);
    return (
      <PullRequestRowStatusWord Icon={draft.Icon} toneClassName={draft.toneClassName}>
        {draft.label}
      </PullRequestRowStatusWord>
    );
  }
  if (entry.viewerReviewRequested) {
    return (
      <PullRequestRowStatusWord Icon={EyeIcon}>
        <T>Your review</T>
      </PullRequestRowStatusWord>
    );
  }
  if (entry.checksState === "pending") return checks(<T>Checks running</T>);
  if (review && entry.reviewDecision === "review-required") {
    return (
      <PullRequestRowStatusWord Icon={review.Icon} toneClassName={review.toneClassName}>
        <T>Review required</T>
      </PullRequestRowStatusWord>
    );
  }
  if (review && entry.reviewDecision === "approved") {
    return (
      checks(<T>Ready to merge</T>) ?? (
        <PullRequestRowStatusWord Icon={review.Icon} toneClassName={review.toneClassName}>
          {resolve(review.label)}
        </PullRequestRowStatusWord>
      )
    );
  }
  return checks(<T>Checks passing</T>);
}

export type PullRequestRowTarget = Pick<
  EnvironmentPullRequestEntry,
  "environmentId" | "projectId" | "host" | "repository" | "number"
>;

function PullRequestRowImpl({
  entry,
  selected,
  showProjectTitle,
  showProvider,
  environmentLabel,
  matchedElsewhere,
  statsKey,
  statsRef,
  onSelect,
  onIntent,
  hostActions,
  onActed,
  closing = false,
  sweeping = false,
  onCloseSweepStart,
  dormant = false,
}: {
  entry: EnvironmentPullRequestEntry;
  selected: boolean;
  showProjectTitle: boolean;
  showProvider: boolean;
  environmentLabel?: string;
  matchedElsewhere?: boolean;
  /** Visibility key for deferred line-count reads. */
  statsKey?: string;
  statsRef?: RefCallback<HTMLDivElement>;
  onSelect: (entry: PullRequestRowTarget) => void;
  /** The row the pointer or focus rests on, or null when it leaves. */
  onIntent?: (entry: PullRequestRowTarget | null) => void;
  hostActions: ReadonlySet<PullRequestAction>;
  onActed: (result: PullRequestSpeedActionResult) => void;
  closing?: boolean;
  sweeping?: boolean;
  onCloseSweepStart?: (entry: EnvironmentPullRequestEntry, event: PointerEvent) => void;
  /** Far from view: the same words, without popovers, menus or quick actions. */
  dormant?: boolean;
}) {
  const m = useMessages();
  const { Icon, providerName, terminology } = getSourceControlPresentationForKind(entry.provider);
  const resolve = useMessages();
  return (
    <div
      ref={statsRef}
      data-pull-request-stats-key={statsKey}
      data-pull-request-key={statsKey}
      className={cn(
        "flex items-center rounded-md [content-visibility:auto] [contain-intrinsic-block-size:auto_56.5px]",
        selected
          ? "bg-accent forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
          : "hover:bg-accent/60",
      )}
    >
      <button
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={() => onSelect(entry)}
        onPointerEnter={() => onIntent?.(entry)}
        onPointerLeave={(event) => {
          if (event.currentTarget !== document.activeElement) onIntent?.(null);
        }}
        onFocus={() => onIntent?.(entry)}
        onBlur={(event) => {
          if (!event.currentTarget.matches(":hover")) onIntent?.(null);
        }}
        className={cn(PULL_REQUEST_ROW_CLASS, PULL_REQUEST_PAGE_ROW_CLASS)}
      >
        <PullRequestRowGlyph
          state={entry.state}
          isDraft={entry.isDraft}
          mergeability={entry.mergeability}
          baseBranch={entry.baseBranch}
          className="mt-0.75 self-start"
        />
        <PullRequestRowLines
          number={
            <span
              className={PULL_REQUEST_ROW_NUMBER_CLASS}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                void showPullRequestLinkContextMenu({
                  url: entry.url,
                  openLabel: openOnHostLabel(sourceControlClients.get(entry.provider), m),
                  position: { x: event.clientX, y: event.clientY },
                  source: contextMenuSourceOf(event),
                });
              }}
            >
              #{entry.number}
            </span>
          }
          title={entry.title}
          signals={
            entry.visibility === "private" ? (
              <PullRequestPrivateMark className="size-3 text-muted-foreground" />
            ) : null
          }
          status={
            <>
              {entry.stack && dormant ? (
                <PullRequestRowStackWord membership={entry.stack} />
              ) : entry.stack ? (
                <PullRequestStackPopover
                  environmentId={entry.environmentId}
                  reference={{
                    projectId: entry.projectId,
                    host: entry.host,
                    repository: entry.repository,
                    number: entry.number,
                  }}
                  membership={entry.stack}
                  onSelect={(target) =>
                    onSelect({ ...target, host: entry.host, environmentId: entry.environmentId })
                  }
                />
              ) : null}
              {dormant ? (
                entry.additions === 0 && entry.deletions === 0 ? null : (
                  <span className="inline-flex">
                    <PullRequestDiffStat
                      additions={entry.additions}
                      deletions={entry.deletions}
                      className="font-mono"
                    />
                  </span>
                )
              ) : (
                <PullRequestChangeBreakdownStat
                  environmentId={entry.environmentId}
                  reference={{
                    projectId: entry.projectId,
                    host: entry.host,
                    repository: entry.repository,
                    number: entry.number,
                  }}
                  additions={entry.additions}
                  deletions={entry.deletions}
                  className="font-mono"
                />
              )}
            </>
          }
          metaClassName="@container/pr-row-meta"
          meta={
            <>
              {matchedElsewhere ? (
                <SharedTooltipTrigger
                  render={
                    <span className="flex min-w-6 items-center gap-1 overflow-hidden rounded-full border border-border/60 px-1 text-3xs" />
                  }
                  label={
                    <>
                      <T>Matched in the description</T>
                    </>
                  }
                >
                  <span className="sr-only">
                    <T>matched in the description</T>
                  </span>
                  <SearchIcon aria-hidden className="size-3 shrink-0" />
                  <span aria-hidden className="hidden truncate @xs/pr-row-meta:block">
                    <T>matched in the description</T>
                  </span>
                </SharedTooltipTrigger>
              ) : null}
              {showProvider ? (
                <SharedTooltipTrigger
                  render={<span className="inline-flex shrink-0" />}
                  label={providerName}
                >
                  <Icon aria-label={providerName} className="size-3" />
                </SharedTooltipTrigger>
              ) : null}
              <PullRequestRowAuthor
                actor={entry.author}
                className="min-w-3.5 max-w-40"
                labelClassName="sr-only @xs/pr-row-meta:not-sr-only @xs/pr-row-meta:truncate"
              />
              {showProjectTitle ? <span className="truncate">{entry.repository}</span> : null}
              {environmentLabel ? (
                <span dir="auto" className="min-w-0 max-w-32 truncate">
                  {environmentLabel}
                </span>
              ) : null}
              {entry.labels.length > 0 ? <PullRequestRowLabels labels={entry.labels} /> : null}
            </>
          }
          metaStatus={pullRequestRowStatus(entry, resolve, dormant)}
          updatedAt={entry.updatedAt}
          layout="page"
        />
      </button>
      {!dormant && hostActions.size > 0 ? (
        <PullRequestSpeedActions
          entry={entry}
          hostActions={hostActions}
          terminology={terminology}
          onActed={onActed}
          closing={closing}
          sweeping={sweeping}
          {...(onCloseSweepStart ? { onCloseSweepStart } : {})}
        />
      ) : null}
    </div>
  );
}

export const PullRequestRow = memo(PullRequestRowImpl);
