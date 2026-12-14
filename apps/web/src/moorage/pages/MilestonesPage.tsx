/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { FlagIcon } from "lucide-react";

import { PageEmptyState } from "~/components/PageEmptyState";
import { cn } from "~/lib/utils";
import { milestoneStatus, milestoneWork } from "../panel/milestone";
import { MilestoneView } from "../panel/MilestoneView";
import type { WorkScope } from "../products/data";
import type { MilestoneView as MilestoneEntry } from "../products/model";
import { STATUS_LOOK } from "../shared/look";
import { PageSidebarChoices } from "../sidebar/PageSidebar";

function choiceOf(milestone: MilestoneEntry) {
  const work = milestoneWork(milestone);
  const { key, label } = milestoneStatus(work);
  const { icon: Icon, text } = STATUS_LOOK[key];
  return {
    value: milestone.key,
    label: milestone.title,
    icon: <Icon role="img" aria-label={label} className={cn("size-4", text)} />,
    count: work.left === 0 ? label : `${work.left} left`,
  };
}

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
        title={scope.project ? "Milestones" : owner.name}
        value={chosen?.key ?? null}
        options={own.map(choiceOf)}
        onChange={onChoose}
      />
    );
  });
}

export function MilestonesMain({
  milestone,
  panelRef,
  selected,
  onRun,
}: {
  readonly milestone: MilestoneEntry | null;
  readonly panelRef: ScopedThreadRef;
  /** The open item beside it, as `project:number`. */
  readonly selected: string | null;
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
      onRun={() => onRun(milestone)}
    />
  );
}
