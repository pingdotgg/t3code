import { OrchestratorMcpFailure, type ProjectId, type ThreadId } from "@t3tools/contracts";

const MAX_CLOSE_MATCHES = 10;

export interface ThreadTargetCandidate {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
}

export interface ProjectTargetCandidate {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly repositoryName?: string | null | undefined;
  readonly repositoryDisplayName?: string | null | undefined;
}

type ThreadTargetResolution =
  | { readonly _tag: "resolved"; readonly thread: ThreadTargetCandidate }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "empty_project"; readonly project: ProjectTargetCandidate }
  | {
      readonly _tag: "ambiguous_projects";
      readonly projects: ReadonlyArray<ProjectTargetCandidate>;
    }
  | {
      readonly _tag: "ambiguous_project_threads";
      readonly project: ProjectTargetCandidate;
      readonly threads: ReadonlyArray<ThreadTargetCandidate>;
    }
  | {
      readonly _tag: "ambiguous_threads";
      readonly threads: ReadonlyArray<ThreadTargetCandidate>;
      readonly projects: ReadonlyArray<ProjectTargetCandidate>;
    };

function normalizeTargetName(value: string): string {
  return value.trim().toLocaleLowerCase().replaceAll(/\s+/g, " ");
}

function workspaceBasename(workspaceRoot: string): string {
  const trimmed = workspaceRoot.replace(/[\\/]+$/, "");
  const separator = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return separator === -1 ? trimmed : trimmed.slice(separator + 1);
}

function projectTargetNames(project: ProjectTargetCandidate): ReadonlyArray<string> {
  const names = new Set<string>();
  for (const candidate of [
    project.title,
    workspaceBasename(project.workspaceRoot),
    project.repositoryName,
    project.repositoryDisplayName,
  ]) {
    if (candidate == null) continue;
    const normalized = normalizeTargetName(candidate);
    if (normalized.length > 0) names.add(normalized);
  }
  return [...names];
}

function deduplicateThreads(
  threads: ReadonlyArray<ThreadTargetCandidate>,
): ReadonlyArray<ThreadTargetCandidate> {
  const seen = new Set<ThreadId>();
  const unique: Array<ThreadTargetCandidate> = [];
  for (const thread of threads) {
    if (seen.has(thread.id)) continue;
    seen.add(thread.id);
    unique.push(thread);
  }
  return unique;
}

function resolveTier(
  matchedThreads: ReadonlyArray<ThreadTargetCandidate>,
  matchedProjects: ReadonlyArray<ProjectTargetCandidate>,
  allThreads: ReadonlyArray<ThreadTargetCandidate>,
): ThreadTargetResolution | null {
  if (matchedThreads.length === 0 && matchedProjects.length === 0) {
    return null;
  }
  if (matchedProjects.length > 1) {
    return matchedThreads.length === 0
      ? { _tag: "ambiguous_projects", projects: matchedProjects }
      : { _tag: "ambiguous_threads", threads: matchedThreads, projects: matchedProjects };
  }
  if (matchedProjects.length === 0) {
    return matchedThreads.length === 1
      ? { _tag: "resolved", thread: matchedThreads[0]! }
      : { _tag: "ambiguous_threads", threads: matchedThreads, projects: [] };
  }
  const project = matchedProjects[0]!;
  const projectThreads = allThreads.filter((thread) => thread.projectId === project.id);
  if (matchedThreads.length === 0) {
    if (projectThreads.length === 0) {
      return { _tag: "empty_project", project };
    }
    if (projectThreads.length === 1) {
      return { _tag: "resolved", thread: projectThreads[0]! };
    }
    return { _tag: "ambiguous_project_threads", project, threads: projectThreads };
  }
  const combined = deduplicateThreads([...matchedThreads, ...projectThreads]);
  if (combined.length === 1) {
    return { _tag: "resolved", thread: combined[0]! };
  }
  return { _tag: "ambiguous_threads", threads: combined, projects: [project] };
}

export function resolveThreadTargetByName(input: {
  readonly query: string;
  readonly threads: ReadonlyArray<ThreadTargetCandidate>;
  readonly projects: ReadonlyArray<ProjectTargetCandidate>;
}): ThreadTargetResolution {
  const normalizedQuery = normalizeTargetName(input.query);
  if (normalizedQuery.length === 0) {
    return { _tag: "not_found" };
  }
  const projectEntries = input.projects.map((project) => ({
    project,
    names: projectTargetNames(project),
  }));
  const exact = resolveTier(
    input.threads.filter((thread) => normalizeTargetName(thread.title) === normalizedQuery),
    projectEntries
      .filter(({ names }) => names.some((name) => name === normalizedQuery))
      .map(({ project }) => project),
    input.threads,
  );
  if (exact !== null) return exact;

  const partial = resolveTier(
    input.threads.filter((thread) => normalizeTargetName(thread.title).includes(normalizedQuery)),
    projectEntries
      .filter(({ names }) => names.some((name) => name.includes(normalizedQuery)))
      .map(({ project }) => project),
    input.threads,
  );
  return partial ?? { _tag: "not_found" };
}

function formatBoundedList(items: ReadonlyArray<string>): string {
  const shown = items.slice(0, MAX_CLOSE_MATCHES);
  const remaining = items.length - shown.length;
  return remaining > 0 ? `${shown.join(", ")}, and ${remaining} more` : shown.join(", ");
}

function formatThreadMatch(
  thread: ThreadTargetCandidate,
  projectTitlesById: ReadonlyMap<ProjectId, string>,
): string {
  const projectTitle = projectTitlesById.get(thread.projectId);
  return projectTitle === undefined
    ? `"${thread.title}" (id: ${thread.id})`
    : `"${thread.title}" [${projectTitle}] (id: ${thread.id})`;
}

function formatProjectMatch(project: ProjectTargetCandidate): string {
  return `"${project.title}" (id: ${project.id})`;
}

export function threadTargetFailure(
  query: string,
  resolution: Exclude<ThreadTargetResolution, { readonly _tag: "resolved" | "not_found" }>,
  projects: ReadonlyArray<ProjectTargetCandidate>,
): OrchestratorMcpFailure {
  const projectTitlesById = new Map(projects.map((project) => [project.id, project.title]));
  switch (resolution._tag) {
    case "empty_project":
      return new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: `Project "${resolution.project.title}" (${resolution.project.id}) has no active threads.`,
      });
    case "ambiguous_projects":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `"${query}" matches multiple projects. Pass a thread id or a more specific name. Close matches: ${formatBoundedList(resolution.projects.map(formatProjectMatch))}.`,
      });
    case "ambiguous_project_threads":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Project "${resolution.project.title}" matches ${resolution.threads.length} active threads. Pass a thread id or a more specific title. Close matches: ${formatBoundedList(resolution.threads.map((thread) => `"${thread.title}" (id: ${thread.id})`))}.`,
      });
    case "ambiguous_threads": {
      const threadsText = formatBoundedList(
        resolution.threads.map((thread) => formatThreadMatch(thread, projectTitlesById)),
      );
      if (resolution.projects.length > 1) {
        const projectsText = formatBoundedList(resolution.projects.map(formatProjectMatch));
        return new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `"${query}" matches multiple threads and projects. Pass a thread id or a more specific name. Matching threads: ${threadsText}. Matching projects: ${projectsText}.`,
        });
      }
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `"${query}" matches multiple threads. Pass a thread id or a more specific title. Close matches: ${threadsText}.`,
      });
    }
  }
}
