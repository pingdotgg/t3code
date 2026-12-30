import { isPickableProjectMember } from "@t3tools/client-runtime/state/project-grouping";
import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-list";
import { filterSearchableThreads } from "@t3tools/client-runtime/state/thread-search";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

/** Matches ios/T3Intents/T3IntentCatalog.swift. */
export interface IntentCatalog {
  readonly updatedAt: string;
  readonly agents: {
    readonly needYou: ReadonlyArray<string>;
    readonly running: number;
    readonly failed: number;
  };
  readonly threads: ReadonlyArray<{
    readonly environmentId: string;
    readonly threadId: string;
    readonly title: string;
    readonly projectTitle?: string;
    readonly environmentLabel: string;
  }>;
  readonly projects: ReadonlyArray<{
    readonly environmentId: string;
    readonly projectId: string;
    readonly title: string;
    readonly environmentLabel: string;
  }>;
  readonly scheduledTasks: ReadonlyArray<{
    readonly environmentId: string;
    readonly taskId: string;
    readonly title: string;
    readonly environmentLabel: string;
  }>;
}

/** Siri and Shortcuts list these; more than this is noise in a picker. */
const MAX_THREADS = 50;
const NEEDS_YOU = new Set(["approval", "input", "request", "action"]);
const RUNNING = new Set(["working", "preparing", "waiting"]);

export interface IntentCatalogSource {
  readonly labels: ReadonlyMap<EnvironmentId, string>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: string;
    readonly title: string;
    readonly archivedAt?: string | null;
  }>;
  readonly scheduledTasks: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: string;
    readonly title: string;
  }>;
}

export function buildIntentCatalog(
  source: IntentCatalogSource,
  now: Date,
): Omit<IntentCatalog, "updatedAt"> & { readonly updatedAt?: string } {
  const label = (environmentId: EnvironmentId) => source.labels.get(environmentId);
  const projectTitles = new Map(
    source.projects.map((project) => [`${project.environmentId}/${project.id}`, project.title]),
  );
  const live = filterSearchableThreads(source.threads).filter(
    (thread) => label(thread.environmentId) !== undefined,
  );

  const needYou: string[] = [];
  let running = 0;
  let failed = 0;
  for (const thread of live) {
    const status = resolveThreadListRowStatus(thread);
    if (NEEDS_YOU.has(status)) needYou.push(thread.title);
    else if (RUNNING.has(status)) running += 1;
    else if (status === "failed") failed += 1;
  }

  return {
    updatedAt: now.toISOString(),
    agents: { needYou, running, failed },
    threads: live
      .toSorted((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""))
      .slice(0, MAX_THREADS)
      .map((thread) => {
        const projectTitle = projectTitles.get(`${thread.environmentId}/${thread.projectId}`);
        return {
          environmentId: thread.environmentId,
          threadId: thread.id,
          title: thread.title,
          ...(projectTitle === undefined ? {} : { projectTitle }),
          environmentLabel: label(thread.environmentId) ?? "",
        };
      }),
    projects: source.projects.flatMap((project) => {
      if (!isPickableProjectMember(project)) return [];
      const environmentLabel = label(project.environmentId);
      return environmentLabel === undefined
        ? []
        : [
            {
              environmentId: project.environmentId,
              projectId: project.id,
              title: project.title,
              environmentLabel,
            },
          ];
    }),
    scheduledTasks: source.scheduledTasks.flatMap((task) => {
      const environmentLabel = label(task.environmentId);
      return environmentLabel === undefined
        ? []
        : [
            {
              environmentId: task.environmentId,
              taskId: task.id,
              title: task.title,
              environmentLabel,
            },
          ];
    }),
  };
}
