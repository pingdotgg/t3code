import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { part, plural, T, useGT } from "gt-react";
import { ArrowLeftIcon, ListTodoIcon, PlusIcon, SearchIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type KeyboardEvent } from "react";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isElectron } from "../../env";
import { resolveShortcutCommand } from "../../keybindings";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import {
  useAllEnvironmentShellsBootstrapped,
  useProjects,
  useQuietThreadShells,
} from "../../state/entities";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { RelativeTimeLabel } from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Kbd } from "../ui/kbd";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { NewTaskDialog } from "./NewTaskDialog";
import { TaskDetail } from "./TaskDetail";
import { TaskStatus, TruncatedText } from "./TaskPresentation";
import { getLocalStorageItem } from "../../hooks/useLocalStorage";
import { deriveTasks, filterTasks, StoredSpec, taskSpecStorageKey, type Task } from "./tasks.logic";

export interface TasksSearch {
  readonly env?: string | undefined;
  readonly thread?: string | undefined;
}

const MAX_WORKER_DOTS = 8;
const taskOptionId = (key: string) => `task-option-${encodeURIComponent(key)}`;

function isTypingTarget(target: EventTarget | null) {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
  );
}

function TaskRow(props: {
  readonly task: Task;
  readonly projectName: string;
  readonly selected: boolean;
  readonly highlighted: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const { manager, workers } = props.task;
  const count = workers.length;
  return (
    <li
      id={taskOptionId(props.task.key)}
      role="option"
      aria-selected={props.selected}
      className="list-none"
    >
      <button
        type="button"
        tabIndex={-1}
        onClick={props.onSelect}
        className={cn(
          "w-full cursor-pointer rounded-lg px-3 py-2 text-start outline-none",
          props.selected ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
          props.highlighted && !props.selected && "bg-accent/60",
          props.highlighted && "ring-1 ring-inset ring-ring/60",
        )}
      >
        <div className="flex min-w-0 items-baseline gap-2">
          <TruncatedText
            text={manager.title}
            render={<span dir="auto" className="min-w-0 flex-1 truncate font-medium text-sm" />}
          />
          <span className="shrink-0 whitespace-nowrap text-muted-foreground text-xs tabular-nums">
            <RelativeTimeLabel timestamp={props.task.updatedAt} />
          </span>
        </div>
        <div className="mt-1 flex min-w-0 items-center gap-2 text-muted-foreground text-xs">
          <TaskStatus shell={manager} />
          <span className="min-w-0 truncate">{props.projectName}</span>
          <span className="ms-auto flex shrink-0 items-center">
            {workers.slice(0, MAX_WORKER_DOTS).map(({ shell }) => (
              <TaskStatus key={shell.id} shell={shell} compact />
            ))}
          </span>
          <span className="shrink-0 whitespace-nowrap">
            {gt`${plural(
              { count },
              { one: part`${{ count }} worker`, other: part`${{ count }} workers` },
            )}`}
          </span>
        </div>
      </button>
    </li>
  );
}

export function TasksPage() {
  const gt = useGT();
  const search = useSearch({ from: "/_chat/tasks" });
  const navigate = useNavigate();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const connectedIds = useConnectedEnvironmentIds();
  const shells = useQuietThreadShells();
  const projects = useProjects();
  const tasks = deriveTasks(
    shells,
    (ref) => getLocalStorageItem(taskSpecStorageKey(ref), StoredSpec) !== null,
  );
  const projectNames = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project.title]),
  );
  const projectName = (task: Task) =>
    projectNames.get(`${task.manager.environmentId}:${task.manager.projectId}`) ?? "";
  const [query, setQuery] = useState("");
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [highlightKey, setHighlightKey] = useState<string | null>(null);
  const filterRef = useRef<HTMLInputElement>(null);

  const visible = filterTasks(
    tasks.map((task) => ({ task, title: task.manager.title })),
    query,
    ({ task }) => projectName(task),
  ).map(({ task }) => task);
  const active = visible.filter((task) => task.active);
  const done = visible.filter((task) => !task.active);
  const ordered = [...active, ...done];
  const explicit =
    search.env === undefined || search.thread === undefined
      ? undefined
      : tasks.find(
          (task) => task.manager.environmentId === search.env && task.manager.id === search.thread,
        );
  const selected = explicit ?? ordered[0];
  const highlighted = ordered.find((task) => task.key === highlightKey) ?? selected;

  const select = (task: Task) =>
    void navigate({
      to: "/tasks",
      search: { env: task.manager.environmentId, thread: task.manager.id },
      replace: true,
    });

  const onFilterKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || ordered.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const index = highlighted === undefined ? -1 : ordered.indexOf(highlighted);
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = ordered[(index + step + ordered.length) % ordered.length]!;
      setHighlightKey(next.key);
      document.getElementById(taskOptionId(next.key))?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter" && highlighted !== undefined) {
      event.preventDefault();
      select(highlighted);
    }
  };

  const onDocumentKeyDown = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (event.defaultPrevented || isCommandPaletteOpen() || newTaskOpen) return;
    // The page's find is the task filter, under whatever key chat find is bound to.
    if (resolveShortcutCommand(event, keybindings) === "chat.find") {
      event.preventDefault();
      filterRef.current?.focus();
      filterRef.current?.select();
      return;
    }
    if (
      event.key.toLowerCase() === "n" &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !isTypingTarget(event.target)
    ) {
      event.preventDefault();
      setNewTaskOpen(true);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the page's document shortcuts (N, find)
  useEffect(() => {
    document.addEventListener("keydown", onDocumentKeyDown);
    return () => document.removeEventListener("keydown", onDocumentKeyDown);
  }, []);

  const newTaskButton = (
    <Button size="sm" onClick={() => setNewTaskOpen(true)}>
      <PlusIcon />
      <T>New task</T>
      <Kbd className="max-sm:hidden">N</Kbd>
    </Button>
  );

  const renderGroup = (label: string, group: ReadonlyArray<Task>) =>
    group.length === 0 ? null : (
      <section aria-label={label} className="flex flex-col gap-1">
        <h2 className="px-3 pt-2 font-medium text-muted-foreground text-xs">{label}</h2>
        <ul role="presentation" className="flex flex-col gap-0.5">
          {group.map((task) => (
            <TaskRow
              key={task.key}
              task={task}
              projectName={projectName(task)}
              selected={task === selected}
              highlighted={task === highlighted && highlightKey !== null}
              onSelect={() => {
                setHighlightKey(task.key);
                select(task);
              }}
            />
          ))}
        </ul>
      </section>
    );

  const body = !bootstrapped ? (
    <div
      className="flex flex-1 items-center justify-center gap-2 text-muted-foreground text-sm"
      role="status"
    >
      <Spinner aria-hidden />
      <T>Loading tasks…</T>
    </div>
  ) : connectedIds.length === 0 ? (
    <Empty className="flex-1">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <ListTodoIcon />
        </EmptyMedia>
        <EmptyTitle>
          <T>No environment connected</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>
            Tasks show again when an environment reconnects. Check it in{" "}
            <Link to="/settings/connections" className="underline underline-offset-2">
              Settings → Connections
            </Link>
            .
          </T>
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  ) : tasks.length === 0 ? (
    <Empty className="flex-1">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <ListTodoIcon />
        </EmptyMedia>
        <EmptyTitle>
          <T>No tasks yet</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>
            A task is a manager thread that splits a spec into sub-tasks and runs each one in a
            worker thread.
          </T>
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>{newTaskButton}</EmptyContent>
    </Empty>
  ) : (
    <div className="flex min-h-0 flex-1">
      <aside
        className={cn(
          "flex min-h-0 w-full flex-col border-e md:w-80 md:shrink-0",
          explicit !== undefined && "max-md:hidden",
        )}
      >
        <div className="p-3">
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              ref={filterRef}
              type="text"
              role="combobox"
              aria-expanded
              aria-controls="task-list"
              aria-activedescendant={
                highlightKey !== null && highlighted ? taskOptionId(highlighted.key) : undefined
              }
              aria-label={gt`Filter tasks`}
              placeholder={gt`Filter tasks`}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setHighlightKey(null);
              }}
              onKeyDown={onFilterKeyDown}
            />
          </InputGroup>
        </div>
        <div
          id="task-list"
          role="listbox"
          aria-label={gt`Tasks`}
          className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-3"
        >
          {ordered.length === 0 ? (
            <p className="px-3 py-2 text-muted-foreground text-sm">
              <T>No task matches the filter.</T>
            </p>
          ) : null}
          {renderGroup(gt({ context: "tasks with work under way" })`Active`, active)}
          {renderGroup(gt({ context: "tasks with no work under way" })`Done`, done)}
        </div>
      </aside>
      <main
        className={cn(
          "min-h-0 min-w-0 flex-1 overflow-y-auto",
          explicit === undefined && "max-md:hidden",
        )}
      >
        {explicit !== undefined ? (
          <Button
            size="sm"
            variant="ghost"
            className="m-2 md:hidden"
            onClick={() => void navigate({ to: "/tasks", search: {}, replace: true })}
          >
            <ArrowLeftIcon />
            <T>Tasks</T>
          </Button>
        ) : null}
        {selected ? <TaskDetail task={selected} projectName={projectName(selected)} /> : null}
      </main>
    </div>
  );

  return (
    <SidebarInset
      {...workspaceAreaProps("tasks", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Tasks breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T context="page title, list of tasks a manager thread runs with workers">Tasks</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          {tasks.length > 0 ? newTaskButton : null}
        </WorkspacePageHeader>
        {body}
      </div>
      <NewTaskDialog
        open={newTaskOpen}
        onOpenChange={setNewTaskOpen}
        onCreated={(ref) =>
          void navigate({ to: "/tasks", search: { env: ref.environmentId, thread: ref.threadId } })
        }
      />
    </SidebarInset>
  );
}
