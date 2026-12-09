import appCss from "../../index.css?inline";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { openCommandPalette } from "../../commandPaletteBus";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { useQuietThreadShells } from "../../state/entities";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { makeThreadFixture } from "../../test-fixtures";
import type { SidebarThreadSummary } from "../../types";
import { AppSidebarLayout } from "../AppSidebarLayout";
import { ISSUE_SAVED_VIEWS } from "../issue/issueSavedViews";
import { SidebarProvider, useSidebar } from "../ui/sidebar";
import { applyListLens, clearNeedsYouFilter, useNeedsYouFilterStore } from "./needsYouFilterStore";
import { AppPersistentRail } from "./PersistentRail";
import { useSprintProjectStore } from "./sprintProjectStore";

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+b", command: "sidebar.toggle" },
    { key: "mod+k", command: "commandPalette.toggle" },
    { key: "mod+alt+v", command: "sidebar.nextView" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
// The thread list needs live environments; the rail lives in the shell around it.
vi.mock(import("../Sidebar"), () => ({ default: (() => null) as never }));
vi.mock("../../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("../../state/entities", { spy: true });
vi.mock("../../state/environments", { spy: true });
vi.mock("../../hooks/useHandleNewThread", { spy: true });
// The work-tracking icons' data: four sprint items, one idle; one blocker in the daily update.
vi.mock(import("./useMySprint"), () => {
  const placed = (key: string, updatedAt: string) => ({
    item: { key, updatedAt, state: { name: "Active", category: "open" } },
    byState: false,
  });
  return {
    useMySprint: (() => ({
      lanes: [
        {
          column: { key: "doing", name: "Doing", kind: "in-progress" },
          tone: "neutral",
          items: [placed("1", "2020-01-01T00:00:00Z"), placed("2", "2999-01-01T00:00:00Z")],
        },
        {
          column: { key: "todo", name: "To Do", kind: "incoming" },
          tone: "neutral",
          items: [placed("3", "2020-01-01T00:00:00Z"), placed("4", "2020-01-01T00:00:00Z")],
        },
      ],
    })) as never,
  };
});
vi.mock(import("../daily/useDailySummary"), () => ({
  useDailySummary: (() => ({
    summary: {
      title: null,
      lines: [],
      groups: { done: [], inProgress: [], new: [], blocked: ["Waiting on API"] },
      generatedAt: null,
      date: "2026-12-03",
    },
  })) as never,
}));

const SPRINT_PROJECT = {
  environmentId: EnvironmentId.make("env-1"),
  projectId: ProjectId.make("web"),
  title: "Vantage web",
  scope: {
    projectId: ProjectId.make("web"),
    tracker: IssueTrackerKind.make("azure-devops"),
    host: "dev.azure.com",
    scope: "acme/Vantage",
  },
};

function thread(id: string, overrides: Parameters<typeof makeThreadFixture>[0] = {}) {
  return makeThreadFixture({
    id: ThreadId.make(id),
    projectId: ProjectId.make("project-1"),
    ...overrides,
  }) as SidebarThreadSummary;
}

const failedRuntime = {
  status: "failed",
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: "Codex",
  lastError: "Provider turn failed.",
  updatedAt: "2026-03-09T10:05:00.000Z",
} as NonNullable<SidebarThreadSummary["runtime"]>;

const THREADS = [
  thread("waiting-1", { hasPendingApprovals: true }),
  thread("waiting-2", { hasPendingApprovals: true }),
  thread("blocked-1", { runtime: failedRuntime }),
  thread("idle"),
];

/** Shows the provider's list state, which the rail opens before it filters. */
function SidebarStateProbe() {
  const { open } = useSidebar();
  return <output aria-label="Thread list">{open ? "shown" : "hidden"}</output>;
}

function renderRail(path = "/") {
  return render(
    <SidebarProvider defaultOpen={false}>
      <AppPersistentRail />
      <SidebarStateProbe />
    </SidebarProvider>,
    { router: path },
  );
}

/**
 * A wide window with the app's styles (the rail shows from the md breakpoint), three threads
 * that need the user, and both trackers supported. Disposing it undoes what the test changed.
 */
async function railScene(): Promise<Disposable> {
  await page.viewport(1280, 800);
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  const previousSettings = getClientSettings();
  vi.mocked(useQuietThreadShells).mockReturnValue(THREADS);
  vi.mocked(useIssuesSupported).mockReturnValue(true);
  vi.mocked(usePullRequestsSupported).mockReturnValue(true);
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn(),
    routeDraftId: null,
    routeThreadRef: null,
  } as never);
  return {
    [Symbol.dispose]: () => {
      style.remove();
      clearNeedsYouFilter();
      __setClientSettingsForTests(previousSettings);
      vi.mocked(openCommandPalette).mockClear();
      window.localStorage.removeItem("chat_thread_sidebar_open");
      window.localStorage.removeItem(ISSUE_SAVED_VIEWS.storageKey);
      window.localStorage.removeItem("t3code.hiddenNavigationEntries");
      useSprintProjectStore.setState({ project: null });
    },
  };
}

