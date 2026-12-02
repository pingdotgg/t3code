import "~/index.css";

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

import { act, render } from "../../../test/render";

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
    expandedTaskIdByEnv: {},
    detailsExpandedTaskIdsByEnv: {},
    sectionOpenByEnv: {},
  });
  window.localStorage.clear();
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

const pillOf = (id: string) =>
  document.querySelector<HTMLButtonElement>(`[data-slot="anytask-row"][data-task-id="${id}"]`);
const trayOf = (id: string) =>
  document.querySelector<HTMLElement>(`[data-slot="anytask-detail"][data-task-id="${id}"]`);
const allTrays = () => document.querySelectorAll<HTMLElement>('[data-slot="anytask-detail"]');
const sectionBodyOf = (label: string) =>
  document.querySelector<HTMLElement>(
    `section[aria-label="${label}"] [data-slot="anytask-section-body"]`,
  );
const projectChip = (name: string) =>
  page
    .getByRole("button", { name: new RegExp(`^${name}(?: \\d+)?$`) })
    .element() as HTMLButtonElement;
const dotStyleOf = (element: Element) =>
  element.querySelector('span[aria-hidden="true"]')?.getAttribute("style") ?? "";

async function openContextMenu(element: Element) {
  const rect = element.getBoundingClientRect();
  await act(() => {
    element.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: Math.round(rect.left + 4),
        clientY: Math.round(rect.top + 4),
      }),
    );
  });
}

function withTasks(tasks: ReadonlyArray<AnytaskSummary>, totalDoneCount = 0): AnytaskSnapshot {
  return { status: "ready", tasks: [...tasks], totalDoneCount, message: null };
}

