import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import {
  ANYTASK_WS_METHODS,
  type AnytaskState,
  type AnytaskSummary,
  EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { create } from "zustand";

import { connectionAtomRuntime } from "../../connection/runtime";

export const DONE_DISPLAY_LIMIT = 10;
export const BOARD_POLL_INTERVAL_MS = 5_000;
export const UNAVAILABLE_POLL_INTERVAL_MS = 30_000;

export const EMPTY_ANYTASK_INPUT = {} as const;

export const SECTION_DEFAULT_OPEN: Readonly<Record<AnytaskState, boolean>> = {
  blocked: true,
  in_progress: true,
  todo: true,
  done: false,
};

interface TaskboardUiState {
  readonly selectedProjectByEnv: Readonly<Record<string, string | null>>;
  /** At most one open task per environment. */
  readonly expandedTaskIdByEnv: Readonly<Record<string, string | null>>;
  readonly detailsExpandedTaskIdsByEnv: Readonly<Record<string, Readonly<Record<string, true>>>>;
  readonly sectionOpenByEnv: Readonly<
    Record<string, Readonly<Partial<Record<AnytaskState, boolean>>>>
  >;
  readonly setSelectedProject: (environmentId: EnvironmentId, project: string | null) => void;
  /** Opens `taskId`, or closes it when it is already open. Either way Details starts collapsed. */
  readonly toggleTaskExpanded: (environmentId: EnvironmentId, taskId: string) => void;
  readonly collapseTask: (environmentId: EnvironmentId) => void;
  readonly toggleTaskDetailsExpanded: (environmentId: EnvironmentId, taskId: string) => void;
  readonly toggleSectionOpen: (environmentId: EnvironmentId, state: AnytaskState) => void;
}

const EMPTY_DETAILS: Readonly<Record<string, true>> = {};

/**
 * In-memory UI state scoped by environment so switching right-panel tabs or moving tasks between
 * sections preserves filters, the open task, open Details, and section states per host.
 */
export const useTaskboardUiStore = create<TaskboardUiState>((set) => ({
  selectedProjectByEnv: {},
  expandedTaskIdByEnv: {},
  detailsExpandedTaskIdsByEnv: {},
  sectionOpenByEnv: {},
  setSelectedProject: (environmentId, project) =>
    set((state) => ({
      selectedProjectByEnv: {
        ...state.selectedProjectByEnv,
        [environmentId]: project,
      },
    })),
  toggleTaskExpanded: (environmentId, taskId) =>
    set((state) => ({
      expandedTaskIdByEnv: {
        ...state.expandedTaskIdByEnv,
        [environmentId]: state.expandedTaskIdByEnv[environmentId] === taskId ? null : taskId,
      },
      detailsExpandedTaskIdsByEnv: {
        ...state.detailsExpandedTaskIdsByEnv,
        [environmentId]: EMPTY_DETAILS,
      },
    })),
  collapseTask: (environmentId) =>
    set((state) => ({
      expandedTaskIdByEnv: { ...state.expandedTaskIdByEnv, [environmentId]: null },
      detailsExpandedTaskIdsByEnv: {
        ...state.detailsExpandedTaskIdsByEnv,
        [environmentId]: EMPTY_DETAILS,
      },
    })),
  toggleTaskDetailsExpanded: (environmentId, taskId) =>
    set((state) => {
      const current = state.detailsExpandedTaskIdsByEnv[environmentId] ?? EMPTY_DETAILS;
      if (current[taskId]) {
        const { [taskId]: _removed, ...rest } = current;
        return {
          detailsExpandedTaskIdsByEnv: {
            ...state.detailsExpandedTaskIdsByEnv,
            [environmentId]: rest,
          },
        };
      }
      return {
        detailsExpandedTaskIdsByEnv: {
          ...state.detailsExpandedTaskIdsByEnv,
          [environmentId]: { ...current, [taskId]: true },
        },
      };
    }),
  toggleSectionOpen: (environmentId, sectionState) =>
    set((state) => {
      const current = state.sectionOpenByEnv[environmentId] ?? {};
      const isOpen = current[sectionState] ?? SECTION_DEFAULT_OPEN[sectionState];
      return {
        sectionOpenByEnv: {
          ...state.sectionOpenByEnv,
          [environmentId]: {
            ...current,
            [sectionState]: !isOpen,
          },
        },
      };
    }),
}));

const baseAnytaskBoardAtom = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:anytask-board",
  tag: ANYTASK_WS_METHODS.getBoard,
  staleTimeMs: 0,
  // Stop polling as soon as no Taskboard tab is visible.
  idleTtlMs: 0,
});

/**
 * Schedules the next poll only after the current request settles so slow CLI calls can finish
 * (or hit the server's active-only fallback) without being interrupted mid-flight.
 */
const pollingAnytaskBoardFamily = Atom.family((environmentId: EnvironmentId) => {
  const base = baseAnytaskBoardAtom({ environmentId, input: EMPTY_ANYTASK_INPUT });
  return Atom.transform(
    base,
    (get) => {
      const value = get(base);
      if (!value.waiting) {
        const snapshot = AsyncResult.getOrElse(value, () => null);
        const delayMs =
          snapshot?.status === "unavailable"
            ? UNAVAILABLE_POLL_INTERVAL_MS
            : BOARD_POLL_INTERVAL_MS;
        const handle = setTimeout(() => get.refresh(base), delayMs);
        get.addFinalizer(() => clearTimeout(handle));
      }
      return value;
    },
    { initialValueTarget: base },
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:anytask-board:${environmentId}`));
});

export function anytaskBoardAtom(target: {
  readonly environmentId: EnvironmentId;
  readonly input: typeof EMPTY_ANYTASK_INPUT;
}) {
  return pollingAnytaskBoardFamily(target.environmentId);
}

const taskUpdatedAtAtom = Atom.family((key: string) => {
  const separator = key.indexOf("\u0000");
  const environmentId = EnvironmentId.make(key.slice(0, separator));
  const id = key.slice(separator + 1);
  return Atom.make((get) => {
    const result = get(anytaskBoardAtom({ environmentId, input: EMPTY_ANYTASK_INPUT }));
    const snapshot = AsyncResult.getOrElse(result, () => null);
    return snapshot?.tasks.find((task) => task.id === id)?.updatedAt ?? null;
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:anytask-updated-at:${key}`));
});

