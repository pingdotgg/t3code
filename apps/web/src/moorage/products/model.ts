import {
  isOpenWork,
  type Milestone,
  type ProjectEntry,
  type WorkRow,
} from "@t3tools/client-runtime/moorage-sample-work";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import { useProjects } from "~/state/entities";

export interface MilestoneView extends Milestone {
  readonly project: ProjectEntry;
}

export interface WorkRowView extends WorkRow {
  readonly project: ProjectEntry;
}

function folderName(path: string) {
  return (
    path
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop()
      ?.toLowerCase() ?? ""
  );
}

/** The T3 Code project this Project's checkout already is, if this computer has one. */
export function useLocalProject(project: ProjectEntry | null): EnvironmentProject | undefined {
  const projects = useProjects();
  return projects.find(
    (candidate) =>
      project !== null &&
      !candidate.isScratch &&
      (project.matches.includes(folderName(candidate.workspaceRoot)) ||
        project.matches.includes(candidate.title.toLowerCase())),
  );
}

/** The Work of these Projects together; with one Project, just its own. */
export function workOf(projects: ReadonlyArray<ProjectEntry>) {
  // Every item, finished ones too, for Milestones.
  const allRows: ReadonlyArray<WorkRowView> = projects
    .flatMap((project) => project.items.map((row) => ({ ...row, project })))
    .toSorted((left, right) => left.hoursAgo - right.hoursAgo);
  const milestones: ReadonlyArray<MilestoneView> = projects.flatMap((project) =>
    project.milestones.map((milestone) => ({ ...milestone, project })),
  );
  return { rows: allRows.filter(isOpenWork), allRows, milestones };
}

export function stateVariant(state: WorkRow["state"]) {
  switch (state) {
    case "accepted":
      return "info" as const;
    case "in_progress":
      return "warning" as const;
    case "landed":
    case "done":
      return "success" as const;
    default:
      return "outline" as const;
  }
}
