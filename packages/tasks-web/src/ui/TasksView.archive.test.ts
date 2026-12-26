import {
  TASK_ARCHIVED_EVENT,
  TASK_STATUS_CHANGED_EVENT,
  type TaskEvent,
} from "@t3tools/tasks-contracts/v1";
import { GTProvider } from "gt-react";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { ScopedTaskListItem } from "../state/taskPages.ts";
import type { TasksPageFilters } from "./pageFilters.ts";

const passthrough = vi.hoisted(
  () =>
    (type: string) =>
    ({ children, ...props }: { children?: ReactNode }) =>
      createElement(type, props, children),
);

const toastAdd = vi.hoisted(() => vi.fn());
vi.mock("../../../../apps/web/src/components/ui/toast.tsx", () => ({
  toastManager: { add: toastAdd },
  stackedThreadToast: (toast: unknown) => toast,
}));
// A select exposes its value and change handler; tests find it by its trigger's label.
vi.mock("../../../../apps/web/src/components/ui/select.tsx", () => ({
  Select: ({
    children,
    value,
    onValueChange,
  }: {
    children: ReactNode;
    value: string;
    onValueChange: (value: string) => void;
  }) => createElement("div", { "data-select": true, value, onValueChange }, children),
  SelectTrigger: passthrough("button"),
  SelectValue: passthrough("span"),
  SelectPopup: passthrough("span"),
  SelectItem: passthrough("span"),
}));
vi.mock("../../../../apps/web/src/components/ui/collapsible.tsx", () => ({
  Collapsible: passthrough("section"),
  CollapsibleTrigger: passthrough("div"),
  CollapsibleContent: passthrough("div"),
}));
vi.mock("../../../../apps/web/src/components/ui/menu.tsx", () => ({
  Menu: passthrough("div"),
  MenuTrigger: passthrough("div"),
  MenuPopup: passthrough("div"),
  MenuItem: ({
    children,
    ...props
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onClick?: () => void;
  }) => createElement("button", { role: "menuitem", ...props }, children),
}));
vi.mock("./useOmittedThreadShell.ts", () => ({
  useOmittedThreadShell: (ref: { readonly threadId: string } | null) =>
    ref?.threadId === "thread-source" ? { title: "Origin thread", deletedAt: null } : null,
}));
vi.mock("../../../../apps/web/src/components/ProjectFavicon.tsx", () => ({
  ProjectFavicon: () => null,
}));
vi.mock("../../../../apps/web/src/components/ChatMarkdown.tsx", () => ({
  default: ({ text }: { text: string }) => createElement("div", null, text),
}));
vi.mock("./WorkspaceViewLayout.tsx", () => ({
  WorkspaceViewLayout: ({
    action,
    toolbar,
    children,
  }: {
    action?: { ariaLabel: string; label?: string; disabled?: boolean; onClick: () => void };
    toolbar?: ReactNode;
    children: ReactNode;
  }) =>
    createElement(
      "div",
      null,
      action
        ? createElement(
            "button",
            {
              "aria-label": action.ariaLabel,
              disabled: action.disabled,
              onClick: action.onClick,
            },
            action.label,
          )
        : null,
      createElement("header", null, toolbar),
      children,
    ),
}));
vi.mock("./TaskThreadLink.tsx", () => ({ TaskThreadLink: () => null }));
// Milkdown reads `document.documentElement` when it loads, which the stubbed
// document lacks; whether the lazy editor loaded during a test was timing.
vi.mock("../markdown/LazyMarkdownEditor.tsx", () => ({
  LazyMarkdownEditor: () => null,
  preloadMarkdownEditor: () => undefined,
}));
vi.mock("./agentModelOptions.ts", () => ({
  getTaskRunAgentPresentation: () => ({ agentName: "Agent", modelLabel: "Model" }),
}));
vi.mock("./ProjectIconCell.tsx", () => ({
  ProjectIconCell: () => null,
  ProjectIconHeader: () => null,
}));
vi.mock("./TagFilterCombobox.tsx", () => ({ TagFilterCombobox: () => null }));
vi.mock("./RunCountNumbers.tsx", () => ({ TableRunCounts: () => null }));
vi.mock("./TaskTagChips.tsx", () => ({ TaskTagChips: () => null }));

