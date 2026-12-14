/** Linear tasks for the header panel and the composer: sign-in state, the cached list, and edits. */
import { create } from "zustand";

import { ensureLocalApi } from "~/localApi";
import {
  addT3ProjectLink,
  createTask,
  fetchMyTasks,
  fetchWorkspace,
  removeT3ProjectLink,
  setTaskState,
  type LinearProject,
  type LinearTask,
  type LinearWorkspace,
} from "./linearApi";
import {
  isLinearAuthError,
  readStoredSession,
  signInWithLinear,
  signOutOfLinear,
} from "./linearAuth";
import type { ProjectChoice, TaskFilter, TaskSort } from "./linearTasksView";

const TEAM_STORAGE_KEY = "t3code:linear-tasks:team:v1";
const VIEW_STORAGE_KEY = "t3code:linear-tasks:view:v1";

interface TaskView {
  readonly filter: TaskFilter;
  readonly sort: TaskSort;
}

const DEFAULT_VIEW: TaskView = { filter: ["this"], sort: "updated" };

/** Reads the saved view. Older versions saved one project choice, or `all`, as a string. */
function readStoredView(): TaskView {
  try {
    const stored = JSON.parse(localStorage.getItem(VIEW_STORAGE_KEY) ?? "null") as {
      filter?: unknown;
      sort?: TaskSort;
    } | null;
    const filter = Array.isArray(stored?.filter)
      ? (stored.filter as TaskFilter)
      : typeof stored?.filter === "string"
        ? stored.filter === "all"
          ? []
          : [stored.filter as ProjectChoice]
        : DEFAULT_VIEW.filter;
    return { filter, sort: stored?.sort ?? DEFAULT_VIEW.sort };
  } catch {
    return DEFAULT_VIEW;
  }
}
/** A list younger than this is shown as is when the panel opens again. */
const FRESH_MS = 30 * 1000;

type AuthStatus = "signed-out" | "signing-in" | "signed-in";

interface LinearTasksState {
  readonly status: AuthStatus;
  readonly workspace: LinearWorkspace | null;
  readonly tasks: ReadonlyArray<LinearTask>;
  readonly teamId: string | null;
  readonly view: TaskView;
  readonly loading: boolean;
  readonly loadedAt: number;
  readonly error: string | null;
  readonly signIn: () => Promise<void>;
  readonly cancelSignIn: () => void;
  readonly signOut: () => Promise<void>;
  /** Reloads unless the list is fresh; `force` always reloads. */
  readonly load: (options?: { force?: boolean }) => Promise<void>;
  readonly setTeam: (teamId: string) => void;
  readonly setView: (view: Partial<TaskView>) => void;
  /** Links a T3 Code project to one Linear project, or unlinks it with `linearProjectId: null`. */
  readonly linkProject: (input: {
    readonly t3ProjectId: string;
    readonly t3ProjectTitle: string;
    readonly linearProjectId: string | null;
  }) => Promise<void>;
  /** With a Linear project, the task goes there, in its team when the picked team isn't in it. */
  readonly create: (input: {
    title: string;
    description?: string;
    project?: LinearProject | null;
  }) => Promise<LinearTask>;
  readonly complete: (task: LinearTask) => Promise<void>;
  readonly reopen: (task: LinearTask) => Promise<void>;
}

let signInAbort: AbortController | null = null;

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong with Linear.";

/** First line is the title; the rest, if any, is the description. */
export function splitTaskText(text: string): { title: string; description?: string } {
  const trimmed = text.trim();
  const newline = trimmed.indexOf("\n");
  if (newline === -1) return { title: trimmed };
  const description = trimmed.slice(newline + 1).trim();
  return {
    title: trimmed.slice(0, newline).trim(),
    ...(description ? { description } : {}),
  };
}

