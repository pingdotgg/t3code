import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectListEntriesResult,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";

import { useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { toastManager } from "../ui/toast";
import {
  deriveTasks,
  parseTaskSpecPath,
  TASK_SPEC_ROOT,
  taskSpecPath,
  type Task,
  type TaskSpec,
} from "./tasks.logic";

const listing = (environmentId: EnvironmentId, cwd: string, directoryPath: string) =>
  projectEnvironment.listEntries({ environmentId, input: { cwd, directoryPath } });

interface TaskSpecs {
  /** Keyed by `threadKey`. */
  readonly specs: ReadonlyMap<string, TaskSpec>;
  /** A listing has not answered yet. */
  readonly loading: boolean;
}

/** One project's spec files. The server lists one folder level per call. */
const projectSpecsAtom = Atom.family((key: string) => {
  const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
  return Atom.make((get): TaskSpecs => {
    const specs = new Map<string, TaskSpec>();
    let loading = false;
    // A project without `.t3/specs` answers with an error: it has no specs.
    const entriesOf = (result: AsyncResult.AsyncResult<ProjectListEntriesResult, unknown>) => {
      if (AsyncResult.isInitial(result)) loading = true;
      return AsyncResult.getOrElse(result, () => null)?.entries ?? [];
    };
    for (const entry of entriesOf(get(listing(environmentId, cwd, TASK_SPEC_ROOT)))) {
      const files =
        entry.kind === "directory"
          ? entriesOf(get(listing(environmentId, cwd, entry.path)))
          : [entry];
      for (const file of files) {
        const parsed = file.kind === "file" ? parseTaskSpecPath(file.path) : null;
        if (parsed !== null) {
          specs.set(threadKey({ environmentId, threadId: parsed.threadId }), parsed.spec);
        }
      }
    }
    return { specs, loading };
  }).pipe(Atom.withLabel(`task-specs:${key}`));
});

const projectKey = (environmentId: EnvironmentId, cwd: string) =>
  JSON.stringify([environmentId, cwd]);

const allSpecsAtom = Atom.make((get): TaskSpecs => {
  const specs = new Map<string, TaskSpec>();
  let loading = false;
  for (const project of get(environmentProjects.projectsAtom)) {
    if (project.archivedAt != null) continue;
    const projectSpecs = get(
      projectSpecsAtom(projectKey(project.environmentId, project.workspaceRoot)),
    );
    loading ||= projectSpecs.loading;
    for (const [thread, spec] of projectSpecs.specs) specs.set(thread, spec);
  }
  return { specs, loading };
}).pipe(Atom.withLabel("task-specs:all"));

const EMPTY_SPECS_ATOM = Atom.make<TaskSpecs>({ specs: new Map(), loading: false });

/** Spec files of every unarchived project. */
export function useAllTaskSpecs(): TaskSpecs {
  return useAtomValue(allSpecsAtom);
}

/** Quiet shells hold still while threads stream, so this derives again only on real changes. */
const allTasksAtom = Atom.make((get) =>
  deriveTasks(get(environmentThreadShells.quietThreadShellsAtom), get(allSpecsAtom).specs),
).pipe(Atom.withLabel("tasks:all"));

export function useAllTasks(): ReadonlyArray<Task> {
  return useAtomValue(allTasksAtom);
}

/** The task or subtask a thread manages, or null. */
const taskAtom = Atom.family((key: string) =>
  Atom.make((get): Task | null => {
    for (const task of get(allTasksAtom)) {
      for (const candidate of [task, ...task.subtasks]) {
        if (candidate.key === key) return candidate;
      }
    }
    return null;
  }).pipe(Atom.withLabel(`tasks:one:${key}`)),
);

export function useTask(ref: ScopedThreadRef): Task | null {
  return useAtomValue(taskAtom(threadKey(ref)));
}

/** The thread's spec file in its project, or null. */
export function useThreadTaskSpec(
  ref: ScopedThreadRef,
  workspaceRoot: string | undefined,
): TaskSpec | null {
  const specs = useAtomValue(
    workspaceRoot === undefined
      ? EMPTY_SPECS_ATOM
      : projectSpecsAtom(projectKey(ref.environmentId, workspaceRoot)),
  );
  return specs.specs.get(threadKey(ref)) ?? null;
}

/** Reads the spec folders again after a new spec file. */
export function refreshTaskSpecs(
  environmentId: EnvironmentId,
  cwd: string,
  parentThreadId: ThreadId | null,
): void {
  appAtomRegistry.refresh(listing(environmentId, cwd, TASK_SPEC_ROOT));
  if (parentThreadId !== null) {
    appAtomRegistry.refresh(listing(environmentId, cwd, `${TASK_SPEC_ROOT}/${parentThreadId}`));
  }
}

/** Opens the thread; with a spec path, the spec file opens in its right panel. */
export function useOpenTaskThread() {
  const navigate = useNavigate();
  return (ref: ScopedThreadRef, specPath?: string) => {
    if (specPath !== undefined) useRightPanelStore.getState().openFile(ref, specPath);
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };
}

/** Makes a thread a subtask: its spec file goes in the task's spec folder. */
export function useAddSubtaskSpec() {
  const gt = useGT();
  const m = useMessages();
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const addSubtaskSpec = async (
    environmentId: EnvironmentId,
    cwd: string,
    threadId: ThreadId,
    taskThreadId: ThreadId,
    contents: string,
  ): Promise<void> => {
    const written = await writeFile({
      environmentId,
      input: { cwd, relativePath: taskSpecPath(threadId, taskThreadId), contents },
    });
    if (written._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not add the thread to the task`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(written), m) ?? gt`An error occurred.`,
        actionProps: {
          children: gt`Retry`,
          onClick: () => void addSubtaskSpec(environmentId, cwd, threadId, taskThreadId, contents),
        },
      });
      return;
    }
    refreshTaskSpecs(environmentId, cwd, taskThreadId);
  };
  return addSubtaskSpec;
}