import { TasksView } from "./TasksView.tsx";

const created = "2026-10-07T09:00:00.000Z";
const task = (overrides: Partial<ScopedTaskListItem> = {}) =>
  ({
    id: "task-1",
    rank: "0000000000000010",
    projectId: "project-1",
    title: "Tidy the backlog",
    description: "",
    output: null,
    status: "To Do",
    priority: null,
    createdBy: "user",
    assigneeAgentRunId: null,
    sourceThreadId: null,
    sourceRunId: null,
    rootThreadId: null,
    parentTaskId: null,
    parentRunId: null,
    metadata: null,
    tags: [],
    createdAt: created,
    updatedAt: created,
    archivedAt: null,
    notBefore: null,
    triggerChangedAt: created,
    audience: "agent",
    kind: "task",
    environmentId: "local",
    projectName: "Project",
    runCounts: [],
    latestRunStatus: null,
    ...overrides,
  }) as unknown as ScopedTaskListItem;

const history: TaskEvent[] = [
  {
    id: "event-2",
    taskId: "task-1",
    kind: TASK_ARCHIVED_EVENT,
    payload: { actor: { type: "person" }, reason: "Obsolete" },
    createdAt: "2026-10-07T10:00:00.000Z",
  },
  {
    id: "event-1",
    taskId: "task-1",
    kind: TASK_STATUS_CHANGED_EVENT,
    payload: { from: "Backlog", to: "To Do", actor: { type: "thread", threadId: "thread-1" } },
    createdAt: "2026-10-07T09:30:00.000Z",
  },
] as never;

let renderer: ReactTestRenderer;
let stored: ScopedTaskListItem;
const calls = {
  update: vi.fn(),
  archive: vi.fn(),
  unarchive: vi.fn(),
  events: vi.fn(),
};
let searchRunsImpl: () => Promise<{ runs: unknown[] }> = async () => ({ runs: [] });
let updateImpl: (input: {
  status?: string;
  title?: string;
  audience?: string;
}) => Promise<ScopedTaskListItem> = async (input) => {
  stored = task({ ...stored, ...input } as Partial<ScopedTaskListItem>);
  return stored;
};
const client = {
  tasks: {
    get: async () => stored,
    subscribe: () => () => {},
    events: async (input: unknown) => {
      calls.events(input);
      return { events: history };
    },
    update: async (input: { status?: string; title?: string; audience?: string }) => {
      calls.update(input);
      return updateImpl(input);
    },
    archive: async (input: unknown) => {
      calls.archive(input);
      stored = task({ ...stored, archivedAt: "2026-10-07T10:00:00.000Z" });
      return { results: [{ id: "task-1", outcome: "archived" }] };
    },
    unarchive: async (input: unknown) => {
      calls.unarchive(input);
      stored = task({ ...stored, archivedAt: null });
      return { results: [{ id: "task-1", outcome: "unarchived" }] };
    },
  },
  agents: { searchRuns: async () => searchRunsImpl() },
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", {
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  stored = task();
  searchRunsImpl = async () => ({ runs: [] });
  updateImpl = async (input) => {
    stored = task({ ...stored, ...input } as Partial<ScopedTaskListItem>);
    return stored;
  };
  toastAdd.mockClear();
  for (const call of Object.values(calls)) call.mockClear();
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.unstubAllGlobals();
});