export const useLinearTasksStore = create<LinearTasksState>((set, get) => {
  const handleFailure = (error: unknown) => {
    if (isLinearAuthError(error) && error.reason === "signed-out") {
      set({ status: "signed-out", workspace: null, tasks: [], loadedAt: 0, error: null });
      return;
    }
    set({ error: errorMessage(error) });
  };
  const replaceTask = (task: LinearTask) =>
    set((state) => ({ tasks: state.tasks.map((item) => (item.id === task.id ? task : item)) }));
  const moveTask = async (task: LinearTask, type: "completed" | "unstarted") => {
    const team = get().workspace?.teams.find((item) => item.id === task.team.id);
    const target =
      team?.states.find((state) => state.type === type) ??
      (type === "unstarted" ? team?.states.find((state) => state.type === "backlog") : undefined);
    if (!target) return;
    replaceTask({ ...task, state: target });
    try {
      replaceTask(await setTaskState(task.id, target.id));
    } catch (error) {
      replaceTask(task);
      handleFailure(error);
    }
  };

  return {
    status: readStoredSession() ? "signed-in" : "signed-out",
    workspace: null,
    tasks: [],
    teamId: localStorage.getItem(TEAM_STORAGE_KEY),
    view: readStoredView(),
    loading: false,
    loadedAt: 0,
    error: null,

    signIn: async () => {
      signInAbort?.abort();
      const abort = new AbortController();
      signInAbort = abort;
      set({ status: "signing-in", error: null });
      try {
        await signInWithLinear((url) => ensureLocalApi().shell.openExternal(url), abort.signal);
        set({ status: "signed-in" });
        await get().load({ force: true });
      } catch (error) {
        if (signInAbort !== abort) return;
        const cancelled = isLinearAuthError(error) && error.reason === "cancelled";
        set({ status: "signed-out", error: cancelled ? null : errorMessage(error) });
      } finally {
        if (signInAbort === abort) signInAbort = null;
      }
    },

    cancelSignIn: () => {
      signInAbort?.abort();
      signInAbort = null;
      set({ status: "signed-out", error: null });
    },

    signOut: async () => {
      await signOutOfLinear();
      set({ status: "signed-out", workspace: null, tasks: [], loadedAt: 0, error: null });
    },

    load: async (options) => {
      const state = get();
      if (state.status !== "signed-in" || state.loading) return;
      if (!options?.force && Date.now() - state.loadedAt < FRESH_MS) return;
      set({ loading: true });
      try {
        const [workspace, tasks] = await Promise.all([
          state.workspace && !options?.force ? Promise.resolve(state.workspace) : fetchWorkspace(),
          fetchMyTasks(),
        ]);
        // Without a saved pick, new tasks go to the team the latest task is in.
        const teamId = workspace.teams.some((team) => team.id === get().teamId)
          ? get().teamId
          : (tasks[0]?.team.id ?? workspace.teams[0]?.id ?? null);
        set({ workspace, tasks, teamId, loadedAt: Date.now(), error: null });
      } catch (error) {
        handleFailure(error);
      } finally {
        set({ loading: false });
      }
    },

    setTeam: (teamId) => {
      localStorage.setItem(TEAM_STORAGE_KEY, teamId);
      set({ teamId });
    },

    setView: (view) => {
      const next = { ...get().view, ...view };
      localStorage.setItem(VIEW_STORAGE_KEY, JSON.stringify(next));
      set({ view: next });
    },

    linkProject: async ({ t3ProjectId, t3ProjectTitle, linearProjectId }) => {
      const workspace = get().workspace;
      if (!workspace) return;
      // One Linear project per T3 Code project, and one T3 Code project per Linear project.
      const stale = workspace.projects.filter(
        (project) =>
          project.t3Link &&
          (project.t3Link.projectId === t3ProjectId || project.id === linearProjectId),
      );
      try {
        for (const project of stale) {
          if (project.t3Link) await removeT3ProjectLink(project.t3Link.linkId);
        }
        if (linearProjectId) {
          await addT3ProjectLink({ linearProjectId, t3ProjectId, t3ProjectTitle });
        }
      } catch (error) {
        handleFailure(error);
      }
      await get().load({ force: true });
    },

    create: async ({ project, ...input }) => {
      let { workspace, teamId } = get();
      if (!workspace) {
        await get().load({ force: true });
        ({ workspace, teamId } = get());
      }
      if (project && teamId && !project.teamIds.includes(teamId)) {
        teamId = project.teamIds[0] ?? teamId;
      }
      if (!workspace || !teamId) throw new Error("Pick a Linear team first.");
      try {
        const task = await createTask({
          ...input,
          teamId,
          projectId: project?.id,
          assigneeId: workspace.viewer.id,
        });
        set((state) => ({ tasks: [task, ...state.tasks], error: null }));
        return task;
      } catch (error) {
        handleFailure(error);
        throw error;
      }
    },

    complete: (task) => moveTask(task, "completed"),
    reopen: (task) => moveTask(task, "unstarted"),
  };
});
