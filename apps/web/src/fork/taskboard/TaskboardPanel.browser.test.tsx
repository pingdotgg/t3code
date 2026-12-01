import {
  AuthFilesystemReadScope,
  type AnytaskSnapshot,
  type AnytaskSummary,
  type AnytaskTaskReadResult,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const mockState = vi.hoisted(() => ({
  canReadFilesystem: true,
  boardSnapshot: null as AnytaskSnapshot | null,
  boardPending: false,
  boardError: null as string | null,
  boardQueryCalls: 0,
  boardRefreshCalls: 0,
  detailQueryCalls: 0,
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
        mockState.detailQueryCalls += 1;
        const matchedTaskId = label.match(/\b(t-[1-9][0-9]*)\b/)?.[1];
        const taskId = matchedTaskId ?? Array.from(mockState.taskReadResults.keys())[0] ?? "t-1";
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

import { observeAssistantCitationCommentSource } from "../../components/chat/AssistantCitationSource";
import { HiddenThreadContext } from "../../components/chat/backgroundThread";
import { resolveAssistantCitationRange } from "../../lib/assistantTextSelection";
import { useRightPanelStore } from "../../rightPanelStore";
import { useTaskboardUiStore } from "./anytaskState";
import { TaskboardPanel } from "./TaskboardPanel";

const threadRef = {
  environmentId: EnvironmentId.make("env-taskboard-1"),
  threadId: ThreadId.make("thread-1"),
};

function makeTask(overrides: Partial<AnytaskSummary> & { id: string }): AnytaskSummary {
  return {
    title: `Task ${overrides.id}`,
    overview: null,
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
  mockState.detailQueryCalls = 0;
  mockState.taskReadResults = new Map();
  useTaskboardUiStore.setState({
    selectedProjectByEnv: {},
    expandedTaskIdsByEnv: {},
    detailsExpandedTaskIdsByEnv: {},
    sectionOpenByEnv: {},
  });
  useRightPanelStore.setState({ byThreadKey: {} });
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

  it("exposes citation source attributes and notifies comment observers when TaskboardPanel unmounts", async () => {
    resetMockState();
    const onCite = vi.fn();
    const onUnavailable = vi.fn();
    let disposeObserver: (() => void) | undefined;
    try {
      {
        await using screen = await render(
          <TaskboardPanel threadRef={threadRef} onCiteAssistantText={onCite} />,
        );
        await screen.getByRole("button", { name: "Approve rollout" }).click();

        const viewport = screen.container.querySelector<HTMLElement>(
          '[data-assistant-citation-viewport="true"]',
        );
        const source = screen.container.querySelector<HTMLElement>(
          '[data-assistant-citation-source="taskboard-task-t-1"]',
        );
        expect(viewport).not.toBeNull();
        expect(source).not.toBeNull();
        expect(source?.getAttribute("data-assistant-citation-environment")).toBe(
          threadRef.environmentId,
        );
        expect(source?.getAttribute("data-assistant-citation-thread")).toBe(threadRef.threadId);

        const citation = {
          version: 1 as const,
          ...threadRef,
          messageId: MessageId.make("taskboard-task-t-1"),
          text: "Deploy to prod now?",
          start: 0,
          end: 19,
          prefix: "",
          suffix: "",
        };
        const range = resolveAssistantCitationRange(source!, citation);
        expect(range).not.toBeNull();

        disposeObserver = observeAssistantCitationCommentSource({
          anchor: { source: source!, range: range!, viewport: viewport! },
          citation,
          onUnavailable,
        });
        expect(onUnavailable).not.toHaveBeenCalled();
      }

      // Unmounting TaskboardPanel runs releaseTaskboardCitationViewport, notifying the observer.
      await vi.waitFor(() => {
        expect(onUnavailable).toHaveBeenCalledTimes(1);
      });
    } finally {
      disposeObserver?.();
    }
  });

  it("shows Cite side-by-side, clears it on thread switch, and omits Cite in modal dialogs or when maximized", async () => {
    resetMockState();
    const onCite = vi.fn(() => true);

    // Side-by-side docked layout: Cite toolbar appears on selection and clears on thread switch.
    {
      await using screen = await render(
        <div style={{ width: 360, height: 480 }}>
          <TaskboardPanel threadRef={threadRef} onCiteAssistantText={onCite} />
        </div>,
      );
      await screen.getByRole("button", { name: "Approve rollout" }).click();
      await userEvent.tripleClick(screen.getByText("Deploy to prod now?"));

      const citeLocator = page.getByRole("button", { name: "Cite selection in composer" });
      await expect.element(citeLocator).toBeVisible();

      const nextThreadRef = {
        environmentId: threadRef.environmentId,
        threadId: ThreadId.make("thread-2"),
      };
      await screen.rerender(
        <div style={{ width: 360, height: 480 }}>
          <TaskboardPanel threadRef={nextThreadRef} onCiteAssistantText={onCite} />
        </div>,
      );
      expect(
        document.body.querySelector('button[aria-label="Cite selection in composer"]'),
      ).toBeNull();
      window.getSelection()?.removeAllRanges();
    }

    // Narrow-screen modal sheet ([role="dialog"]): Cite toolbar is omitted so modal focus stays intact.
    {
      resetMockState();
      await using dialogScreen = await render(
        <div role="dialog" aria-modal="true" style={{ width: 360, height: 480 }}>
          <TaskboardPanel threadRef={threadRef} onCiteAssistantText={onCite} />
        </div>,
      );
      await dialogScreen.getByRole("button", { name: "Approve rollout" }).click();
      await userEvent.tripleClick(dialogScreen.getByText("Deploy to prod now?"));
      expect(
        document.body.querySelector('button[aria-label="Cite selection in composer"]'),
      ).toBeNull();
      window.getSelection()?.removeAllRanges();
    }

    // Maximized right panel: Cite toolbar is omitted while the main composer is obscured/inert.
    {
      resetMockState();
      useRightPanelStore.getState().open(threadRef, "taskboard");
      useRightPanelStore.getState().setMaximized(threadRef, true);
      await using maxScreen = await render(
        <div style={{ width: 360, height: 480 }}>
          <TaskboardPanel threadRef={threadRef} onCiteAssistantText={onCite} />
        </div>,
      );
      await maxScreen.getByRole("button", { name: "Approve rollout" }).click();
      await userEvent.tripleClick(maxScreen.getByText("Deploy to prod now?"));
      expect(
        document.body.querySelector('button[aria-label="Cite selection in composer"]'),
      ).toBeNull();
      window.getSelection()?.removeAllRanges();
    }
  });

  it("shows overview directly, keeps the body behind Details until clicked, and resets Details on collapse", async () => {
    resetMockState();
    useTaskboardUiStore.setState({
      sectionOpenByEnv: { [threadRef.environmentId]: { todo: true, in_progress: true } },
    });
    mockState.boardSnapshot = {
      status: "ready",
      tasks: [
        makeTask({
          id: "t-10",
          title: "Ship overview",
          state: "in_progress",
          overview: "Adds a qualitative overview line for each task.",
          status: "Testing",
          hasBody: true,
        }),
        makeTask({ id: "t-11", title: "Overview only", overview: "Just an overview." }),
        makeTask({ id: "t-12", title: "Legacy card", hasBody: true }),
      ],
      totalDoneCount: 0,
      message: null,
    };
    mockState.taskReadResults = new Map([
      [
        "t-10",
        {
          status: "ok",
          detail: { id: "t-10", updatedAt: "2026-11-29T12:00:00.000000Z", body: "Agent log body" },
          message: null,
        },
      ],
      [
        "t-12",
        {
          status: "ok",
          detail: {
            id: "t-12",
            updatedAt: "2026-11-29T12:00:00.000000Z",
            body: "Legacy card body",
          },
          message: null,
        },
      ],
    ]);
    await using screen = await render(<TaskboardPanel threadRef={threadRef} />);
    const rowOf = (id: string) =>
      screen.container.querySelector<HTMLElement>(
        `[data-slot="anytask-row"][data-task-id="${id}"]`,
      );

    const overviewRowButton = screen.getByRole("button", { name: "Ship overview" });
    await overviewRowButton.click();
    await expect
      .element(screen.getByText("Adds a qualitative overview line for each task."))
      .toBeVisible();
    expect(rowOf("t-10")?.textContent).toContain("Testing");
    expect(screen.container.textContent).not.toContain("Agent log body");
    expect(mockState.detailQueryCalls).toBe(0);

    const detailsButton = screen.getByRole("button", { name: "Details" });
    expect(detailsButton.element().getAttribute("aria-expanded")).toBe("false");
    await detailsButton.click();
    await expect.element(screen.getByText("Agent log body")).toBeVisible();
    expect(detailsButton.element().getAttribute("aria-expanded")).toBe("true");
    expect(mockState.detailQueryCalls).toBeGreaterThan(0);

    // Moving a task to another open section keeps Details expanded.
    mockState.boardSnapshot = {
      ...mockState.boardSnapshot,
      tasks: mockState.boardSnapshot.tasks.map((task) =>
        task.id === "t-10" ? { ...task, state: "todo" as const } : task,
      ),
    };
    await screen.rerender(<TaskboardPanel threadRef={threadRef} />);
    await expect
      .element(screen.getByRole("button", { name: "Details" }))
      .toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("Agent log body")).toBeVisible();

    // Collapsing and re-expanding the row starts with Details collapsed again.
    await screen.getByRole("button", { name: "Ship overview" }).click();
    expect(screen.container.textContent).not.toContain("Adds a qualitative overview line");
    await screen.getByRole("button", { name: "Ship overview" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Details" }))
      .toHaveAttribute("aria-expanded", "false");
    expect(screen.container.textContent).not.toContain("Agent log body");
    await screen.getByRole("button", { name: "Ship overview" }).click();

    // An overview without body, status, or ask needs no fallback text.
    await screen.getByRole("button", { name: "Overview only" }).click();
    expect(rowOf("t-11")?.textContent).toContain("Just an overview.");
    expect(rowOf("t-11")?.textContent).not.toContain("No additional details.");
    await screen.getByRole("button", { name: "Overview only" }).click();

    // A legacy card without overview renders its body directly, with no Details toggle.
    await screen.getByRole("button", { name: "Legacy card" }).click();
    await expect.element(screen.getByText("Legacy card body")).toBeVisible();
    expect(
      Array.from(rowOf("t-12")?.querySelectorAll("button") ?? []).some(
        (button) => button.textContent === "Details",
      ),
    ).toBe(false);
  });

  it("shows the overview in the hover preview and supports citing overview text", async () => {
    resetMockState();
    const onCite = vi.fn(() => true);
    useTaskboardUiStore.setState({
      sectionOpenByEnv: { [threadRef.environmentId]: { in_progress: true } },
    });
    mockState.boardSnapshot = {
      status: "ready",
      tasks: [
        makeTask({
          id: "t-20",
          title: "Hover overview task",
          state: "in_progress",
          overview: "Overview shown on hover and when expanded.",
          status: "Working",
          hasBody: true,
        }),
      ],
      totalDoneCount: 0,
      message: null,
    };
    await using screen = await render(
      <div style={{ width: 360, height: 480 }}>
        <TaskboardPanel threadRef={threadRef} onCiteAssistantText={onCite} />
      </div>,
    );

    const rowButton = screen.getByRole("button", { name: "Hover overview task" });
    await userEvent.hover(rowButton);
    const hoverOverview = page.getByText("Overview shown on hover and when expanded.");
    await expect.element(hoverOverview).toBeVisible();
    expect(hoverOverview.element().classList.contains("line-clamp-3")).toBe(true);
    await userEvent.unhover(rowButton);

    await rowButton.click();
    const source = screen.container.querySelector<HTMLElement>(
      '[data-assistant-citation-source="taskboard-task-t-20"]',
    );
    expect(source?.textContent).toContain("Overview shown on hover and when expanded.");
    const overviewText = "Overview shown on hover and when expanded.";
    const range = resolveAssistantCitationRange(source!, {
      text: overviewText,
      start: 0,
      end: overviewText.length,
      prefix: "",
      suffix: "",
    });
    expect(range).not.toBeNull();

    await userEvent.tripleClick(screen.getByText(overviewText));
    await expect
      .element(page.getByRole("button", { name: "Cite selection in composer" }))
      .toBeVisible();
    window.getSelection()?.removeAllRanges();
  });
});
