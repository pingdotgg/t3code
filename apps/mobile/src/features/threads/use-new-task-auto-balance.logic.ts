import {
  deriveLogicalProjectKeyFromSettings,
  isPickableProjectMember,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";

const SAME_FOLDER = {
  sidebarProjectGroupingMode: "repository_path",
  sidebarProjectGroupingOverrides: {},
} as const;

/** Whether this session may start threads on a machine; "pending" until its session answers. */
export type OperateAccess = "granted" | "pending" | "denied";

/**
 * The selected project's copy on each machine of its group, selected copy first. Only the same
 * folder counts, since a repository group also holds its sub-folder projects, and never an
 * archived copy.
 */
export function balancedProjectCopies(
  selected: EnvironmentProject | null,
  groups: ReadonlyArray<{ readonly projects: ReadonlyArray<EnvironmentProject> }>,
): ReadonlyMap<EnvironmentId, EnvironmentProject> {
  const copies = new Map<EnvironmentId, EnvironmentProject>();
  if (selected === null || !isPickableProjectMember(selected)) return copies;
  copies.set(selected.environmentId, selected);
  const group = groups.find((candidate) =>
    candidate.projects.some(
      (project) => project.environmentId === selected.environmentId && project.id === selected.id,
    ),
  );
  const folder = deriveLogicalProjectKeyFromSettings(selected, SAME_FOLDER);
  for (const project of group?.projects ?? []) {
    if (
      !copies.has(project.environmentId) &&
      isPickableProjectMember(project) &&
      deriveLogicalProjectKeyFromSettings(project, SAME_FOLDER) === folder
    ) {
      copies.set(project.environmentId, project);
    }
  }
  return copies;
}

/**
 * The machines a draft may move to. A machine whose session has not answered yet stays a
 * candidate and holds the pick (`accessPending`) so a slower but better machine is not skipped.
 */
export function balancingCandidates(input: {
  readonly copies: ReadonlyMap<EnvironmentId, EnvironmentProject>;
  readonly weights: Readonly<Record<string, number>>;
  readonly connected: ReadonlySet<EnvironmentId>;
  readonly access: ReadonlyMap<EnvironmentId, OperateAccess>;
  /** The draft's provider, model, and thread references work on this copy. */
  readonly runs: (project: EnvironmentProject) => boolean;
}) {
  const environmentIds = [...input.copies.values()]
    .filter(
      (project) =>
        (input.weights[project.environmentId] ?? 50) > 0 &&
        input.connected.has(project.environmentId) &&
        (input.access.get(project.environmentId) ?? "denied") !== "denied" &&
        input.runs(project),
    )
    .map((project) => project.environmentId);
  return {
    environmentIds,
    accessPending: environmentIds.some(
      (environmentId) => input.access.get(environmentId) === "pending",
    ),
  };
}
