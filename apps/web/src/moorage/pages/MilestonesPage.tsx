/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { FlagIcon } from "lucide-react";

import { PageEmptyState } from "~/components/PageEmptyState";
import { MilestoneView, type MilestoneChoices } from "../panel/MilestoneView";
import type { WorkScope } from "../products/data";
import type { MilestoneView as MilestoneEntry } from "../products/model";
import { PageSidebarChoices } from "../sidebar/PageSidebar";

export function MilestonesSidebar({
  scope,
  milestones,
  chosen,
  onChoose,
}: {
  readonly scope: WorkScope;
  readonly milestones: ReadonlyArray<MilestoneEntry>;
  readonly chosen: MilestoneEntry | null;
  readonly onChoose: (key: string) => void;
}) {
  return scope.projects.map((owner) => {
    const own = milestones.filter((entry) => entry.project.slug === owner.slug);
    return own.length === 0 ? null : (
      <PageSidebarChoices
        key={owner.slug}
        title={scope.project ? "Open Milestones" : owner.name}
        value={chosen?.key ?? null}
        options={own.map((entry) => ({
          value: entry.key,
          label: entry.title,
          icon: <FlagIcon className="size-4" />,
          count: entry.numbers.length,
        }))}
        onChange={onChoose}
      />
    );
  });
}

export function MilestonesMain({
  milestone,
  panelRef,
  selected,
  choices,
  onRun,
}: {
  readonly milestone: MilestoneEntry | null;
  readonly panelRef: ScopedThreadRef;
  /** The open item beside it, as `project:number`. */
  readonly selected: string | null;
  /** The items' order and kinds, which the page's address keeps. */
  readonly choices: MilestoneChoices;
  readonly onRun: (milestone: MilestoneEntry) => void;
}) {
  if (!milestone)
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <PageEmptyState
          icon={<FlagIcon />}
          title="No Milestones yet"
          description="A Milestone is a set of items that together reach one result. It shows how far they are and what waits for you, and one Run builds them all."
        />
      </div>
    );
  return (
    <MilestoneView
      key={`${milestone.project.slug}:${milestone.key}`}
      project={milestone.project}
      milestoneKey={milestone.key}
      threadRef={panelRef}
      selected={selected}
      choices={choices}
      onRun={() => onRun(milestone)}
    />
  );
}