async function render(
  props: {
    filters?: TasksPageFilters;
    selected?: boolean;
    projects?: readonly unknown[];
    onOpenThread?: (environmentId: string, threadId: string) => void;
  } = {},
) {
  const onFiltersChange = vi.fn();
  const onOpenThread = props.onOpenThread ?? vi.fn();
  await act(async () => {
    renderer = create(
      createElement(GTProvider, {
        locale: "en",
        translations: {},
        children: createElement(TasksView, {
          projects: props.projects ?? [],
          tasks: [stored],
          statuses: ["To Do", "in progress", "done"],
          projectFilter: null,
          filters: props.filters ?? { status: "__all__", lastRun: "__all__", tags: [] },
          onFiltersChange,
          hasMore: false,
          loadingMore: false,
          onLoadMore: () => {},
          agents: [],
          runs: [],
          providerEntriesByEnvironment: new Map(),
          status: "ready",
          ...(props.selected ? { initialSelectedTaskKey: "local:task-1" } : {}),
          canMutateEnvironment: () => true,
          getClient: () => client as never,
          onReload: () => {},
          onNavigateBack: () => {},
          onOpenThread,
        } as never),
      }),
    );
  });
  return { onFiltersChange, onOpenThread };
}

function selectLabelled(label: string): ReactTestInstance {
  return renderer.root.find(
    (node) =>
      node.props["data-select"] === true &&
      node.findAll((child) => child.props["aria-label"] === label).length > 0,
  );
}

function button(label: string): ReactTestInstance {
  return renderer.root.find((node) => node.type === "button" && node.props["aria-label"] === label);
}

const text = (node: ReactTestInstance): string =>
  node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");

it("the filters show canonical statuses and default to active tasks", async () => {
  const { onFiltersChange } = await render();
  expect(text(selectLabelled("Filter by status"))).toContain("In Progress");
  const archive = selectLabelled("Filter by archive");
  expect(archive.props.value).toBe("active");
  expect(text(archive)).toContain("Active and archived");

  await act(async () => archive.props.onValueChange("archived"));
  expect(onFiltersChange).toHaveBeenLastCalledWith(
    expect.objectContaining({ archive: "archived", status: "__all__" }),
  );
  await act(async () => archive.props.onValueChange("all"));
  expect(onFiltersChange).toHaveBeenLastCalledWith(expect.objectContaining({ archive: "all" }));
});

it("an archived row is marked in the table when archived tasks are shown", async () => {
  stored = task({ archivedAt: "2026-10-07T10:00:00.000Z" });
  await render({ filters: { status: "__all__", lastRun: "__all__", tags: [], archive: "all" } });
  const row = renderer.root.find((node) => node.type === "tr" && text(node).includes("Tidy"));
  expect(text(row)).toContain("Archived");
});

it("the detail archives and unarchives the task without touching its status", async () => {
  await render({ selected: true });
  expect(text(renderer.root.findByType("header"))).not.toContain("Archived");

  await act(async () => button("Archive task").props.onClick());
  expect(calls.archive).toHaveBeenCalledWith({ ids: ["task-1"] });
  expect(calls.update).not.toHaveBeenCalled();
  const header = renderer.root.findByType("header");
  expect(text(header)).toContain("Archived");
  expect(button("Unarchive task").props.children).toBe("Unarchive");

  await act(async () => button("Unarchive task").props.onClick());
  expect(calls.unarchive).toHaveBeenCalledWith({ ids: ["task-1"] });
  expect(button("Archive task")).toBeTruthy();
});

it("choosing done only changes the status", async () => {
  await render({ selected: true });
  await act(async () => selectLabelled("Task status").props.onValueChange("done"));
  expect(calls.update).toHaveBeenCalledWith({ id: "task-1", status: "done" });
  expect(calls.archive).not.toHaveBeenCalled();
});

it("the detail moves the task to another project of its environment", async () => {
  const project = (id: string, environmentId = "local") => ({
    id,
    environmentId,
    name: id,
    favicon: null,
    workspaceRoot: `/work/${id}`,
    groupKey: `${environmentId}\0${id}`,
    pickId: id,
  });
  await render({
    selected: true,
    projects: [project("project-1"), project("project-2"), project("remote-1", "remote")],
  });
  const picker = selectLabelled("Task project");
  expect(picker.props.value).toBe("project-1");
  expect(text(picker)).toContain("project-2");
  expect(text(picker)).not.toContain("remote-1");

  await act(async () => picker.props.onValueChange("project-2"));
  expect(calls.update).toHaveBeenCalledWith({ id: "task-1", projectId: "project-2" });
});

