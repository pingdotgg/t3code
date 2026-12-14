import {
  isOpenWork,
  type Milestone,
  type ProjectEntry,
  type WorkRow,
} from "@t3tools/client-runtime/moorage-sample-work";

export interface MilestoneView extends Milestone {
  readonly project: ProjectEntry;
}

export interface WorkRowView extends WorkRow {
  readonly project: ProjectEntry;
}

/** The Work of these Projects together; with one Project, just its own. */
export function workOf(projects: ReadonlyArray<ProjectEntry>) {
  // Every item, finished ones too.
  const allRows: ReadonlyArray<WorkRowView> = projects
    .flatMap((project) => project.items.map((row) => ({ ...row, project })))
    .toSorted((left, right) => left.hoursAgo - right.hoursAgo);
  const milestones: ReadonlyArray<MilestoneView> = projects.flatMap((project) =>
    project.milestones.map((milestone) => ({ ...milestone, project })),
  );
  // Those still to build, which is what a run or a Start can take.
  return { rows: allRows.filter(isOpenWork), allRows, milestones };
}

export function stateVariant(state: WorkRow["state"]) {
  switch (state) {
    case "accepted":
      return "info" as const;
    case "in_progress":
      return "warning" as const;
    case "landed":
    case "on_dev":
    case "released":
    case "done":
      return "success" as const;
    default:
      return "outline" as const;
  }
}
