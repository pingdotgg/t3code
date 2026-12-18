import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

interface FilterProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly repositoryIdentity?: { readonly canonicalKey?: string | undefined } | null | undefined;
  readonly title: string;
  readonly workspaceRoot: string;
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

export function pullRequestFilterProjects<Project extends FilterProject>(
  projects: ReadonlyArray<Project>,
  environmentLabels: ReadonlyMap<EnvironmentId, string>,
  selectedProject?: Pick<FilterProject, "id" | "environmentId">,
  selectedProjects: ReadonlyArray<Pick<FilterProject, "id" | "environmentId">> = [],
) {
  const selectedKeys = new Set(
    [...selectedProjects, ...(selectedProject ? [selectedProject] : [])].map((project) =>
      JSON.stringify([project.environmentId, project.id]),
    ),
  );
  const selectedRepositories = new Set<string>();
  const byRepository = new Map<string, Project>();
  for (const project of projects) {
    const repository = project.repositoryIdentity?.canonicalKey?.toLowerCase();
    const key = JSON.stringify([
      project.environmentId,
      repository ? ["repository", repository] : ["project", project.id],
    ]);
    const projectKey = JSON.stringify([project.environmentId, project.id]);
    if (selectedKeys.has(projectKey)) {
      selectedRepositories.add(key);
      byRepository.delete(key);
      byRepository.set(projectKey, project);
    } else if (!selectedRepositories.has(key) && !byRepository.has(key)) {
      byRepository.set(key, project);
    }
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
