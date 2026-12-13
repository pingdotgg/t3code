import type { PullRequestAction } from "@t3tools/contracts";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { T } from "gt-react";
import { SearchIcon } from "lucide-react";
import { PullRequestChangeBreakdownStat } from "./PullRequestChangeBreakdownStat";
import { PullRequestStackPopover } from "./PullRequestStackPopover";
import {
  PullRequestSpeedActions,
  type PullRequestSpeedActionResult,
} from "./PullRequestSpeedActions";
import { memo, type RefCallback } from "react";

import { cn } from "~/lib/utils";
import { getSourceControlPresentationForKind } from "~/sourceControlPresentation";

import { PullRequestChecksPopover } from "./PullRequestChecksPopover";
import { pullRequestPanelReference } from "./usePullRequestDetail";
import { pullRequestLabelColor, type EnvironmentPullRequestEntry } from "./pullRequestList.logic";
import { openOnHostLabel, showPullRequestLinkContextMenu } from "./pullRequestLinkContextMenu";
import { PullRequestRowAuthor, PullRequestRowGlyph } from "./PullRequestListRow";
import { PullRequestPrivateMark } from "./PullRequestDetailLayout";
import { PullRequestReviewDecisionGlyph } from "./pullRequestPresentation";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { RelativeTime } from "../RelativeTime";
import { textDirection } from "~/textDirection";
import { compactAge } from "~/capy/compactAge";
import { CAPY_LIST_ROW_CLASS, CAPY_ROW_ID_CLASS, CapyLabelPill } from "../capy/CapyListKit";

/** Up to three labels as Capy pills, on rows wide enough to hold them. */
function PullRequestRowLabels({ labels }: { labels: EnvironmentPullRequestEntry["labels"] }) {
  if (labels.length === 0) return null;
  const shown = labels.slice(0, 3);
  return (
    <span className="hidden min-w-0 items-center gap-1 @3xl/pr-row:flex">
      {shown.map((label) => (
        <CapyLabelPill
          key={label.name}
          name={label.name}
          color={pullRequestLabelColor(label.color)}
        />
      ))}
      {labels.length > shown.length ? (
        <span className="shrink-0 tabular-nums">+{labels.length - shown.length}</span>
      ) : null}
    </span>
  );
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
}) {
  const { Icon, providerName, terminology } = getSourceControlPresentationForKind(entry.provider);
  return (
    <div
      ref={statsRef}
      data-pull-request-stats-key={statsKey}
      data-pull-request-key={statsKey}
      className={cn(
        "@container/pr-row flex items-center rounded-md [content-visibility:auto] [contain-intrinsic-block-size:44px]",
        // The browser anchors scrolling on the selected row; keep it from dragging the list.
        selected ? "bg-accent [overflow-anchor:none]" : "hover:bg-accent/60",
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
        className={cn("group/pr-row min-w-0 flex-1", CAPY_LIST_ROW_CLASS)}
      >
        <PullRequestRowGlyph
          state={entry.state}
          isDraft={entry.isDraft}
          mergeability={entry.mergeability}
          baseBranch={entry.baseBranch}
        />
        <span
          className={CAPY_ROW_ID_CLASS}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void showPullRequestLinkContextMenu({
              url: entry.url,
              openLabel: openOnHostLabel(sourceControlClients.get(entry.provider)),
              position: { x: event.clientX, y: event.clientY },
              source: contextMenuSourceOf(event),
            });
          }}
        >
          #{entry.number}
        </span>
        <PullRequestRowAuthor actor={entry.author} className="shrink-0" labelClassName="sr-only" />
        <span className="min-w-0 truncate text-foreground" dir={textDirection(entry.title)}>
          {entry.title}
        </span>
        <span className="hidden shrink-0 items-center gap-1 text-muted-foreground @xl/pr-row:flex">
          {entry.visibility === "private" ? <PullRequestPrivateMark className="size-3" /> : null}
          {entry.checksState === undefined ? null : (
            <PullRequestChecksPopover
              checksState={entry.checksState}
              environmentId={entry.environmentId}
              reference={{
                ...pullRequestPanelReference({ ...entry, host: entry.host.toLowerCase() }),
                allowStale: false,
              }}
            />
          )}
          {entry.reviewDecision === undefined ? null : (
            <PullRequestReviewDecisionGlyph decision={entry.reviewDecision} />
          )}
          {matchedElsewhere ? (
            <SharedTooltipTrigger
              render={<span className="inline-flex" />}
              label={<T>Matched in the description</T>}
            >
              <SearchIcon aria-hidden className="size-3" />
              <span className="sr-only">
                <T>matched in the description</T>
              </span>
            </SharedTooltipTrigger>
          ) : null}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-2.5 text-xs text-muted-foreground">
          <PullRequestRowLabels labels={entry.labels} />
          {showProjectTitle ? (
            <span className="hidden max-w-40 truncate @2xl/pr-row:block">{entry.repository}</span>
          ) : null}
          {environmentLabel ? (
            <span className="hidden max-w-32 truncate @2xl/pr-row:block">{environmentLabel}</span>
          ) : null}
          {showProvider ? (
            <SharedTooltipTrigger
              render={<span className="inline-flex shrink-0" />}
              label={providerName}
            >
              <Icon aria-label={providerName} className="size-3" />
            </SharedTooltipTrigger>
          ) : null}
          {entry.stack ? (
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
            className="text-ui"
          />
          <SharedTooltipTrigger
            render={<span className="w-7 text-right text-ui tabular-nums" />}
            label={<RelativeTime timestamp={entry.updatedAt} />}
          >
            {compactAge(entry.updatedAt)}
          </SharedTooltipTrigger>
        </span>
      </button>
      {hostActions.size > 0 ? (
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
