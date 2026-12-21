import type { EnvironmentId, PullRequestAction } from "@t3tools/contracts";
import { type EnvironmentPullRequestEntry } from "@t3tools/client-runtime/pull-request-list-merge";
import { EyeIcon, LayersIcon, PenLineIcon, UsersIcon, type LucideIcon } from "lucide-react";
import { useMessages } from "gt-react";
import { Fragment, useDeferredValue, useRef, useState, type RefCallback } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { Separator } from "../ui/separator";
import {
  pullRequestEntryKey,
  scorePullRequestMatch,
  type PullRequestGroup,
} from "./pullRequestList.logic";
import { PullRequestRow, type PullRequestRowTarget } from "./PullRequestRow";
import {
  PullRequestSpeedModeProvider,
  type PullRequestSpeedActionResult,
} from "./PullRequestSpeedActions";

const GROUP_ICONS: Record<string, LucideIcon> = {
  authored: PenLineIcon,
  reviewRequested: EyeIcon,
  others: UsersIcon,
};

const MATCHED_ELSEWHERE_SCORE = 10;
// Rows past this stay dormant until the observer sees them near the scrolled view.
const RICH_LEADING_ROWS = 20;
const RICH_ROW_MARGIN = "480px";
// A row the user is using keeps its full content even when scrolled away.
const ENGAGED_ROW_SELECTOR =
  '[data-pull-request-action-pending="true"], [data-popup-open], [aria-expanded="true"]';

function firstPaintGroups<Group extends { entries: ReadonlyArray<unknown> }>(
  groups: ReadonlyArray<Group>,
): ReadonlyArray<Group> {
  let left = RICH_LEADING_ROWS;
  return groups.flatMap((group) => {
    const entries = group.entries.slice(0, left);
    left -= entries.length;
    return entries.length === 0 ? [] : [{ ...group, entries }];
  });
}

function rowEngaged(row: Element) {
  return row.contains(document.activeElement) || row.querySelector(ENGAGED_ROW_SELECTOR) !== null;
}

