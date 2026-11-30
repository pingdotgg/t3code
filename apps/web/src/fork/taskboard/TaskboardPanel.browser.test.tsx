import {
  AuthFilesystemReadScope,
  type AnytaskSnapshot,
  type AnytaskSummary,
  type AnytaskTaskReadResult,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const mockState = vi.hoisted(() => ({
  canReadFilesystem: true,
  boardSnapshot: null as AnytaskSnapshot | null,
  boardPending: false,
  boardError: null as string | null,
  boardQueryCalls: 0,
  boardRefreshCalls: 0,
  taskReadResults: new Map<string, AnytaskTaskReadResult>(),
}));

vi.mock(import("../../state/session"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useEnvironmentScope: (_environmentId: EnvironmentId | null, scope: string) =>
      scope === AuthFilesystemReadScope ? mockState.canReadFilesystem : true,
  };
});

vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() =>
        Atom.make(() => ({
          homeDirectory: "/home/dev",
          availableEditors: [],
          environment: {
            capabilities: { issues: false },
            platform: { os: "linux" },
          },
        }))) as unknown as typeof actual.serverEnvironment.configValueAtom,
    },
  };
});

vi.mock(import("../../state/query"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useEnvironmentQuery: ((atom: unknown) => {
      if (atom === null) {
        return { data: null, isPending: false, error: null, refresh: () => {} };
      }
      const label = String((atom as { label?: unknown }).label ?? "");
      if (label.includes("anytask-task-detail")) {
        const taskId = Array.from(mockState.taskReadResults.keys())[0] ?? "t-1";
        return {
          data: mockState.taskReadResults.get(taskId) ?? null,
          isPending: false,
          error: null,
          refresh: () => {},
        };
      }
      mockState.boardQueryCalls += 1;
      return {
        data: mockState.boardSnapshot,
        isPending: mockState.boardPending,
        error: mockState.boardError,
        refresh: () => {
          mockState.boardRefreshCalls += 1;
        },
      };
    }) as typeof actual.useEnvironmentQuery,
  };
});

import { HiddenThreadContext } from "../../components/chat/backgroundThread";
import { useTaskboardUiStore } from "./anytaskState";
import { TaskboardPanel } from "./TaskboardPanel";

const threadRef = {
  environmentId: EnvironmentId.make("env-taskboard-1"),
  threadId: ThreadId.make("thread-1"),
};

function makeTask(overrides: Partial<AnytaskSummary> & { id: string }): AnytaskSummary {
  return {
    title: `Task ${overrides.id}`,
    state: "todo",
    projects: ["t3code"],
    threadKey: null,
    status: null,
    ask: null,
    createdAt: "2026-11-29T10:00:00.000000Z",
    updatedAt: "2026-11-29T12:00:00.000000Z",
    hasBody: false,
    ...overrides,
  };
}

function resetMockState() {
  mockState.canReadFilesystem = true;
  mockState.boardPending = false;
  mockState.boardError = null;
  mockState.boardQueryCalls = 0;
  mockState.boardRefreshCalls = 0;
  mockState.taskReadResults = new Map();
  useTaskboardUiStore.setState({
    selectedProjectByEnv: {},
    expandedTaskIdsByEnv: {},
    sectionOpenByEnv: {},
  });
  mockState.boardSnapshot = {
    status: "ready",
    tasks: [
      makeTask({
        id: "t-1",
        title: "Approve rollout",
        state: "blocked",
        projects: ["t3code"],
        status: "Waiting on confirmation",
        ask: "Deploy to prod now?",
        hasBody: true,
      }),
      makeTask({
        id: "t-2",
        title: "Run benchmarks",
        state: "in_progress",
        projects: ["other"],
        status: "50% complete",
      }),
      ...Array.from({ length: 12 }, (_, idx) => {
        const reverseIdx = 11 - idx;
        return makeTask({
          id: `t-done-${reverseIdx + 1}`,
          title: `Finished ${reverseIdx + 1}`,
          state: "done",
          projects: ["t3code"],
          updatedAt: `2026-11-29T${String(reverseIdx).padStart(2, "0")}:00:00.000000Z`,
        });
      }),
    ],
    totalDoneCount: 15,
    message: null,
  };
  mockState.taskReadResults.set("t-1", {
    status: "ok",
    detail: {
      id: "t-1",
      updatedAt: "2026-11-29T12:00:00.000000Z",
      body: "Review checklist:\n\n- Check [notes](~/notes.md)\n- Ignore [readme](README.md)",
    },
    message: null,
  });
}