describe("persistent rail", () => {
  it("rail visible when thread list is hidden", async () => {
    using _scene = await railScene();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(
      <AppSidebarLayout>
        <main>Content</main>
      </AppSidebarLayout>,
    );
    const wrapper = screen.container.querySelector('[data-slot="sidebar-wrapper"]')!;
    await userEvent.click(screen.getByRole("button", { name: "Toggle main sidebar" }));
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed"));

    await expect.element(screen.getByRole("navigation", { name: "App" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Settings" })).toBeVisible();
  });

  it.each(["/issues", "/pull-requests", "/usage", "/settings"])(
    "rail visible on %s with the thread list hidden",
    async (path) => {
      using _scene = await railScene();
      // Settings and Usage open as modals that make the shell inert, so the list starts hidden
      // from the persisted state (JSON, read when the provider mounts) instead of a toggle click,
      // and the rail is found by its attribute rather than by role.
      window.localStorage.setItem("chat_thread_sidebar_open", "false");
      await using screen = await render(
        <AppSidebarLayout>
          <main>Content</main>
        </AppSidebarLayout>,
        { router: path },
      );
      const wrapper = screen.container.querySelector('[data-slot="sidebar-wrapper"]')!;
      expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed");
      const rail = screen.container.querySelector("[data-persistent-rail]");
      expect(rail).not.toBeNull();
      await expect.element(page.elementLocator(rail!)).toBeVisible();
      const labels = [...rail!.querySelectorAll("button")].map((button) =>
        button.getAttribute("aria-label"),
      );
      expect(labels).toEqual(
        expect.arrayContaining(["Search", "New chat", "Board", "PRs", "Usage", "Settings"]),
      );
    },
  );

  it("needs-you click opens the list when hidden and applies the filter", async () => {
    using _scene = await railScene();
    await using screen = await renderRail();
    await expect
      .element(screen.getByRole("status", { name: "Thread list" }))
      .toHaveTextContent("hidden");

    await userEvent.click(screen.getByRole("button", { name: "2 threads waiting on you" }));

    await expect
      .element(screen.getByRole("status", { name: "Thread list" }))
      .toHaveTextContent("shown");
    expect(useNeedsYouFilterStore.getState()).toMatchObject({
      statuses: ["needs-input"],
      projectIds: [],
      viewId: null,
    });
  });

  it("filter buttons expose aria-pressed and a clear chip", async () => {
    using _scene = await railScene();
    await using screen = await renderRail();
    const needsYou = screen.getByRole("group", { name: "Inbox" });
    const blocked = needsYou.getByRole("button", { name: "1 blocked thread" });
    const waiting = needsYou.getByRole("button", { name: "2 threads waiting on you" });

    await expect
      .element(needsYou.getByRole("button", { name: "3 threads need you" }))
      .toBeVisible();
    await expect.element(blocked).toHaveAttribute("aria-pressed", "false");
    await expect
      .element(needsYou.getByRole("button", { name: "Clear filter" }))
      .not.toBeInTheDocument();

    await userEvent.click(blocked);
    await expect.element(blocked).toHaveAttribute("aria-pressed", "true");
    await expect.element(waiting).toHaveAttribute("aria-pressed", "false");

    await userEvent.click(needsYou.getByRole("button", { name: "Clear filter" }));
    await expect.element(blocked).toHaveAttribute("aria-pressed", "false");
    expect(useNeedsYouFilterStore.getState().statuses).toEqual([]);
    // The chip unmounts with the filter, so focus moves to the Needs-you button, not the page.
    await expect
      .element(needsYou.getByRole("button", { name: "3 threads need you" }))
      .toHaveFocus();
  });

  it("a filter button reads pressed only while the list shows exactly its filter", async () => {
    using _scene = await railScene();
    await using screen = await renderRail();
    const needsYou = screen.getByRole("group", { name: "Inbox" });
    const blocked = needsYou.getByRole("button", { name: "1 blocked thread" });

    // Blocked narrowed to a project, or widened with another status, is not the rail's Blocked.
    await act(() =>
      applyListLens({ statuses: ["blocked"], projectIds: ["project-1"], order: "manual" }),
    );
    await expect.element(blocked).toHaveAttribute("aria-pressed", "false");
    await expect.element(needsYou.getByRole("button", { name: "Clear filter" })).toBeVisible();
    await act(() =>
      applyListLens({ statuses: ["blocked", "working"], projectIds: [], order: "manual" }),
    );
    await expect.element(blocked).toHaveAttribute("aria-pressed", "false");

    // Pressing it applies exactly Blocked, keeping the list's order.
    await act(() => applyListLens({ statuses: [], projectIds: [], order: "created" }));
    await userEvent.click(blocked);
    expect(useNeedsYouFilterStore.getState()).toEqual({
      statuses: ["blocked"],
      projectIds: [],
      order: "created",
      viewId: null,
    });
    await expect.element(blocked).toHaveAttribute("aria-pressed", "true");

    // Leaving a view for a bare filter leaves the view's order behind too.
    await act(() =>
      applyListLens({ statuses: ["done"], projectIds: [], order: "activity" }, "view-x"),
    );
    await userEvent.click(blocked);
    expect(useNeedsYouFilterStore.getState()).toEqual({
      statuses: ["blocked"],
      projectIds: [],
      order: "manual",
      viewId: null,
    });
  });

  it("search button opens the command palette", async () => {
    using _scene = await railScene();
    await using screen = await renderRail();
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(openCommandPalette).toHaveBeenCalledWith();
  });

  it("Work items button hidden when issues unsupported", async () => {
    using _scene = await railScene();
    vi.mocked(useIssuesSupported).mockReturnValue(false);
    await using screen = await renderRail();
    await expect.element(screen.getByRole("button", { name: "PRs" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Board" })).not.toBeInTheDocument();
  });

  it("opens Azure DevOps work items and pull requests inside T3", async () => {
    using _scene = await railScene();
    await using screen = await renderRail();
    using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    await userEvent.click(screen.getByRole("button", { name: "Board" }));
    expect(navigate).toHaveBeenCalledWith({
      to: "/issues",
      search: expect.objectContaining({ host: "dev.azure.com" }),
    });
    await userEvent.click(screen.getByRole("button", { name: "PRs" }));
    expect(navigate).toHaveBeenLastCalledWith({
      to: "/pull-requests",
      search: expect.objectContaining({ involvement: "all", state: "open" }),
    });
  });

  it("a pinned view gets a quick icon on the rail that applies it", async () => {
    using _scene = await railScene();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarSavedViews: [
        { id: "view-1", name: "Blocked in Vantage", kind: "threads", filter: "blocked" },
        { id: "view-2", name: "Unpinned", kind: "threads", filter: "done" },
      ],
      sidebarPinnedViewIds: ["view-1"],
    });
    await using screen = await renderRail();
    const pinned = screen.getByRole("group", { name: "Pinned views" });
    await expect.element(pinned.getByRole("button", { name: "Unpinned" })).not.toBeInTheDocument();

    const view = pinned.getByRole("button", { name: "Blocked in Vantage" });
    // Initials, not a truncated name: the tooltip names the view in full.
    expect(view.element().textContent).toBe("BI");
    await userEvent.click(view);

    await expect.element(view).toHaveAttribute("aria-pressed", "true");
    await expect
      .element(screen.getByRole("status", { name: "Thread list" }))
      .toHaveTextContent("shown");
    expect(useNeedsYouFilterStore.getState()).toMatchObject({
      statuses: ["blocked"],
      viewId: "view-1",
    });
  });

  it("a pinned view that only orders the list applies, reads pressed and clears again", async () => {
    using _scene = await railScene();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarSavedViews: [
        {
          id: "view-newest",
          name: "Newest",
          kind: "threads",
          filter: "all",
          statuses: [],
          projectIds: [],
          order: "created",
        },
      ],
      sidebarPinnedViewIds: ["view-newest"],
    });
    await using screen = await renderRail();
    const view = screen
      .getByRole("group", { name: "Pinned views" })
      .getByRole("button", { name: "Newest" });

    await userEvent.click(view);
    expect(useNeedsYouFilterStore.getState()).toEqual({
      statuses: [],
      projectIds: [],
      order: "created",
      viewId: "view-newest",
    });
    await expect.element(view).toHaveAttribute("aria-pressed", "true");
    await expect
      .element(screen.getByRole("status", { name: "Thread list" }))
      .toHaveTextContent("shown");

    await userEvent.click(view);
    expect(useNeedsYouFilterStore.getState()).toEqual({
      statuses: [],
      projectIds: [],
      order: "manual",
      viewId: null,
    });
    await expect.element(view).toHaveAttribute("aria-pressed", "false");
  });

  it("drops a pinned Work items view whose saved view was deleted", async () => {
    using _scene = await railScene();
    window.localStorage.setItem(
      ISSUE_SAVED_VIEWS.storageKey,
      JSON.stringify([
        { id: "ado-live", name: "Sprint 9", preferences: { who: "assigned", status: "open" } },
      ]),
    );
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarSavedViews: [
        { id: "pin-live", name: "Sprint 9", kind: "ado", filter: "all", adoViewId: "ado-live" },
        { id: "pin-gone", name: "Old sprint", kind: "ado", filter: "all", adoViewId: "ado-gone" },
      ],
      sidebarPinnedViewIds: ["pin-live", "pin-gone"],
    });
    await using screen = await renderRail();
    const pinned = screen.getByRole("group", { name: "Pinned views" });
    const live = pinned.getByRole("button", { name: "Sprint 9" });
    await expect.element(live).toBeVisible();
    // Its own glyph, so it reads apart from the Work items page button below.
    expect(live.element().textContent).toBe("S9");
    expect(live.element().querySelector("svg")).toBeNull();
    await expect
      .element(pinned.getByRole("button", { name: "Old sprint" }))
      .not.toBeInTheDocument();
  });

  it("notes needs-you threads with no row, as text rather than a tab stop", async () => {
    using _scene = await railScene();
    const archived = thread("archived", { archivedAt: "2026-03-09T09:00:00.000Z" });
    const orphan = thread("orphan", {
      hasPendingUserInput: true,
      lineage: {
        rootThreadId: archived.lineage.rootThreadId,
        parentThreadId: archived.id,
        relationshipToParent: "subagent",
      },
    });
    vi.mocked(useQuietThreadShells).mockReturnValue([...THREADS, archived, orphan]);
    await using screen = await renderRail();
    const note = screen.getByRole("note");
    await expect
      .element(note)
      .toHaveAccessibleName(
        "1 needs you but has no row in the list (its parent is archived or not loaded), across all projects",
      );
    expect(note.element().hasAttribute("tabindex")).toBe(false);
    // The counts leave it out: they match rows the list can show.
    await expect.element(screen.getByRole("button", { name: "3 threads need you" })).toBeVisible();
  });

  it("names each count in words, with a badge only for a count above zero", async () => {
    using _scene = await railScene();
    await using screen = await renderRail();
    const needsYou = screen.getByRole("group", { name: "Inbox" });
    const blocked = needsYou.getByRole("button", { name: "1 blocked thread" });
    await expect.element(blocked).toBeVisible();
    expect(blocked.element().textContent).toBe("1");
    const done = needsYou.getByRole("button", { name: "0 done threads not yet seen" });
    await expect.element(done).toBeVisible();
    expect(done.element().textContent).toBe("");
    const waiting = needsYou.getByRole("button", { name: "2 threads waiting on you" });
    expect(waiting.element().textContent).toBe("2");
    // Each status has its own glyph, so the colour is never the only difference.
    const glyphs = [blocked, waiting, done].map(
      (button) => button.element().querySelector("svg")?.getAttribute("class") ?? "",
    );
    expect(new Set(glyphs.map((name) => name.match(/lucide-[a-z-]+/)?.[0])).size).toBe(3);
  });

  it("is one Tab stop: arrows, Home and End move, Enter presses, Escape returns to the list", async () => {
    using _scene = await railScene();
    await using screen = await render(
      <SidebarProvider defaultOpen>
        <AppPersistentRail />
        <button data-sidebar-row="other" type="button">
          Other thread
        </button>
        <button aria-current="page" data-sidebar-row="open" type="button">
          Open thread
        </button>
      </SidebarProvider>,
      { router: "/" },
    );
    const toolbar = screen
      .getByRole("navigation", { name: "App" })
      .getByRole("toolbar", { name: "App controls" });
    await expect.element(toolbar).toHaveAttribute("aria-orientation", "vertical");
    const tabStops = () =>
      [...toolbar.element().querySelectorAll("button")].filter((button) => button.tabIndex === 0);
    expect(tabStops()).toHaveLength(1);

    const search = toolbar.getByRole("button", { name: "Search" });
    search.element().focus();
    await userEvent.keyboard("{ArrowDown}");
    const newChat = toolbar.getByRole("button", { name: "New chat" });
    await expect.element(newChat).toHaveFocus();
    expect(tabStops()).toEqual([newChat.element()]);
    await userEvent.keyboard("{End}");
    await expect.element(toolbar.getByRole("button", { name: "Settings" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(search).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}{Home}{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}");
    const waiting = toolbar.getByRole("button", { name: "2 threads waiting on you" });
    await expect.element(waiting).toHaveFocus();

    await userEvent.keyboard("{Enter}");
    await expect.element(waiting).toHaveAttribute("aria-pressed", "true");
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("button", { name: "Open thread" })).toHaveFocus();
  });

  it("the next-view shortcut applies each threads view in turn and opens the list", async () => {
    using _scene = await railScene();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarSavedViews: [
        { id: "view-1", name: "Blocked", kind: "threads", filter: "blocked" },
        { id: "ado", name: "Sprint", kind: "ado", filter: "all", adoViewId: "ado-1" },
        { id: "view-2", name: "Done", kind: "threads", filter: "done" },
      ],
      sidebarPinnedViewIds: [],
    });
    await using screen = await renderRail();
    const nextView = () => userEvent.keyboard("{Control>}{Alt>}v{/Alt}{/Control}");

    await nextView();
    expect(useNeedsYouFilterStore.getState().viewId).toBe("view-1");
    await expect
      .element(screen.getByRole("status", { name: "Thread list" }))
      .toHaveTextContent("shown");
    await nextView();
    expect(useNeedsYouFilterStore.getState()).toMatchObject({
      statuses: ["done"],
      viewId: "view-2",
    });
    await nextView();
    expect(useNeedsYouFilterStore.getState().viewId).toBe("view-1");
  });

  it("shows My sprint and Daily as counted icons that open their pages", async () => {
    using _scene = await railScene();
    useSprintProjectStore.setState({ project: SPRINT_PROJECT });
    await using screen = await renderRail();
    using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    const group = screen.getByRole("group", { name: "Work tracking" });
    // Each count is in the label in words, not only in the badge or its colour.
    const sprint = group.getByRole("button", { name: "Today, 4 items, 1 idle" });
    await expect.element(sprint).toBeVisible();
    expect(sprint.element().textContent).toBe("4");
    const daily = group.getByRole("button", { name: "Daily, saved for 2026-12-03, 1 blocked" });
    expect(daily.element().textContent).toBe("1");
    // Today's priorities live on the My sprint page, not as a rail icon of their own.
    expect(group.element().querySelectorAll("button")).toHaveLength(2);

    await userEvent.click(sprint);
    expect(navigate).toHaveBeenLastCalledWith({
      to: "/my-sprint",
      search: { environmentId: "env-1", projectId: "web" },
    });
    // The keyboard reaches them in the rail's toolbar too.
    (sprint.element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(daily).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(navigate).toHaveBeenLastCalledWith({
      to: "/daily",
      search: { environmentId: "env-1", projectId: "web" },
    });
  });

  it("keeps the work-tracking icons beside an open list, but not with Work items hidden", async () => {
    using _scene = await railScene();
    useSprintProjectStore.setState({ project: SPRINT_PROJECT });
    const shown = await render(
      <SidebarProvider defaultOpen>
        <AppPersistentRail />
      </SidebarProvider>,
      { router: "/" },
    );
    await expect
      .element(
        shown
          .getByRole("group", { name: "Work tracking" })
          .getByRole("button", { name: "Today, 4 items, 1 idle" }),
      )
      .toBeVisible();
    await shown[Symbol.asyncDispose]();

    window.localStorage.setItem("t3code.hiddenNavigationEntries", JSON.stringify(["issues"]));
    await using hidden = await renderRail();
    await expect.element(hidden.getByRole("button", { name: "Search" })).toBeVisible();
    expect(hidden.getByRole("group", { name: "Work tracking" }).query()).toBeNull();
    expect(hidden.getByRole("button", { name: "Board" }).query()).toBeNull();
  });

  it("shows no work-tracking icons without a sprint project", async () => {
    using _scene = await railScene();
    await using screen = await renderRail();
    await expect.element(screen.getByRole("button", { name: "Search" })).toBeVisible();
    expect(screen.getByRole("group", { name: "Work tracking" }).query()).toBeNull();
  });
});