async function openMoreInfo() {
  const trigger = renderer.root.find(
    (node) => node.type === "button" && text(node) === "More info",
  );
  expect(trigger.props["aria-expanded"]).toBe(false);
  await act(async () => trigger.props.onClick());
  return renderer.root.findByProps({ id: trigger.props["aria-controls"] });
}

it("the detail shows the status and archive history as a timeline", async () => {
  await render({ selected: true });
  expect(calls.events).toHaveBeenCalledWith(
    expect.objectContaining({
      taskId: "task-1",
      kinds: expect.arrayContaining([
        "task.status-changed",
        "task.archived",
        "task.unarchived",
        "task.verification-recorded",
        "task.agent-not-started",
        "task.no-matching-agent",
      ]),
    }),
  );
  const info = await openMoreInfo();
  expect(text(info)).not.toContain("Source thread");
  const timeline = info.find(
    (node) => node.type === "ol" && node.props["aria-label"] === "Task history",
  );
  const entries = timeline.findAllByType("li").map(text);
  expect(entries).toHaveLength(2);
  expect(entries[0]).toContain("Archived");
  expect(entries[0]).toContain("Person: Obsolete");
  expect(entries[1]).toContain("Backlog → To Do");
  expect(entries[1]).toContain("Chat agent");
});

it("the detail edits the wrapping title heading in place, guards IME, preserves focused drafts on remote updates, and reverts failed saves", async () => {
  const makeElement = (overrides: Record<string, unknown> = {}) =>
    createElement(GTProvider, {
      locale: "en",
      translations: {},
      children: createElement(TasksView, {
        projects: [],
        tasks: [stored],
        statuses: ["To Do", "done"],
        projectFilter: null,
        filters: { status: "__all__", lastRun: "__all__", tags: [] },
        onFiltersChange: () => {},
        hasMore: false,
        loadingMore: false,
        onLoadMore: () => {},
        agents: [],
        runs: [],
        providerEntriesByEnvironment: new Map(),
        status: "ready",
        initialSelectedTaskKey: "local:task-1",
        canMutateEnvironment: () => true,
        getClient: () => client as never,
        onReload: () => {},
        onNavigateBack: () => {},
        onOpenThread: () => {},
        ...overrides,
      } as never),
    });
  await act(async () => {
    renderer = create(makeElement());
  });
  const heading = () =>
    renderer.root.find(
      (node) => node.type === "textarea" && node.props["aria-label"] === "Task title",
    );
  expect(heading().props.value).toBe("Tidy the backlog");

  await act(async () => heading().props.onFocus());
  await act(async () => heading().props.onChange({ currentTarget: { value: "Edited\ntitle" } }));
  expect(heading().props.value).toBe("Edited title");

  // IME composition Enter/Escape must not blur or cancel.
  const imePrevent = vi.fn();
  const imeBlur = vi.fn();
  await act(async () =>
    heading().props.onKeyDown({
      key: "Enter",
      keyCode: 229,
      nativeEvent: { isComposing: true },
      preventDefault: imePrevent,
      currentTarget: { blur: imeBlur },
    }),
  );
  expect(imePrevent).not.toHaveBeenCalled();
  expect(imeBlur).not.toHaveBeenCalled();

  // Remote title update while focused must not clobber active typing.
  stored = task({ title: "Remote title" });
  await act(async () => renderer.update(makeElement({ tasks: [stored] })));
  expect(heading().props.value).toBe("Edited title");

  // Escape cancels and reveals the latest remote title.
  const preventDefault = vi.fn();
  const blur = vi.fn(() => heading().props.onBlur({ currentTarget: { value: "Edited title" } }));
  await act(async () =>
    heading().props.onKeyDown({
      key: "Escape",
      nativeEvent: { isComposing: false },
      preventDefault,
      currentTarget: { blur },
    }),
  );
  expect(preventDefault).toHaveBeenCalledTimes(1);
  expect(calls.update).not.toHaveBeenCalled();
  expect(heading().props.value).toBe("Remote title");

  // Focusing and blurring without typing does not overwrite a remote title update.
  await act(async () => heading().props.onFocus());
  stored = task({ title: "Newer remote title" });
  await act(async () => renderer.update(makeElement({ tasks: [stored] })));
  expect(heading().props.value).toBe("Remote title");
  await act(async () => heading().props.onBlur({ currentTarget: { value: "Remote title" } }));
  expect(calls.update).not.toHaveBeenCalled();
  expect(heading().props.value).toBe("Newer remote title");

  // Failed save drops the stuck draft and reverts to the saved title.
  updateImpl = async () => {
    throw new Error("offline");
  };
  await act(async () => heading().props.onFocus());
  await act(async () => heading().props.onChange({ currentTarget: { value: "Failed title" } }));
  await act(async () => heading().props.onBlur({ currentTarget: { value: "Failed title" } }));
  expect(calls.update).toHaveBeenCalledWith({ id: "task-1", title: "Failed title" });
  expect(heading().props.value).toBe("Newer remote title");

  // A newer edit started before an earlier failed save settles is preserved.
  let rejectFirst!: (error: Error) => void;
  updateImpl = () =>
    new Promise((_, reject) => {
      rejectFirst = reject;
    });
  await act(async () => heading().props.onFocus());
  await act(async () => heading().props.onChange({ currentTarget: { value: "First attempt" } }));
  await act(async () => heading().props.onBlur({ currentTarget: { value: "First attempt" } }));
  await act(async () => heading().props.onFocus());
  await act(async () => heading().props.onChange({ currentTarget: { value: "Second edit" } }));
  await act(async () => rejectFirst(new Error("offline")));
  expect(heading().props.value).toBe("Second edit");

  // Successful save commits the trimmed title.
  updateImpl = async (input) => {
    stored = task({ ...stored, ...input } as Partial<ScopedTaskListItem>);
    return stored;
  };
  await act(async () => heading().props.onChange({ currentTarget: { value: "  New title  " } }));
  await act(async () => heading().props.onBlur({ currentTarget: { value: "  New title  " } }));
  expect(calls.update).toHaveBeenCalledWith({ id: "task-1", title: "New title" });
  expect(heading().props.value).toBe("New title");
});

