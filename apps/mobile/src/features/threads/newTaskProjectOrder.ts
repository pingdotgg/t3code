import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadActivityTimestamp,
  toSortableTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentId } from "@t3tools/contracts";

import { scopedProjectKey } from "../../lib/scopedEntities";
import type { HomeProjectScope } from "../home/homeThreadList";
import { getProjectScopeSelectionTarget } from "./new-task-project-selection";

export interface OrderedNewTaskProjectItem {
  readonly key: string;
  readonly title: string;
  readonly target: EnvironmentProject;
}

function projectActivityTimestamp(thread: EnvironmentThreadShell): number {
  return (
    toSortableTimestamp(resolveThreadActivityTimestamp(thread) ?? undefined) ??
    toSortableTimestamp(thread.createdAt) ??
    Number.NEGATIVE_INFINITY
  );
}

/**
 * Filters projects to the selected environment (when provided) and orders them by most recently
 * worked on in Halo, falling back to project timestamps and then original scope order.
 */
export function orderNewTaskProjectsByRecency(input: {
  readonly scopes: ReadonlyArray<HomeProjectScope>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
}): ReadonlyArray<OrderedNewTaskProjectItem> {
  const latestByProject = new Map<string, number>();
  for (const thread of input.threads) {
    const key = scopedProjectKey(thread.environmentId, thread.projectId);
    const at = projectActivityTimestamp(thread);
    const existing = latestByProject.get(key);
    if (existing === undefined || at > existing) {
      latestByProject.set(key, at);
    }
  }

  const entries: Array<{
    readonly item: OrderedNewTaskProjectItem;
    readonly workedAt: number;
    readonly fallbackAt: number;
    readonly index: number;
  }> = [];

  for (let index = 0; index < input.scopes.length; index += 1) {
    const scope = input.scopes[index]!;
    const target =
      input.activeEnvironmentId !== null
        ? scope.projects.find((project) => project.environmentId === input.activeEnvironmentId)
        : getProjectScopeSelectionTarget(scope, null, input.connectedEnvironmentIds);
    if (!target) continue;

    let workedAt =
      latestByProject.get(scopedProjectKey(target.environmentId, target.id)) ??
      Number.NEGATIVE_INFINITY;
    if (workedAt === Number.NEGATIVE_INFINITY) {
      for (const project of scope.projects) {
        const candidate = latestByProject.get(scopedProjectKey(project.environmentId, project.id));
        if (candidate !== undefined && candidate > workedAt) {
          workedAt = candidate;
        }
      }
    }

    const fallbackAt =
      toSortableTimestamp(target.updatedAt ?? target.createdAt) ?? Number.NEGATIVE_INFINITY;

    entries.push({
      item: {
        key: `${scope.key}:${target.environmentId}:${target.id}`,
        title: scope.title,
        target,
      },
      workedAt,
      fallbackAt,
      index,
    });
  }

  entries.sort(
    (left, right) =>
      right.workedAt - left.workedAt ||
      right.fallbackAt - left.fallbackAt ||
      left.index - right.index,
  );
  return entries.map((entry) => entry.item);
}