describe("TaskboardPanel", () => {
  it("renders title-only rows, hides Done by default with 10-item cap, unwraps expanded titles, and keeps keyboard focus", async () => {
    resetMockState();
    await using screen = await render(<TaskboardPanel threadRef={threadRef} />);

    await expect.element(screen.getByText("Approve rollout")).toBeVisible();
    await expect.element(screen.getByText("Run benchmarks")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Waiting on confirmation");
    expect(screen.container.textContent).not.toContain("Finished 12");

    // Expand Done section and confirm exactly 10 of 15 items are rendered (newest 10: t-done-12..t-done-3).
    const doneHeader = screen.getByRole("button", { name: /Done/ });
    await doneHeader.click();
    await expect.element(screen.getByText("10 / 15")).toBeVisible();
    const doneSection = screen.container.querySelector('section[aria-label="Done"]');
    const doneRowIds = Array.from(
      doneSection?.querySelectorAll<HTMLElement>('[data-slot="anytask-row"]') ?? [],
    ).map((row) => row.dataset.taskId);
    expect(doneRowIds).toHaveLength(10);
    expect(doneRowIds[0]).toBe("t-done-12");
    expect(doneRowIds).not.toContain("t-done-2");
    expect(doneRowIds).not.toContain("t-done-1");

    // Expand blocked task: title switches from truncated to wrapped and keyboard focus stays on toggle button.
    const taskButton = screen.getByRole("button", { name: "Approve rollout" });
    const rawButton = taskButton.element() as HTMLButtonElement;
    const titleSpan = rawButton.querySelector("span:last-of-type");
    expect(titleSpan?.classList.contains("truncate")).toBe(true);
    rawButton.focus();
    expect(document.activeElement).toBe(rawButton);
    await taskButton.click();
    expect(document.activeElement).toBe(rawButton);
    expect(titleSpan?.classList.contains("truncate")).toBe(false);
    expect(titleSpan?.classList.contains("whitespace-normal")).toBe(true);
    expect(screen.container.textContent).toContain("Deploy to prod now?");
    expect(screen.container.textContent).toContain("Waiting on confirmation");
    expect(screen.container.textContent).toContain("Review checklist:");
    expect(
      screen.container.querySelector('a.chat-markdown-file-link[href="/home/dev/notes.md"]'),
    ).not.toBeNull();
    expect(screen.container.querySelector('a[href="README.md"]')).toBeNull();
  });

  it("persists project filter and expanded rows across tab unmount/remount while isolating environments", async () => {
    resetMockState();
    {
      await using first = await render(<TaskboardPanel threadRef={threadRef} />);
      await first.getByRole("button", { name: "other" }).click();
      expect(first.container.textContent).toContain("Run benchmarks");
      expect(first.container.textContent).not.toContain("Approve rollout");
      await first.getByRole("button", { name: "Run benchmarks" }).click();
      expect(first.container.textContent).toContain("50% complete");
    }

    // Remounting the Taskboard tab keeps the project filter and expanded task row.
    await using remounted = await render(<TaskboardPanel threadRef={threadRef} />);
    expect(remounted.container.textContent).toContain("Run benchmarks");
    expect(remounted.container.textContent).toContain("50% complete");
    expect(remounted.container.textContent).not.toContain("Approve rollout");

    // Switching to another environment does not leak the filter or expansion.
    const otherEnvRef = {
      environmentId: EnvironmentId.make("env-taskboard-2"),
      threadId: ThreadId.make("thread-2"),
    };
    await remounted.rerender(<TaskboardPanel threadRef={otherEnvRef} />);
    expect(remounted.container.textContent).toContain("Approve rollout");
    expect(remounted.container.textContent).not.toContain("50% complete");
  });

  it("keeps the active-only fallback notice visible even when the filtered project has no visible tasks", async () => {
    resetMockState();
    mockState.boardSnapshot = {
      status: "ready",
      tasks: [makeTask({ id: "t-1", title: "Active task", state: "in_progress", projects: ["a"] })],
      totalDoneCount: null,
      message: "Completed tasks omitted because the archive exceeded the snapshot limit.",
    };
    useTaskboardUiStore.getState().setSelectedProject(threadRef.environmentId, "archived-only");

    await using screen = await render(<TaskboardPanel threadRef={threadRef} />);
    expect(screen.container.textContent).toContain("No tasks in archived-only");
    expect(screen.container.textContent).toContain("Completed tasks omitted");
  });

  it("disables Refresh while a board request is pending", async () => {
    resetMockState();
    mockState.boardPending = true;
    await using screen = await render(<TaskboardPanel threadRef={threadRef} />);
    const refreshButton = screen
      .getByRole("button", { name: "Refresh tasks" })
      .element() as HTMLButtonElement;
    expect(refreshButton.disabled).toBe(true);
    expect(mockState.boardRefreshCalls).toBe(0);
  });

  it("pauses board queries while HiddenThreadContext is true", async () => {
    resetMockState();
    await using _screen = await render(
      <HiddenThreadContext value={true}>
        <TaskboardPanel threadRef={threadRef} visible />
      </HiddenThreadContext>,
    );
    expect(mockState.boardQueryCalls).toBe(0);
  });

  it("shows a permission notice instead of querying when filesystem:read is missing", async () => {
    resetMockState();
    mockState.canReadFilesystem = false;
    await using screen = await render(<TaskboardPanel threadRef={threadRef} />);
    await expect.element(screen.getByText("Tasks unavailable")).toBeVisible();
    expect(mockState.boardQueryCalls).toBe(0);
  });
});