function scrollRoot(node: HTMLElement) {
  for (let parent = node.parentElement; parent !== null; parent = parent.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
}

/**
 * Keys of rows within reach of the scrolled view. Rows outside it render as plain text shells, so
 * a long list mounts popovers, tooltips and quick actions only for the rows a user can reach.
 */
function useNearRows() {
  const [near, setNear] = useState<ReadonlySet<string>>(() => new Set());
  const nearKeys = useRef(new Set<string>());
  const heldRows = useRef(new Set<HTMLElement>());
  const rows = useRef(new Set<HTMLElement>());
  const observer = useRef<IntersectionObserver | null>(null);
  const windowed = typeof IntersectionObserver !== "undefined";
  // Rows attach before the list that holds them, so the list starts observing all of them at once.
  const listRef = useStableCallback((list: HTMLDivElement | null) => {
    if (list === null || !windowed) return;
    const next = new IntersectionObserver(
      (records) => {
        const keys = nearKeys.current;
        let changed = false;
        const release = (row: HTMLElement) => {
          const key = row.dataset.pullRequestKey;
          if (key !== undefined && keys.delete(key)) changed = true;
        };
        for (const row of heldRows.current) {
          if (rowEngaged(row)) continue;
          heldRows.current.delete(row);
          release(row);
        }
        for (const record of records) {
          const row = record.target as HTMLElement;
          const key = row.dataset.pullRequestKey;
          if (key === undefined) continue;
          if (record.isIntersecting) {
            heldRows.current.delete(row);
            if (!keys.has(key)) {
              keys.add(key);
              changed = true;
            }
          } else if (keys.has(key) && rowEngaged(row)) {
            heldRows.current.add(row);
          } else {
            release(row);
          }
        }
        if (changed) setNear(new Set(keys));
      },
      { root: scrollRoot(list), rootMargin: RICH_ROW_MARGIN },
    );
    observer.current = next;
    for (const row of rows.current) next.observe(row);
    return () => {
      next.disconnect();
      if (observer.current === next) observer.current = null;
    };
  });
  const observeRow = (row: HTMLElement) => {
    rows.current.add(row);
    observer.current?.observe(row);
    return () => {
      rows.current.delete(row);
      heldRows.current.delete(row);
      observer.current?.unobserve(row);
      const key = row.dataset.pullRequestKey;
      if (key !== undefined) nearKeys.current.delete(key);
    };
  };
  return { windowed, near, listRef, observeRow };
}

function PullRequestGroupHeader({
  group,
  count,
}: {
  group: { key: string; label: string };
  count: number;
}) {
  const resolve = useMessages();
  const Icon = GROUP_ICONS[group.key] ?? LayersIcon;
  return (
    <div className="flex items-center gap-2 px-3 pb-1 text-xs font-medium text-muted-foreground/70">
      <Icon aria-hidden className="size-3.5 shrink-0" />
      <h2 className="shrink-0">{resolve(group.label)}</h2>
      <span className="shrink-0 tabular-nums text-muted-foreground/50">{count}</span>
      <Separator className="min-w-2 flex-1" />
    </div>
  );
}

export function PullRequestListGroups({
  groups,
  environmentLabels,
  query,
  selected,
  showProvider,
  statsRef,
  onSelect,
  onIntent,
  hostActionsOf,
  onActed,
  closingKeys,
  sweepingKeys,
  onCloseSweepStart,
}: {
  groups: ReadonlyArray<PullRequestGroup<EnvironmentPullRequestEntry>>;
  /** Only when rows come from more than one server, so each says which. */
  environmentLabels: ReadonlyMap<EnvironmentId, string> | null;
  query: string;
  selected: {
    readonly environmentId: string | undefined;
    readonly repository: string;
    readonly host: string | undefined;
    readonly number: number;
  } | null;
  showProvider: boolean;
  statsRef: RefCallback<HTMLDivElement>;
  onSelect: (entry: PullRequestRowTarget) => void;
  onIntent: (entry: PullRequestRowTarget | null) => void;
  hostActionsOf: (entry: EnvironmentPullRequestEntry) => ReadonlySet<PullRequestAction>;
  onActed: (result: PullRequestSpeedActionResult) => void;
  closingKeys: ReadonlySet<string>;
  sweepingKeys: ReadonlySet<string>;
  onCloseSweepStart: (entry: EnvironmentPullRequestEntry, event: PointerEvent) => void;
}) {
  // Painting the always-full leading rows before the dormant rest keeps a cached open from
  // blocking its first paint on the whole list.
  const shownGroups = useDeferredValue(groups, firstPaintGroups(groups));
  const counts = new Map(groups.map((group) => [group.key, group.entries.length]));
  const { windowed, near, listRef, observeRow } = useNearRows();
  // Every row takes this as its ref, so a new identity would detach and reattach them all.
  const rowRef = useStableCallback((row: HTMLDivElement) => {
    const releaseStats = statsRef(row);
    const releaseRow = observeRow(row);
    return () => {
      releaseRow();
      releaseStats?.();
    };
  });
  const groupOffsets: number[] = [];
  let rowCount = 0;
  for (const group of shownGroups) {
    groupOffsets.push(rowCount);
    rowCount += group.entries.length;
  }
  return (
    <PullRequestSpeedModeProvider>
      <div
        ref={listRef}
        className={cn("space-y-3", sweepingKeys.size > 0 && "**:pointer-events-none")}
      >
        {shownGroups.map((group, groupIndex) => (
          <div key={group.key}>
            {group.label ? (
              <PullRequestGroupHeader
                group={group}
                count={counts.get(group.key) ?? group.entries.length}
              />
            ) : null}
            {group.entries.map((entry, index) => {
              const entryKey = pullRequestEntryKey(entry);
              const environmentLabel = environmentLabels?.get(entry.environmentId);
              const closing = closingKeys.has(entryKey);
              const sweeping = sweepingKeys.has(entryKey);
              return (
                <Fragment key={entryKey}>
                  {index > 0 ? <Separator /> : null}
                  <PullRequestRow
                    statsKey={entryKey}
                    statsRef={rowRef}
                    entry={entry}
                    showProjectTitle
                    showProvider={showProvider}
                    {...(environmentLabel !== undefined ? { environmentLabel } : {})}
                    matchedElsewhere={
                      query.length > 0 &&
                      scorePullRequestMatch(entry, query) <= MATCHED_ELSEWHERE_SCORE
                    }
                    selected={
                      selected?.environmentId === entry.environmentId &&
                      selected.repository === entry.repository &&
                      selected.host?.toLowerCase() === entry.host.toLowerCase() &&
                      selected.number === entry.number
                    }
                    onSelect={onSelect}
                    onIntent={onIntent}
                    hostActions={hostActionsOf(entry)}
                    onActed={onActed}
                    closing={closing}
                    sweeping={sweeping}
                    onCloseSweepStart={onCloseSweepStart}
                    dormant={
                      windowed &&
                      (groupOffsets[groupIndex] ?? 0) + index >= RICH_LEADING_ROWS &&
                      !near.has(entryKey) &&
                      !closing &&
                      !sweeping
                    }
                  />
                </Fragment>
              );
            })}
          </div>
        ))}
      </div>
    </PullRequestSpeedModeProvider>
  );
}
