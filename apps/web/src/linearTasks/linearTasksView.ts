/** Which tasks the panel shows and in what order, from the filter, sort and project links. */
import type { LinearProject, LinearTask, LinearWorkspace } from "./linearApi";

/**
 * `this`: the Linear project linked to the open thread's T3 Code project, or every task when
 * that project has no link. `none`: tasks outside any Linear project.
 */
export type TaskFilter = "this" | "all" | "none" | `linear:${string}`;
export type TaskSort = "updated" | "project" | "priority";

export interface TaskGroup {
  readonly key: string;
  readonly project: LinearProject | null;
  readonly tasks: ReadonlyArray<LinearTask>;
}

export function linearProjectForT3(
  workspace: LinearWorkspace | null,
  t3ProjectId: string | null,
): LinearProject | null {
  if (!workspace || !t3ProjectId) return null;
  return workspace.projects.find((project) => project.t3Link?.projectId === t3ProjectId) ?? null;
}

/** The Linear project the filter narrows to; `null` for none, `undefined` for no narrowing. */
export function filteredLinearProject(
  filter: TaskFilter,
  workspace: LinearWorkspace | null,
  t3ProjectId: string | null,
): LinearProject | null | undefined {
  if (filter === "all") return undefined;
  if (filter === "none") return null;
  if (filter === "this") return linearProjectForT3(workspace, t3ProjectId) ?? undefined;
  const id = filter.slice("linear:".length);
  return workspace?.projects.find((project) => project.id === id) ?? undefined;
}

// Linear's priority 0 means none; 1 is urgent, 4 is low.
const priorityRank = (priority: number) => (priority === 0 ? 5 : priority);

export function groupTasks(input: {
  readonly tasks: ReadonlyArray<LinearTask>;
  readonly workspace: LinearWorkspace | null;
  readonly filter: TaskFilter;
  readonly sort: TaskSort;
  readonly t3ProjectId: string | null;
}): ReadonlyArray<TaskGroup> {
  const narrowTo = filteredLinearProject(input.filter, input.workspace, input.t3ProjectId);
  const visible = input.tasks.filter((task) =>
    narrowTo === undefined ? true : (task.project?.id ?? null) === (narrowTo?.id ?? null),
  );
  const ordered =
    input.sort === "priority"
      ? [...visible].sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority))
      : visible;
  if (input.sort !== "project") return [{ key: "all", project: null, tasks: ordered }];

  const projects = new Map(input.workspace?.projects.map((project) => [project.id, project]));
  const groups = new Map<string, LinearTask[]>();
  for (const task of ordered) {
    const key = task.project?.id ?? "";
    groups.set(key, [...(groups.get(key) ?? []), task]);
  }
  return [...groups.entries()]
    .map(([key, tasks]) => ({
      key: key || "none",
      project: projects.get(key) ?? null,
      name: tasks[0]?.project?.name ?? "",
      tasks,
    }))
    .sort((a, b) => (a.key === "none" ? 1 : b.key === "none" ? -1 : a.name.localeCompare(b.name)))
    .map(({ key, project, tasks }) => ({ key, project, tasks }));
}