describe("TaskboardPanel", () => {
  it("renders region cards of title pills, keeps Done collapsed at 10 items, and unwraps the selected pill in place", async () => {
    resetMockState();
    await using screen = await render(<TaskboardPanel threadRef={threadRef} />);

    await expect.element(screen.getByText("Approve rollout")).toBeVisible();
    await expect.element(screen.getByText("Run benchmarks")).toBeVisible();
    expect(screen.container.querySelectorAll("section")).toHaveLength(3);
    expect(allTrays()).toHaveLength(0);
    // The single toolbar has no summary text.
    expect(screen.container.textContent).not.toContain("anytask");
    expect(screen.container.textContent).not.toContain("active");

    // Done stays collapsed and inert until opened, then shows the newest 10 of 15.
    expect(sectionBodyOf("Done")?.dataset.state).toBe("closed");
    expect(sectionBodyOf("Done")?.inert).toBe(true);
    await expect.element(screen.getByText("Finished 12")).not.toBeVisible();
    await screen.getByRole("button", { name: /Done/ }).click();
    expect(sectionBodyOf("Done")?.dataset.state).toBe("open");
    await expect.element(screen.getByText("10 / 15")).toBeVisible();
    await expect.element(screen.getByText("Finished 12")).toBeVisible();
    const doneRowIds = Array.from(
      document.querySelectorAll<HTMLElement>(
        'section[aria-label="Done"] [data-slot="anytask-row"]',
      ),
    ).map((row) => row.dataset.taskId);
    expect(doneRowIds).toHaveLength(10);
    expect(doneRowIds[0]).toBe("t-done-12");
    expect(doneRowIds).not.toContain("t-done-2");

    // Opening the blocked pill unwraps its title, keeps focus on it, and opens a text-light tray.
    const pill = pillOf("t-1")!;
    const titleSpan = pill.querySelector("span")!;
    expect(titleSpan.classList.contains("truncate")).toBe(true);
    pill.focus();
    await screen.getByRole("button", { name: "Approve rollout" }).click();
    expect(document.activeElement).toBe(pill);
    expect(pill.getAttribute("aria-expanded")).toBe("true");
    expect(titleSpan.classList.contains("truncate")).toBe(false);
    expect(titleSpan.classList.contains("whitespace-normal")).toBe(true);
    const tray = trayOf("t-1")!;
    expect(tray.textContent).toContain("t-1");
    expect(tray.textContent).toContain("Deploy to prod now?");
    expect(tray.textContent).toContain("Waiting on confirmation");
    expect(tray.textContent).toContain("Review checklist:");
    expect(tray.textContent).not.toContain("Approve rollout");
    expect(tray.textContent).not.toMatch(/\bAsk\b|Status:/);
    expect(
      tray.querySelector('a.chat-markdown-file-link[href="/home/dev/notes.md"]'),
    ).not.toBeNull();
    expect(tray.querySelector('a[href="README.md"]')).toBeNull();
  });

  it("places the single tray right after the selected pill's wrapped row and keeps one task open", async () => {
    resetMockState();
    const titles = [
      "Alpha task",
      "Bravo longer task",
      "Charlie task",
      "Delta",
      "Echo task title",
      "Foxtrot",
      "Golf task here",
      "Hotel",
    ];
    mockState.boardSnapshot = withTasks(
      titles.map((title, index) =>
        makeTask({ id: `t-${index + 1}`, title, overview: `Overview of ${title}` }),
      ),
    );
    await using screen = await render(
      <div style={{ width: 300, height: 600 }}>
        <TaskboardPanel threadRef={threadRef} />
      </div>,
    );
    await expect.element(screen.getByText("Hotel")).toBeVisible();

    const pills = titles.map((_, index) => pillOf(`t-${index + 1}`)!);
    const rowTops = Array.from(new Set(pills.map((pill) => pill.getBoundingClientRect().top)));
    expect(rowTops.length).toBeGreaterThan(2);

    await screen.getByRole("button", { name: "Alpha task" }).click();
    const tray = trayOf("t-1")!;
    const trayRect = tray.getBoundingClientRect();
    const firstRowTop = pills[0]!.getBoundingClientRect().top;
    for (const pill of pills) {
      const rect = pill.getBoundingClientRect();
      if (rect.top === firstRowTop) {
        expect(rect.bottom).toBeLessThanOrEqual(trayRect.top + 1);
      } else {
        expect(rect.top).toBeGreaterThanOrEqual(trayRect.bottom - 1);
      }
    }
    const firstRowPills = pills.filter((pill) => pill.getBoundingClientRect().top === firstRowTop);
    const lastFirstRowPill = firstRowPills.at(-1)!;
    const firstSecondRowPill = pills[firstRowPills.length]!;
    // Tray sits directly between the first and second rows in DOM order so keyboard Tab order matches.
    expect(
      Boolean(lastFirstRowPill.compareDocumentPosition(tray) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(
      Boolean(tray.compareDocumentPosition(firstSecondRowPill) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // Opening a pill on a later row moves the one tray under that row.
    await screen.getByRole("button", { name: "Hotel" }).click();
    await vi.waitFor(() => expect(allTrays()).toHaveLength(1));
    const hotelTray = trayOf("t-8")!;
    expect(hotelTray.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      pillOf("t-8")!.getBoundingClientRect().bottom - 1,
    );
    expect(
      document.querySelectorAll('[data-slot="anytask-row"][aria-expanded="true"]'),
    ).toHaveLength(1);
    expect(useTaskboardUiStore.getState().expandedTaskIdByEnv[threadRef.environmentId]).toBe("t-8");
  });

  it("keeps the open tray mounted without replaying its animation across section toggles, color changes, resizes, and polls", async () => {
    resetMockState();
    mockState.boardSnapshot = withTasks([
      makeTask({
        id: "t-10",
        title: "Ship overview",
        state: "in_progress",
        overview: "Adds a qualitative overview line.",
        hasBody: true,
      }),
      makeTask({ id: "t-11", title: "Other project", state: "todo", projects: ["other"] }),
      makeTask({ id: "t-12", title: "Old work", state: "done" }),
    ]);
    mockState.taskReadResults = new Map([
      [
        "t-10",
        {
          status: "ok",
          detail: { id: "t-10", updatedAt: "2026-11-29T12:00:00.000000Z", body: "Agent log body" },
          message: null,
        },
      ],
    ]);
    await using screen = await render(
      <div style={{ width: 360, height: 600 }}>
        <TaskboardPanel threadRef={threadRef} />
      </div>,
    );

    await screen.getByRole("button", { name: "Ship overview" }).click();
    const tray = trayOf("t-10")!;
    expect(tray.className).toContain("starting:grid-rows-[0fr]");
    await screen.getByRole("button", { name: "Details" }).click();
    await expect.element(screen.getByText("Agent log body")).toBeVisible();
    const body = screen.getByText("Agent log body").element();
    // The one-shot open animation ends, so later remounts or restyles cannot replay it.
    await vi.waitFor(() => expect(tray.className).not.toContain("starting:"));

    await screen.getByRole("button", { name: /Done/ }).click();
    await screen.getByRole("button", { name: /Todo/ }).click();
    await screen.getByRole("button", { name: /Todo/ }).click();

    await openContextMenu(projectChip("other"));
    const swatch = page
      .getByRole("dialog", { name: "Color for other" })
      .getByRole("button", { name: "gray" });
    await swatch.click();

    (screen.container.firstElementChild as HTMLElement).style.width = "300px";
    mockState.boardSnapshot = withTasks(mockState.boardSnapshot.tasks.map((task) => ({ ...task })));
    await screen.rerender(
      <div style={{ width: 300, height: 600 }}>
        <TaskboardPanel threadRef={threadRef} />
      </div>,
    );

    expect(trayOf("t-10")).toBe(tray);
    expect(tray.isConnected).toBe(true);
    expect(tray.className).not.toContain("starting:");
    expect(screen.getByText("Agent log body").element()).toBe(body);
    expect(mockState.boardRefreshCalls).toBe(0);
  });

  it("colors busy projects on their own, keeps quiet projects gray until picked, and swaps hues so projects never share one", async () => {
    resetMockState();
    mockState.boardSnapshot = withTasks([
      makeTask({ id: "t-1", title: "Approve rollout", state: "blocked", projects: ["t3code"] }),
      makeTask({ id: "t-3", title: "Fix flaky test", state: "blocked", projects: ["t3code"] }),
      makeTask({ id: "t-2", title: "Run benchmarks", state: "in_progress", projects: ["other"] }),
      makeTask({ id: "t-4", title: "Profile startup", state: "in_progress", projects: ["other"] }),
      makeTask({ id: "t-5", title: "Draft notes", state: "todo", projects: ["quiet"] }),
      makeTask({ id: "t-6", title: "Lone task", state: "in_progress", projects: ["lone"] }),
    ]);
    await using screen = await render(
      <div style={{ width: 360, height: 600 }}>
        <TaskboardPanel threadRef={threadRef} />
      </div>,
    );
    await expect.element(screen.getByText("Run benchmarks")).toBeVisible();

    const otherBefore = dotStyleOf(projectChip("other"));
    const t3codeBefore = dotStyleOf(projectChip("t3code"));
    expect(otherBefore).not.toBe("");
    expect(otherBefore).not.toBe(t3codeBefore);
    // One Todo task or one active task is too little activity for an automatic hue.
    expect(dotStyleOf(projectChip("quiet"))).toBe("");
    expect(dotStyleOf(projectChip("lone"))).toBe("");
    expect(pillOf("t-5")!.getAttribute("style") ?? "").not.toContain("--tb-proj");
    await vi.waitFor(() =>
      expect(
        window.localStorage.getItem(
          `t3code:fork:taskboard:project-auto-colors:${threadRef.environmentId}`,
        ),
      ).not.toBeNull(),
    );

    // The All chip has no picker.
    await openContextMenu(projectChip("All"));
    expect(document.querySelector('[data-slot="taskboard-color-picker"]')).toBeNull();

    await openContextMenu(projectChip("other"));
    const dialog = page.getByRole("dialog", { name: "Color for other" });
    await expect.element(dialog).toBeVisible();
    const picker = dialog.element() as HTMLElement;
    expect(picker.textContent).toBe("");
    const swatches = Array.from(picker.querySelectorAll("button"));
    expect(swatches).toHaveLength(9);
    expect(swatches[0]!.getAttribute("aria-label")).toBe("gray");
    expect(
      swatches.filter((button) => button.getAttribute("aria-pressed") === "true"),
    ).toHaveLength(1);
    const rect = picker.getBoundingClientRect();
    expect(rect.right).toBeLessThanOrEqual(window.innerWidth);
    expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight);

    // Picking the hue t3code shows swaps the two projects' hues.
    const t3codeSwatch = swatches.find((button) => button.getAttribute("style") === t3codeBefore)!;
    await userEvent.click(t3codeSwatch);
    expect(document.querySelector('[data-slot="taskboard-color-picker"]')).toBeNull();
    expect(dotStyleOf(projectChip("other"))).toBe(t3codeBefore);
    expect(dotStyleOf(projectChip("t3code"))).toBe(otherBefore);
    expect(dotStyleOf(projectChip("t3code"))).not.toBe(dotStyleOf(projectChip("other")));
    expect(pillOf("t-2")!.getAttribute("style")).toContain(
      t3codeBefore.replace(/;$/, "").split(";")[0]!.trim(),
    );
    expect(
      window.localStorage.getItem(
        `t3code:fork:taskboard:project-colors:${threadRef.environmentId}`,
      ),
    ).not.toBeNull();

    // A right-click pick colors a quiet project with a hue nobody shows.
    await openContextMenu(projectChip("quiet"));
    const quietPicker = page.getByRole("dialog", { name: "Color for quiet" }).element();
    const shownStyles = new Set([
      dotStyleOf(projectChip("other")),
      dotStyleOf(projectChip("t3code")),
    ]);
    const freeSwatch = Array.from(quietPicker.querySelectorAll("button")).find((button) => {
      const style = button.getAttribute("style");
      return style !== null && !shownStyles.has(style);
    })!;
    await userEvent.click(freeSwatch);
    expect(dotStyleOf(projectChip("quiet"))).toBe(freeSwatch.getAttribute("style"));
    expect(dotStyleOf(projectChip("lone"))).toBe("");

    // An outside press dismisses the picker and leaves focus where the press put it.
    await openContextMenu(projectChip("t3code"));
    await expect.element(page.getByRole("dialog", { name: "Color for t3code" })).toBeVisible();
    await act(() => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(document.querySelector('[data-slot="taskboard-color-picker"]')).toBeNull();
    expect(document.activeElement).not.toBe(projectChip("t3code"));

    // Escape closes the picker first, then the open tray.
    await screen.getByRole("button", { name: "Run benchmarks" }).click();
    await openContextMenu(projectChip("t3code"));
    await expect.element(page.getByRole("dialog", { name: "Color for t3code" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    expect(document.querySelector('[data-slot="taskboard-color-picker"]')).toBeNull();
    expect(useTaskboardUiStore.getState().expandedTaskIdByEnv[threadRef.environmentId]).toBe("t-2");
    expect(trayOf("t-2")?.dataset.state).toBe("open");
    expect(document.activeElement).toBe(projectChip("t3code"));
    // Escape reaches only the picker even when focus sits on a pill in the panel.
    await openContextMenu(projectChip("t3code"));
    await expect.element(page.getByRole("dialog", { name: "Color for t3code" })).toBeVisible();
    pillOf("t-2")!.focus();
    await userEvent.keyboard("{Escape}");
    expect(document.querySelector('[data-slot="taskboard-color-picker"]')).toBeNull();
    expect(useTaskboardUiStore.getState().expandedTaskIdByEnv[threadRef.environmentId]).toBe("t-2");
    expect(document.activeElement).toBe(projectChip("t3code"));
    await userEvent.keyboard("{Escape}");
    expect(useTaskboardUiStore.getState().expandedTaskIdByEnv[threadRef.environmentId]).toBeNull();
    await vi.waitFor(() => expect(trayOf("t-2")).toBeNull());
  });

  it("shows unread pips for changed active tasks only, and clears them on open or Mark all read", async () => {
    resetMockState();
    await using screen = await render(
      <div style={{ width: 360, height: 600 }}>
        <TaskboardPanel threadRef={threadRef} />
      </div>,
    );
    await expect.element(screen.getByText("Run benchmarks")).toBeVisible();
    // The first snapshot is the baseline: nothing starts unread.
    expect(document.querySelectorAll("[data-unread]")).toHaveLength(0);
    const markAllRead = screen.getByRole("button", { name: "Mark all read" });
    expect((markAllRead.element() as HTMLButtonElement).disabled).toBe(true);

    const baseline = mockState.boardSnapshot!;
    const withUpdates = withTasks(
      [
        ...baseline.tasks.map((task) =>
          task.id === "t-2" || task.id === "t-done-12"
            ? { ...task, updatedAt: "2026-11-30T09:00:00.000000Z" }
            : task,
        ),
        makeTask({ id: "t-3", title: "Fresh task", updatedAt: "2026-11-30T10:00:00.000000Z" }),
      ],
      15,
    );
    const pillWidthBefore = pillOf("t-2")!.getBoundingClientRect().width;
    mockState.boardSnapshot = withUpdates;
    await screen.rerender(
      <div style={{ width: 360, height: 600 }}>
        <TaskboardPanel threadRef={threadRef} />
      </div>,
    );
    await vi.waitFor(() => expect(pillOf("t-2")!.dataset.unread).toBe("true"));
    expect(pillOf("t-3")!.dataset.unread).toBe("true");
    expect(pillOf("t-1")!.dataset.unread).toBeUndefined();
    expect(pillOf("t-done-12")!.dataset.unread).toBeUndefined();
    const pip = pillOf("t-2")!.querySelector<HTMLElement>('[data-slot="anytask-unread"]')!;
    expect(getComputedStyle(pip).position).toBe("absolute");
    expect(pillOf("t-2")!.getBoundingClientRect().width).toBe(pillWidthBefore);
    expect((markAllRead.element() as HTMLButtonElement).disabled).toBe(false);

    // A collapsed section with unread tasks shows a pip in its header.
    const todoHeader = screen.getByRole("button", { name: /Todo/ });
    expect(todoHeader.element().querySelector('[data-slot="anytask-section-unread"]')).toBeNull();
    await todoHeader.click();
    expect(
      todoHeader.element().querySelector('[data-slot="anytask-section-unread"]'),
    ).not.toBeNull();
    await todoHeader.click();

    // A transient error snapshot does not reset what was seen.
    mockState.boardSnapshot = { status: "error", tasks: [], totalDoneCount: null, message: "boom" };
    await screen.rerender(
      <div style={{ width: 360, height: 600 }}>
        <TaskboardPanel threadRef={threadRef} />
      </div>,
    );
    mockState.boardSnapshot = withUpdates;
    await screen.rerender(
      <div style={{ width: 360, height: 600 }}>
        <TaskboardPanel threadRef={threadRef} />
      </div>,
    );
    await vi.waitFor(() => expect(pillOf("t-2")!.dataset.unread).toBe("true"));

    // Opening a task marks it seen; the pip leaves without moving the pill.
    await screen.getByRole("button", { name: "Run benchmarks" }).click();
    await vi.waitFor(() => expect(pillOf("t-2")!.dataset.unread).toBeUndefined());
    await screen.getByRole("button", { name: "Run benchmarks" }).click();

    await markAllRead.click();
    await vi.waitFor(() => expect(document.querySelectorAll("[data-unread]")).toHaveLength(0));
    expect((markAllRead.element() as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps an open task seen while it updates", async () => {
    resetMockState();
    await using screen = await render(<TaskboardPanel threadRef={threadRef} />);
    await screen.getByRole("button", { name: "Run benchmarks" }).click();
    mockState.boardSnapshot = withTasks(
      mockState.boardSnapshot!.tasks.map((task) =>
        task.id === "t-2" ? { ...task, updatedAt: "2026-11-30T09:00:00.000000Z" } : task,
      ),
      15,
    );
    await screen.rerender(<TaskboardPanel threadRef={threadRef} />);
    await screen.getByRole("button", { name: "Run benchmarks" }).click();
    await vi.waitFor(() => expect(trayOf("t-2")).toBeNull());
    expect(pillOf("t-2")!.dataset.unread).toBeUndefined();
  });

  it("shows each project's active task count and orders chips by that count", async () => {
    resetMockState();
    mockState.boardSnapshot = withTasks(
      [
        makeTask({ id: "t-1", state: "todo", projects: ["beta"] }),
        makeTask({ id: "t-2", state: "blocked", projects: ["alpha", "alpha"] }),
        makeTask({ id: "t-3", state: "in_progress", projects: ["alpha", "zeta"] }),
        makeTask({ id: "t-4", state: "todo", projects: ["alpha"] }),
        makeTask({ id: "t-5", state: "done", projects: ["archive", "beta"] }),
      ],
      1,
    );
    useTaskboardUiStore.getState().setSelectedProject(threadRef.environmentId, "ghost");
    await using screen = await render(<TaskboardPanel threadRef={threadRef} />);

    const filterBar = screen.getByLabelText("Filter by project");
    const chipNames = ["All", "alpha 3", "beta 1", "zeta 1", "archive 0", "ghost 0"];
    const chips = chipNames.map((name) =>
      filterBar.getByRole("button", { name, exact: true }).element(),
    );
    expect(Array.from(filterBar.element().querySelectorAll("button"))).toEqual(chips);
    expect(chips[0]!.textContent).toBe("All");
    expect(projectChip("ghost").getAttribute("aria-pressed")).toBe("true");
  });

  it("persists the project filter and open task across remounts while isolating environments", async () => {
    resetMockState();
    {
      await using first = await render(<TaskboardPanel threadRef={threadRef} />);
      await first.getByRole("button", { name: "other 1", exact: true }).click();
      expect(first.container.textContent).toContain("Run benchmarks");
      expect(pillOf("t-1")).toBeNull();
      await first.getByRole("button", { name: "Run benchmarks" }).click();
      expect(trayOf("t-2")?.textContent).toContain("50% complete");
    }

    await using remounted = await render(<TaskboardPanel threadRef={threadRef} />);
    expect(trayOf("t-2")?.textContent).toContain("50% complete");
    // A remount restores the tray without replaying its open animation.
    expect(trayOf("t-2")?.className).not.toContain("starting:");
    expect(pillOf("t-1")).toBeNull();

    const otherEnvRef = {
      environmentId: EnvironmentId.make("env-taskboard-2"),
      threadId: ThreadId.make("thread-2"),
    };
    await remounted.rerender(<TaskboardPanel threadRef={otherEnvRef} />);
    expect(remounted.container.textContent).toContain("Approve rollout");
    expect(allTrays()).toHaveLength(0);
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
        expect(trayOf("t-1")?.contains(source)).toBe(true);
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
    mockState.boardSnapshot = withTasks([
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
    ]);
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

    await screen.getByRole("button", { name: "Ship overview" }).click();
    await expect
      .element(screen.getByText("Adds a qualitative overview line for each task."))
      .toBeVisible();
    expect(trayOf("t-10")?.textContent).toContain("Testing");
    expect(screen.container.textContent).not.toContain("Agent log body");
    expect(mockState.detailQueryCalls).toBe(0);

    const detailsButton = screen.getByRole("button", { name: "Details" });
    expect(detailsButton.element().getAttribute("aria-expanded")).toBe("false");
    await detailsButton.click();
    await expect.element(screen.getByText("Agent log body")).toBeVisible();
    expect(detailsButton.element().getAttribute("aria-expanded")).toBe("true");
    expect(mockState.detailQueryCalls).toBeGreaterThan(0);

    // Moving the open task to another section keeps Details expanded.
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

    // Closing and reopening the task starts with Details collapsed again.
    await screen.getByRole("button", { name: "Close task details" }).click();
    expect(document.activeElement).toBe(pillOf("t-10"));
    await vi.waitFor(() => expect(trayOf("t-10")).toBeNull());
    await screen.getByRole("button", { name: "Ship overview" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Details" }))
      .toHaveAttribute("aria-expanded", "false");
    expect(screen.container.textContent).not.toContain("Agent log body");

    // Opening another task replaces the tray; an overview alone needs no fallback text.
    await screen.getByRole("button", { name: "Overview only" }).click();
    await vi.waitFor(() => expect(allTrays()).toHaveLength(1));
    expect(trayOf("t-11")?.textContent).toContain("Just an overview.");
    expect(trayOf("t-11")?.textContent).not.toContain("No additional details.");

    // A legacy card without overview renders its body directly, with no Details toggle.
    await screen.getByRole("button", { name: "Legacy card" }).click();
    await expect.element(screen.getByText("Legacy card body")).toBeVisible();
    expect(
      Array.from(trayOf("t-12")?.querySelectorAll("button") ?? []).some(
        (button) => button.textContent === "Details",
      ),
    ).toBe(false);
  });

  it("shows a hover preview for unselected pills only and supports citing overview text", async () => {
    resetMockState();
    const onCite = vi.fn(() => true);
    mockState.boardSnapshot = withTasks([
      makeTask({
        id: "t-20",
        title: "Hover overview task",
        state: "blocked",
        overview: "Overview shown on hover and when expanded.",
        ask: "Pick a rollout window",
        status: "Working",
        hasBody: true,
      }),
      makeTask({ id: "t-21", title: "Neighbor task", state: "blocked", status: "Queued" }),
    ]);
    await using screen = await render(
      <div style={{ width: 360, height: 480 }}>
        <TaskboardPanel threadRef={threadRef} onCiteAssistantText={onCite} />
      </div>,
    );

    const pill = screen.getByRole("button", { name: "Hover overview task" });
    await userEvent.hover(pill);
    const hoverOverview = page.getByText("Overview shown on hover and when expanded.");
    await expect.element(hoverOverview).toBeVisible();
    expect(hoverOverview.element().classList.contains("line-clamp-3")).toBe(true);
    const popup = document.querySelector<HTMLElement>('[data-slot="tooltip-popup"]')!;
    expect(popup.textContent).toContain("Pick a rollout window");
    expect(popup.textContent).not.toContain("Ask");
    expect(popup.textContent).toContain("Working");
    expect(popup.textContent).toContain("t-20");
    await userEvent.unhover(pill);
    await vi.waitFor(() =>
      expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull(),
    );

    // The selected pill shows no tooltip; its tray holds the details. Hovering it and then a
    // neighbor shows only the neighbor's preview.
    await pill.click();
    await userEvent.hover(pill);
    await userEvent.hover(screen.getByRole("button", { name: "Neighbor task" }));
    await expect.element(page.getByText("Queued")).toBeVisible();
    const popups = document.querySelectorAll('[data-slot="tooltip-popup"]');
    expect(popups).toHaveLength(1);
    expect(popups[0]!.textContent).not.toContain("Overview shown on hover");
    await userEvent.unhover(screen.getByRole("button", { name: "Neighbor task" }));

    const source = screen.container.querySelector<HTMLElement>(
      '[data-assistant-citation-source="taskboard-task-t-20"]',
    );
    const overviewText = "Overview shown on hover and when expanded.";
    expect(source?.textContent).toContain(overviewText);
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

  it("animates sections and the tray with short transitions that respect reduced motion", async () => {
    resetMockState();
    await using screen = await render(<TaskboardPanel threadRef={threadRef} />);
    const body = sectionBodyOf("In progress")!;
    expect(body.className).toContain("transition-[grid-template-rows,opacity,visibility]");
    expect(body.className).toContain("motion-reduce:transition-none");
    expect(getComputedStyle(body).transitionDuration).toBe("0.15s");
    expect(getComputedStyle(body).gridTemplateRows).not.toBe("0px");

    await screen.getByRole("button", { name: /In progress/ }).click();
    expect(body.dataset.state).toBe("closed");
    await vi.waitFor(() => expect(body.getBoundingClientRect().height).toBe(0));
    await screen.getByRole("button", { name: /In progress/ }).click();
    await vi.waitFor(() => expect(body.getBoundingClientRect().height).toBeGreaterThan(0));

    await screen.getByRole("button", { name: "Run benchmarks" }).click();
    const tray = trayOf("t-2")!;
    expect(getComputedStyle(tray).transitionDuration).toBe("0.14s");
    // Closing keeps the tray mounted while it collapses, then removes it.
    await screen.getByRole("button", { name: "Run benchmarks" }).click();
    expect(tray.dataset.state).toBe("closed");
    expect(tray.isConnected).toBe(true);
    await vi.waitFor(() => expect(tray.isConnected).toBe(false));
  });

  it("lets Escape bubble when the expanded task is hidden and closes the color picker on hide, env switch, or off-board chip", async () => {
    resetMockState();
    const outerKeyDown = vi.fn();
    await using screen = await render(
      <div onKeyDown={outerKeyDown} data-base-ui-portal="">
        <TaskboardPanel threadRef={threadRef} visible />
      </div>,
    );

    // Expand t-1, then collapse Blocked so no tray is visible; Escape must bubble out untouched.
    await screen.getByRole("button", { name: "Approve rollout" }).click();
    await screen.getByRole("button", { name: /Blocked/ }).click();
    const inProgressPill = pillOf("t-2")!;
    inProgressPill.focus();
    await userEvent.keyboard("{Escape}");
    expect(outerKeyDown).toHaveBeenCalledTimes(1);
    expect(useTaskboardUiStore.getState().expandedTaskIdByEnv[threadRef.environmentId]).toBe("t-1");

    // Inside a Base UI portal, the color picker mounts inside that portal with data-base-ui-portal.
    const filterBar = screen.getByLabelText("Filter by project");
    const t3Chip = filterBar.getByRole("button", { name: /^t3code \d+$/ }).element();
    t3Chip.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 30 }),
    );
    const picker = await vi.waitFor(() => {
      const node = document.querySelector<HTMLElement>('[data-slot="taskboard-color-picker"]');
      expect(node).not.toBeNull();
      return node!;
    });
    expect(picker.hasAttribute("data-base-ui-portal")).toBe(true);
    expect(screen.container.contains(picker)).toBe(true);

    // Hiding the panel closes the portaled color picker.
    await screen.rerender(
      <div onKeyDown={outerKeyDown} data-base-ui-portal="">
        <TaskboardPanel threadRef={threadRef} visible={false} />
      </div>,
    );
    expect(document.querySelector('[data-slot="taskboard-color-picker"]')).toBeNull();

    // Switching environments closes any open picker instead of leaking across hosts.
    await screen.rerender(
      <div onKeyDown={outerKeyDown} data-base-ui-portal="">
        <TaskboardPanel threadRef={threadRef} visible />
      </div>,
    );
    filterBar
      .getByRole("button", { name: /^t3code \d+$/ })
      .element()
      .dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 60,
          clientY: 30,
        }),
      );
    await vi.waitFor(() =>
      expect(document.querySelector('[data-slot="taskboard-color-picker"]')).not.toBeNull(),
    );
    const otherEnvRef = {
      environmentId: EnvironmentId.make("env-taskboard-other"),
      threadId: ThreadId.make("thread-other"),
    };
    await screen.rerender(
      <div onKeyDown={outerKeyDown} data-base-ui-portal="">
        <TaskboardPanel threadRef={otherEnvRef} visible />
      </div>,
    );
    expect(document.querySelector('[data-slot="taskboard-color-picker"]')).toBeNull();

    // An off-board selected project filter chip does not open the color picker.
    useTaskboardUiStore.getState().setSelectedProject(otherEnvRef.environmentId, "empty-proj");
    await screen.rerender(
      <div onKeyDown={outerKeyDown} data-base-ui-portal="">
        <TaskboardPanel threadRef={otherEnvRef} visible />
      </div>,
    );
    filterBar
      .getByRole("button", { name: "empty-proj 0", exact: true })
      .element()
      .dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 60,
          clientY: 30,
        }),
      );
    expect(document.querySelector('[data-slot="taskboard-color-picker"]')).toBeNull();

    // If a poll removes the picker's project while open, the picker closes immediately.
    useTaskboardUiStore.getState().setSelectedProject(otherEnvRef.environmentId, null);
    await screen.rerender(
      <div onKeyDown={outerKeyDown} data-base-ui-portal="">
        <TaskboardPanel threadRef={otherEnvRef} visible />
      </div>,
    );
    filterBar
      .getByRole("button", { name: /^other \d+$/ })
      .element()
      .dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 60,
          clientY: 30,
        }),
      );
    await vi.waitFor(() =>
      expect(document.querySelector('[data-slot="taskboard-color-picker"]')).not.toBeNull(),
    );
    mockState.boardSnapshot = withTasks([
      makeTask({ id: "t-1", title: "Approve rollout", state: "blocked", projects: ["t3code"] }),
    ]);
    await screen.rerender(
      <div onKeyDown={outerKeyDown} data-base-ui-portal="">
        <TaskboardPanel threadRef={otherEnvRef} visible />
      </div>,
    );
    expect(document.querySelector('[data-slot="taskboard-color-picker"]')).toBeNull();
  });

  it("does not write back auto colors or seen state when another tab updates localStorage, and pauses body queries when a section collapses", async () => {
    resetMockState();
    mockState.boardSnapshot = withTasks([
      makeTask({
        id: "t-1",
        title: "Busy one",
        state: "blocked",
        projects: ["busy"],
        hasBody: true,
      }),
      makeTask({ id: "t-2", title: "Busy two", state: "in_progress", projects: ["busy"] }),
    ]);
    mockState.taskReadResults.set("t-1", {
      status: "ok",
      detail: { id: "t-1", updatedAt: "2026-11-29T12:00:00.000000Z", body: "Detailed body" },
      message: null,
    });
    await using screen = await render(<TaskboardPanel threadRef={threadRef} visible />);

    const autoKey = `t3code:fork:taskboard:project-auto-colors:${threadRef.environmentId}`;
    const seenKey = `t3code:fork:taskboard:seen:${threadRef.environmentId}`;
    await vi.waitFor(() => expect(window.localStorage.getItem(autoKey)).not.toBeNull());
    await vi.waitFor(() => expect(window.localStorage.getItem(seenKey)).not.toBeNull());

    // Simulate another tab releasing `busy`'s auto color and marking a newer task `t-99` seen.
    window.localStorage.setItem(autoKey, "{}");
    window.dispatchEvent(new StorageEvent("storage", { key: autoKey, newValue: "{}" }));
    const newerSeen = JSON.stringify({
      initialized: true,
      seenUpdatedAt: {
        "t-1": "2026-11-29T12:00:00.000000Z",
        "t-99": "2026-11-29T13:00:00.000000Z",
      },
    });
    window.localStorage.setItem(seenKey, newerSeen);
    window.dispatchEvent(new StorageEvent("storage", { key: seenKey, newValue: newerSeen }));

    await screen.rerender(<TaskboardPanel threadRef={threadRef} visible />);
    expect(window.localStorage.getItem(autoKey)).toBe("{}");
    expect(window.localStorage.getItem(seenKey)).toBe(newerSeen);

    // Collapsing Blocked pauses detail queries for the expanded task inside it.
    await screen.getByRole("button", { name: "Busy one" }).click();
    await expect.element(screen.getByText("Detailed body")).toBeVisible();
    await screen.getByRole("button", { name: /Blocked/ }).click();
    const callsAfterCollapse = mockState.detailQueryCalls;
    await screen.rerender(<TaskboardPanel threadRef={threadRef} visible />);
    expect(mockState.detailQueryCalls).toBe(callsAfterCollapse);
  });
});
