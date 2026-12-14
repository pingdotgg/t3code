/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { FlagIcon } from "lucide-react";
import { useState } from "react";

import { MilestoneView } from "../panel/MilestoneView";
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
        wrap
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
  onRun,
}: {
  readonly milestone: MilestoneEntry | null;
  readonly panelRef: ScopedThreadRef;
  /** The open item beside it, as `project:number`. */
  readonly selected: string | null;
  readonly onRun: (milestone: MilestoneEntry) => void;
}) {
  const [group, setGroup] = useState<{ milestone: string; key: string } | null>(null);
  if (!milestone) return <p className="p-4 text-sm text-muted-foreground">No open Milestones.</p>;
  return (
    <MilestoneView
      key={milestone.key}
      project={milestone.project}
      milestoneKey={milestone.key}
      threadRef={panelRef}
      group={group?.milestone === milestone.key ? group.key : null}
      onGroup={(next) => setGroup(next === null ? null : { milestone: milestone.key, key: next })}
      selected={selected}
      onRun={() => onRun(milestone)}
    />
  );
}
