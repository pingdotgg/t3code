/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { FlagIcon, PlayIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { useRightPanelStore } from "~/rightPanelStore";
import { cn } from "~/lib/utils";
import { StartDialog } from "../pages/StartDialog";
import type { ProjectEntry } from "../products/data";
import { workOf } from "../products/model";
import type { WorkKind } from "../shared/workFilter";
import { WorkFiltersMenu } from "../shared/WorkFiltersMenu";
import { WorkItemHead, WorkItemRow } from "../shared/WorkItemRow";
import { WorkSortMenu } from "../shared/WorkSortMenu";
import {
  DEFAULT_WORK_SORT,
  nextWorkSort,
  type WorkSort,
  type WorkSortKey,
} from "../shared/workSort";
import { MILESTONE_GROUPS, milestoneRows, milestoneWork } from "./milestone";
import { openWorkItemBeside } from "./MoorageSurfaceContent";
import { itemKey } from "./workItem";

export interface MilestoneChoices {
  readonly sort: WorkSort;
  readonly onSort: (key: WorkSortKey) => void;
  /** The kinds shown; none shows every kind. */
  readonly kinds: ReadonlyArray<WorkKind>;
  readonly onKinds: (kinds: ReadonlyArray<WorkKind>) => void;
}

export function MilestoneView({
  project,
  milestoneKey,
  threadRef,
  selected = null,
  choices: kept,
  onRun,
}: {
  readonly project: ProjectEntry;
  readonly milestoneKey: string;
  readonly threadRef: ScopedThreadRef;
  /** The open item beside it, as `project:number`. */
  readonly selected?: string | null;
  /** The items' order and kinds where the page's address keeps them; in a thread's panel they last while open. */
  readonly choices?: MilestoneChoices;
  /** Given where the Milestone is the page itself, which asks the question and has no tab to close. */
  readonly onRun?: () => void;
}) {
  /** The one state it shows, or null for all. */
  const [filter, setFilter] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [ownSort, setOwnSort] = useState(DEFAULT_WORK_SORT);
  const [ownKinds, setOwnKinds] = useState<ReadonlyArray<WorkKind>>([]);
  const { sort, onSort, kinds, onKinds } = kept ?? {
    sort: ownSort,
    onSort: (key: WorkSortKey) => setOwnSort(nextWorkSort(ownSort, key)),
    kinds: ownKinds,
    onKinds: setOwnKinds,
  };
  const { milestones } = workOf([project]);
  const milestone = milestones.find((entry) => entry.key === milestoneKey);
  if (!milestone)
    return <p className="p-4 text-sm text-muted-foreground">This Milestone is gone.</p>;

  const { rows: all, done, total } = milestoneWork(milestone);
  const members = all.filter((row) => kinds.length === 0 || kinds.includes(row.kind));
  const close = () =>
    useRightPanelStore
      .getState()
      .closeSurface(threadRef, `moorage:milestone:${project.slug}:${milestoneKey}`);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
        <FlagIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{milestone.title}</span>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {done} of {total} done
        </span>
        <Button size="xs" onClick={onRun ?? (() => setAsking(true))}>
          <PlayIcon />
          Run
        </Button>
        {onRun ? null : (
          <Button size="icon-xs" variant="ghost" aria-label="Close" onClick={close}>
            <XIcon />
          </Button>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {milestone.outcome ? (
          <p className="border-b px-4 py-3 text-sm text-muted-foreground">{milestone.outcome}</p>
        ) : null}
        <div className="flex flex-wrap items-center gap-1.5 border-b px-3 py-2">
          {MILESTONE_GROUPS.map((group) => {
            const count = members.filter((row) => row.state === group.key).length;
            if (count === 0) return null;
            return (
              <button
                key={group.key}
                type="button"
                aria-pressed={filter === group.key}
                onClick={() => setFilter(filter === group.key ? null : group.key)}
                className={cn(
                  "flex min-w-20 flex-col rounded-md border px-2.5 py-1.5 text-left",
                  filter === group.key ? "border-primary bg-accent" : "hover:bg-accent/50",
                )}
              >
                <span className="text-base font-semibold tabular-nums">{count}</span>
                <span className="text-xs text-muted-foreground">{group.label}</span>
              </button>
            );
          })}
          <div className="ml-auto flex items-center gap-1.5">
            <WorkSortMenu sort={sort} onSort={onSort} />
            <WorkFiltersMenu kinds={kinds} onKinds={onKinds} />
          </div>
        </div>
        <WorkItemHead sort={sort} onSort={onSort} />
        {MILESTONE_GROUPS.filter((group) => filter === null || filter === group.key).map(
          (group) => {
            const rows = milestoneRows(members, milestone, group.key, sort);
            if (rows.length === 0) return null;
            return (
              <section key={group.key}>
                <h3 className="bg-background px-4 pt-3 pb-1 text-xs font-medium text-muted-foreground">
                  {group.label} · {rows.length}
                </h3>
                {rows.map((row) => (
                  <WorkItemRow
                    key={itemKey(row)}
                    row={row}
                    selected={selected === itemKey(row)}
                    onOpen={(next) => openWorkItemBeside(threadRef, next)}
                  />
                ))}
              </section>
            );
          },
        )}
      </div>
      {onRun ? null : (
        <StartDialog
          pending={asking ? { kind: "milestone", milestone } : null}
          onClose={() => setAsking(false)}
        />
      )}
    </div>
  );
}
