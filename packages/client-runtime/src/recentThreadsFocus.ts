import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ISSUE_LIST_MAX_EXCLUDED_PROJECTS } from "@t3tools/contracts/issue";
import type { PullRequestListInput } from "@t3tools/contracts/pullRequest";
import { msg } from "gt-i18n";

import type { EnvironmentProject, EnvironmentThreadShell } from "./state/models.ts";
import type { IssueListTarget } from "./state/issues.ts";
import { resolveThreadActivityTimestampMs } from "./state/threadSort.ts";
import type { HeldIssuePage } from "./issueList.ts";

export const focusOptions = [
  { value: 20, label: msg("Recent threads (20)") },
  { value: 10, label: msg("Last 10") },
  { value: "all", label: msg("All projects") },
] as const;
export type ThreadFocus = (typeof focusOptions)[number]["value"];

type Thread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "projectId" | "updatedAt" | "archivedAt" | "latestUserMessageAt" | "latestRun"
>;
type Project = Pick<EnvironmentProject, "environmentId" | "id">;
const key = (environmentId: EnvironmentId, id: ProjectId) => JSON.stringify([environmentId, id]);

// Keep repeated projects until after choosing the window. Ten threads can all belong to one project.
export function recentThreadProjects(threads: readonly Thread[]) {
  const recent: { thread: Thread; time: number }[] = [];
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    const time = resolveThreadActivityTimestampMs(thread);
    let i = recent.length;
    while (i > 0 && recent[i - 1]!.time < time) i--;
    if (i >= 20) continue;
    recent.splice(i, 0, { thread, time });
    if (recent.length > 20) recent.pop();
  }
  return recent.map(({ thread }) => key(thread.environmentId, thread.projectId));
}

export function focusProjects<P extends Project>(
  projects: readonly P[],
  recent: readonly string[],
  mode: ThreadFocus = 20,
): readonly P[] {
  if (mode === "all" || !recent.length) return projects;
  const keys = new Set(recent.slice(0, mode));
  const matches = projects.filter((project) => keys.has(key(project.environmentId, project.id)));
  return matches.length && matches.length < projects.length ? matches : projects;
}

export function focusPullRequestTargets(
  targets: readonly {
    readonly environmentId: EnvironmentId;
    readonly input: PullRequestListInput;
  }[],
  projects: readonly EnvironmentProject[],
  recent: readonly string[],
  mode: ThreadFocus,
) {
  if (mode === "all" || targets.some(({ input }) => input.projectId)) return targets;
  const ids = new Set(targets.map((target) => target.environmentId));
  const eligible = projects.filter((p) => !p.isScratch && ids.has(p.environmentId));
  const focused = focusProjects(eligible, recent, mode);
  if (focused === eligible) return targets;
  return targets.flatMap(({ environmentId, input }) => {
    const projectIds = focused.filter((p) => p.environmentId === environmentId).map((p) => p.id);
    return projectIds.length ? [{ environmentId, input: { ...input, projectIds } }] : [];
  });
}

export function focusIssueTargets<P extends Project>(
  targets: readonly IssueListTarget[],
  projects: readonly P[],
  recent: readonly string[],
  mode: ThreadFocus,
) {
  const byEnvironment = new Map(targets.map(({ environmentId, input }) => [environmentId, input]));
  const eligible = projects.filter((project) => {
    const input = byEnvironment.get(project.environmentId);
    return input && (!input.projectId || project.id === input.projectId);
  });
  const focused = focusProjects(eligible, recent, mode);
  const excluded = new Set<string>();
  if (focused === eligible || targets.some(({ input }) => input.projectId))
    return { targets, excluded, scopedProjects: eligible };
  const included = new Set(focused);
  const filtered = targets.flatMap(({ environmentId, input }) => {
    const own = eligible.filter((p) => p.environmentId === environmentId);
    const hidden = own.filter((p) => !included.has(p)).map((p) => p.id);
    if (hidden.length === own.length) return [];
    for (const id of hidden) excluded.add(key(environmentId, id));
    return [
      {
        environmentId,
        input: hidden.length
          ? {
              ...input,
              excludeProjectIds: [...(input.excludeProjectIds ?? []), ...hidden].slice(
                0,
                ISSUE_LIST_MAX_EXCLUDED_PROJECTS,
              ),
            }
          : input,
      },
    ];
  });
  return { targets: filtered, excluded, scopedProjects: focused };
}

// Older hosts ignore excludeProjectIds, and the wire list of exclusions is bounded.
export function visibleIssuePages(
  held: ReadonlyMap<EnvironmentId, HeldIssuePage>,
  excluded: ReadonlySet<string>,
  host?: string,
): ReadonlyMap<EnvironmentId, HeldIssuePage> {
  if (!excluded.size && !host) return held;
  return new Map(
    [...held].map(([environmentId, page]) => {
      const visible = (row: { readonly projectId: ProjectId }) =>
        !excluded.has(key(environmentId, row.projectId));
      return [
        environmentId,
        {
          ...page,
          entries: page.entries.filter(visible),
          errors: page.errors.filter(visible),
          answer: {
            ...page.answer,
            scopes: page.answer.scopes?.filter(visible),
            trackers: host
              ? page.answer.trackers.filter((tracker) => tracker.host.toLowerCase() === host)
              : page.answer.trackers,
          },
        },
      ];
    }),
  );
}