export const anytaskTaskDetailAtom = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:anytask-task-detail",
  tag: ANYTASK_WS_METHODS.readTask,
  staleTimeMs: Number.POSITIVE_INFINITY,
  // Release taskUpdatedAtAtom on unmount so expanded tasks do not keep anytaskBoardAtom polling.
  idleTtlMs: 0,
  refreshTrigger: ({ environmentId, input }) =>
    taskUpdatedAtAtom(`${environmentId}\u0000${input.id}`),
});

export interface AnytaskSectionDefinition {
  readonly state: AnytaskState;
  readonly label: string;
}

const ANYTASK_SECTIONS: ReadonlyArray<AnytaskSectionDefinition> = [
  { state: "blocked", label: "Blocked" },
  { state: "in_progress", label: "In progress" },
  { state: "todo", label: "Todo" },
  { state: "done", label: "Done" },
];

export interface AnytaskSectionGroup {
  readonly state: AnytaskState;
  readonly label: string;
  readonly items: ReadonlyArray<AnytaskSummary>;
  readonly totalCount: number;
  readonly totalCountAtLeast: boolean;
}

interface AnytaskProjectCount {
  readonly project: string;
  readonly activeCount: number;
}

export function collectAnytaskProjects(
  tasks: ReadonlyArray<AnytaskSummary>,
  selectedProject: string | null = null,
): ReadonlyArray<AnytaskProjectCount> {
  const activeCounts = new Map<string, number>();
  for (const task of tasks) {
    const increment = task.state === "done" ? 0 : 1;
    for (const project of new Set(task.projects)) {
      activeCounts.set(project, (activeCounts.get(project) ?? 0) + increment);
    }
  }
  if (selectedProject !== null && !activeCounts.has(selectedProject)) {
    activeCounts.set(selectedProject, 0);
  }
  return Array.from(activeCounts, ([project, activeCount]) => ({ project, activeCount })).toSorted(
    (left, right) =>
      right.activeCount - left.activeCount || left.project.localeCompare(right.project),
  );
}

function filterAnytaskSummaries(
  tasks: ReadonlyArray<AnytaskSummary>,
  selectedProject: string | null,
): ReadonlyArray<AnytaskSummary> {
  if (selectedProject === null) return tasks;
  return tasks.filter((task) => task.projects.includes(selectedProject));
}

export function groupAnytaskSections(
  tasks: ReadonlyArray<AnytaskSummary>,
  totalDoneCount: number | null,
  selectedProject: string | null,
): ReadonlyArray<AnytaskSectionGroup> {
  const doneInWire = tasks.reduce((count, task) => (task.state === "done" ? count + 1 : count), 0);
  const doneTruncatedOnWire = totalDoneCount === null || doneInWire < totalDoneCount;

  // Preserve the server's exact timestamp + task-ID ordering across filtering and state grouping.
  const filtered = filterAnytaskSummaries(tasks, selectedProject);
  const byState: Record<AnytaskState, Array<AnytaskSummary>> = {
    blocked: [],
    in_progress: [],
    todo: [],
    done: [],
  };
  for (const task of filtered) {
    byState[task.state].push(task);
  }
  return ANYTASK_SECTIONS.map((section) => {
    const items = byState[section.state];
    if (section.state === "done") {
      const totalCount =
        selectedProject === null && totalDoneCount !== null
          ? Math.max(items.length, totalDoneCount)
          : items.length;
      return {
        ...section,
        items: items.slice(0, DONE_DISPLAY_LIMIT),
        totalCount,
        totalCountAtLeast: selectedProject !== null && doneTruncatedOnWire && items.length > 0,
      };
    }
    return {
      ...section,
      items,
      totalCount: items.length,
      totalCountAtLeast: false,
    };
  });
}

export function formatRelativeAge(isoTimestamp: string, nowMs: number = Date.now()): string {
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return "";
  const diffSeconds = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSeconds < 60) return "just now";
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes}m ago`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(parsed).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/**
 * The index of the last pill on the wrapped row that holds `selectedIndex`, found by packing
 * pill widths into rows the way `flex-wrap` does. The detail tray goes right after that pill.
 */
export function computeRowEndIndex(
  widths: ReadonlyArray<number>,
  gap: number,
  containerWidth: number,
  selectedIndex: number,
): number {
  // Absorbs float sum drift without packing a pill the browser wraps onto the next row.
  const tolerance = 0.05;
  let rowStart = 0;
  let lineWidth = 0;
  for (let index = 0; index < widths.length; index += 1) {
    const width = widths[index]!;
    if (index > rowStart && lineWidth + gap + width > containerWidth + tolerance) {
      if (selectedIndex < index) return index - 1;
      rowStart = index;
      lineWidth = width;
    } else {
      lineWidth = index === rowStart ? width : lineWidth + gap + width;
    }
  }
  return widths.length - 1;
}
