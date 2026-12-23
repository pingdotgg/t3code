import type { EnvironmentId, ProjectId, ScopedProjectRef } from "@t3tools/contracts";

export interface PullRequestProjectFilterGroup {
  readonly label: string;
  readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
}

interface FilterProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
}

export function pullRequestFilterProjects<Project extends FilterProject>(
  projects: ReadonlyArray<Project>,
  groups: ReadonlyArray<PullRequestProjectFilterGroup>,
  selectedProject?: Pick<FilterProject, "id" | "environmentId">,
) {
  const keyOf = (environmentId: EnvironmentId, projectId: ProjectId) =>
    JSON.stringify([environmentId, projectId]);
  const byRef = new Map(
    projects.map((project) => [keyOf(project.environmentId, project.id), project]),
  );
  return groups.flatMap((group) => {
    const members = group.memberProjectRefs.flatMap((ref) => {
      const project = byRef.get(keyOf(ref.environmentId, ref.projectId));
      return project ? [project] : [];
    });
    const representative =
      members.find(
        (project) =>
          project.id === selectedProject?.id &&
          project.environmentId === selectedProject.environmentId,
      ) ?? members[0];
    return representative
      ? [
          {
            ...representative,
            title: group.label,
            memberProjectRefs: members.map((project) => ({
              environmentId: project.environmentId,
              projectId: project.id,
            })),
          },
        ]
      : [];
  });
}

export function pullRequestProjectFilterQueries(
  projects: ReadonlyArray<
    Pick<FilterProject, "id" | "environmentId"> & {
      readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
    }
  >,
  environmentIds: ReadonlyArray<EnvironmentId>,
  selectedProject?: { readonly id: string; readonly environmentId?: string | undefined },
): ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly projectIds?: ReadonlyArray<ProjectId>;
}> {
  if (selectedProject === undefined)
    return environmentIds.map((environmentId) => ({ environmentId }));
  const selected = projects.find((project) =>
    project.memberProjectRefs.some(
      (ref) =>
        ref.projectId === selectedProject.id &&
        (selectedProject.environmentId === undefined ||
          ref.environmentId === selectedProject.environmentId),
    ),
  );
  return environmentIds.flatMap((environmentId) => {
    const projectIds =
      selected?.memberProjectRefs
        .filter((ref) => ref.environmentId === environmentId)
        .map((ref) => ref.projectId) ?? [];
    return projectIds.length > 0 ? [{ environmentId, projectIds }] : [];
  });
}

function distinguishTitles<Project extends FilterProject>(
  projects: ReadonlyArray<Project>,
  suffix: (project: Project) => string,
) {
  const counts = new Map<string, number>();
  for (const project of projects) {
    counts.set(project.title, (counts.get(project.title) ?? 0) + 1);
  }
  return projects.map((project) =>
    (counts.get(project.title) ?? 0) > 1
      ? { ...project, title: `${project.title} · ${suffix(project)}` }
      : project,
  );
}

/** One filter row per repository on each environment, told apart by environment label, path or id. */
export function pullRequestFilterProjectsByEnvironmentLabels<
  Project extends FilterProject & {
    readonly repositoryIdentity?: { readonly canonicalKey?: string | undefined } | null | undefined;
    readonly workspaceRoot: string;
  },
>(
  projects: ReadonlyArray<Project>,
  environmentLabels: ReadonlyMap<EnvironmentId, string>,
  selectedProject?: Pick<FilterProject, "id" | "environmentId">,
) {
  const byRepository = new Map<string, Project>();
  for (const project of projects) {
    const repository = project.repositoryIdentity?.canonicalKey?.toLowerCase();
    const key = JSON.stringify([
      project.environmentId,
      repository ? ["repository", repository] : ["project", project.id],
    ]);
    const selected =
      project.id === selectedProject?.id && project.environmentId === selectedProject.environmentId;
    if (!byRepository.has(key) || selected) byRepository.set(key, project);
  }

  const byServer = distinguishTitles(
    [...byRepository.values()],
    (project) => environmentLabels.get(project.environmentId) ?? project.environmentId,
  );
  const byPath = distinguishTitles(byServer, (project) => project.workspaceRoot);
  const byEnvironment = distinguishTitles(byPath, (project) => project.environmentId);
  return distinguishTitles(byEnvironment, (project) => project.id).sort((left, right) =>
    left.title.localeCompare(right.title),
  );
}
