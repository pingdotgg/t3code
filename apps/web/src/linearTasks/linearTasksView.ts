/** Which tasks the panel shows and in what order, from the filter, sort and project links. */
import type { LinearProject, LinearTask, LinearWorkspace } from "./linearApi";

/**
 * One project the panel can show. `this`: the Linear project linked to the open thread's T3 Code
 * project. `none`: tasks outside any Linear project.
 */
export type ProjectChoice = "this" | "none" | `linear:${string}`;
/** The projects the panel shows together; empty shows every task. */
export type TaskFilter = ReadonlyArray<ProjectChoice>;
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

/**
 * The Linear project ids the filter keeps, with `null` for tasks outside a project; `undefined`
 * when nothing narrows the list. `this` without a linked project, and projects that no longer
 * exist, narrow nothing.
 */
export function filteredProjectIds(
  filter: TaskFilter,
  workspace: LinearWorkspace | null,
  t3ProjectId: string | null,
): ReadonlySet<string | null> | undefined {
  const ids = new Set<string | null>();
  for (const choice of filter) {
    if (choice === "none") ids.add(null);
    else if (choice === "this") {
      const linked = linearProjectForT3(workspace, t3ProjectId);
      if (linked) ids.add(linked.id);
    } else {
      const id = choice.slice("linear:".length);
      if (workspace?.projects.some((project) => project.id === id)) ids.add(id);
    }
  }
  return ids.size > 0 ? ids : undefined;
}

/** Where new tasks from the panel go: the one Linear project the filter narrows to, if any. */
export function targetLinearProject(
  filter: TaskFilter,
  workspace: LinearWorkspace | null,
  t3ProjectId: string | null,
): LinearProject | null {
  const ids = filteredProjectIds(filter, workspace, t3ProjectId);
  if (ids?.size !== 1) return null;
  const [id] = ids;
  return workspace?.projects.find((project) => project.id === id) ?? null;
}

/** Turns one project on or off in the filter. */
export function toggleProjectChoice(
  filter: TaskFilter,
  choice: ProjectChoice,
  on: boolean,
): TaskFilter {
  const rest = filter.filter((item) => item !== choice);
  return on ? [...rest, choice] : rest;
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
  const keep = filteredProjectIds(input.filter, input.workspace, input.t3ProjectId);
  const visible = keep
    ? input.tasks.filter((task) => keep.has(task.project?.id ?? null))
    : input.tasks;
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