it("the task menu copies the task ID (including error toast when clipboard is unavailable) and moves the task between workers and planner", async () => {
  const writeText = vi.fn(async () => undefined);
  vi.stubGlobal("window", {
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  await render({ selected: true });

  const menuItem = (label: string) =>
    renderer.root.find(
      (node) => node.type === "button" && node.props.role === "menuitem" && text(node) === label,
    );

  await act(async () => menuItem("Copy task ID").props.onClick());
  expect(writeText).toHaveBeenCalledWith("task-1");
  expect(toastAdd).toHaveBeenCalledWith({ type: "success", title: "Task ID copied" });

  // Missing navigator.clipboard shows the error toast instead of throwing synchronously.
  toastAdd.mockClear();
  vi.stubGlobal("navigator", {});
  await act(async () => menuItem("Copy task ID").props.onClick());
  expect(toastAdd).toHaveBeenCalledWith({ type: "error", title: "Could not copy task ID" });

  await act(async () => menuItem("Move to my planner").props.onClick());
  expect(calls.update).toHaveBeenCalledWith({ id: "task-1", audience: "person" });

  await act(async () => menuItem("Move to workers").props.onClick());
  expect(calls.update).toHaveBeenCalledWith({ id: "task-1", audience: "agent" });
});

it("More info opens the source thread even when agent chats fail to refresh", async () => {
  stored = task({ sourceThreadId: "thread-source" as never });
  searchRunsImpl = async () => {
    throw new Error("network");
  };
  const { onOpenThread } = await render({ selected: true });

  expect(text(renderer.root)).toContain("Agent chats");
  expect(text(renderer.root)).not.toContain("Origin thread");
  const info = await openMoreInfo();
  const sourceButton = info.find(
    (node) => node.type === "button" && text(node) === "Origin thread",
  );
  await act(async () => sourceButton.props.onClick());
  expect(onOpenThread).toHaveBeenCalledWith("local", "thread-source");

  expect(text(renderer.root)).toContain("Could not refresh runs.");
  expect(text(renderer.root)).not.toContain("No worker has worked on this task yet.");
});
