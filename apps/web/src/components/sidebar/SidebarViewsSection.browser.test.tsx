import appCss from "../../index.css?inline";
import { DEFAULT_CLIENT_SETTINGS, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { writeLocalStorageValue } from "../../hooks/useLocalStorage";
import {
  __setClientSettingsForTests,
  getClientSettings,
  persistClientSettingsUpdate,
} from "../../hooks/useSettings";
import { useIssuesSupported } from "../../state/environments";
import { makeThreadFixture } from "../../test-fixtures";
import type { SidebarThreadSummary } from "../../types";
import { ISSUE_SAVED_VIEWS } from "../issue/issueSavedViews";
import { SidebarProvider } from "../ui/sidebar";
import {
  applyListLens,
  applyNeedsYouFilter,
  clearNeedsYouFilter,
  useNeedsYouFilterStore,
} from "./needsYouFilterStore";
import { SidebarListLensMenu, type ProjectFocus } from "./SidebarListLensMenu";
import {
  SidebarFilterAnnouncer,
  SidebarFilterChips,
  SidebarFilterStatus,
} from "./SidebarViewsSection";
import type { SidebarView } from "./sidebarViews";
import type { LensProjectOption } from "./threadListLens";
import { useSidebarThreadFilter } from "./useSidebarThreadFilter";

vi.mock("../../state/environments", { spy: true });
vi.mock("../../hooks/useSettings", { spy: true });
const { toastAdd } = vi.hoisted(() => ({ toastAdd: vi.fn() }));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: toastAdd } };
});

const THREADS: SidebarThreadSummary[] = [
  makeThreadFixture({
    id: ThreadId.make("waiting"),
    projectId: ProjectId.make("project-1"),
    hasPendingApprovals: true,
  }),
  makeThreadFixture({ id: ThreadId.make("idle"), projectId: ProjectId.make("project-1") }),
];

const PROJECTS: ReadonlyArray<LensProjectOption> = [
  { key: "one", label: "Project one", projectIds: ["project-1"] },
  { key: "two", label: "Project two", projectIds: ["project-2"] },
];

const SPRINT_VIEW = {
  id: "ado-sprint",
  name: "Sprint 9",
  preferences: { who: "assigned", status: "open", q: "login" },
} as const;

const NO_DELEGATED: ReadonlySet<string> = new Set();

/** The filter button, chips and list notes as Sidebar.tsx renders them, fed by the real hook. */
function Filters({
  threads = THREADS,
  scopeProjectId,
  scopedProjectKeys = null,
  focus,
  onShowAllProjects = () => {},
  routeKey = null,
}: {
  threads?: ReadonlyArray<SidebarThreadSummary>;
  scopeProjectId?: string;
  scopedProjectKeys?: ReadonlySet<string> | null;
  focus?: ProjectFocus;
  onShowAllProjects?: () => void;
  routeKey?: string | null;
}) {
  const filter = useSidebarThreadFilter(threads, {
    scopedProjectKeys,
    delegatedUnderParent: NO_DELEGATED,
    subagentTreeEnabled: true,
    routeKey,
  });
  return (
    <div>
      <SidebarListLensMenu
        filter={filter}
        focus={focus}
        projects={PROJECTS}
        scopeProjectId={scopeProjectId}
      />
      <SidebarFilterChips filter={filter} focus={focus} projects={PROJECTS} />
      <SidebarFilterAnnouncer filter={filter} />
      <SidebarFilterStatus
        filter={filter}
        isSearching={false}
        onShowAllProjects={onShowAllProjects}
      />
    </div>
  );
}

function renderFilters(props: Parameters<typeof Filters>[0] = {}) {
  return render(
    <SidebarProvider>
      <Filters {...props} />
    </SidebarProvider>,
  );
}

async function openPanel() {
  await userEvent.click(page.getByTestId("sidebar-list-lens-trigger"));
  await expect.element(page.getByRole("dialog", { name: "Filter and sort threads" })).toBeVisible();
}

/** Seeds settings and saved Work items views; disposing it undoes the test's changes. */
function scene(input: {
  views?: ReadonlyArray<SidebarView>;
  pinnedIds?: ReadonlyArray<string>;
  issueViews?: ReadonlyArray<typeof SPRINT_VIEW>;
}): Disposable {
  const previousSettings = getClientSettings();
  // Without the app's styles the popup renders under base-ui's inert backdrop, so clicks miss it.
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    sidebarSavedViews: [...(input.views ?? [])],
    sidebarPinnedViewIds: [...(input.pinnedIds ?? [])],
  });
  window.localStorage.setItem(ISSUE_SAVED_VIEWS.storageKey, JSON.stringify(input.issueViews ?? []));
  vi.mocked(useIssuesSupported).mockReturnValue(true);
  toastAdd.mockClear();
  return {
    [Symbol.dispose]: () => {
      style.remove();
      clearNeedsYouFilter();
      __setClientSettingsForTests(previousSettings);
      window.localStorage.removeItem(ISSUE_SAVED_VIEWS.storageKey);
    },
  };
}

const blockedView: SidebarView = {
  id: "view-blocked",
  name: "Blocked in Vantage",
  kind: "threads",
  filter: "blocked",
};

async function saveCurrent(name: string) {
  await userEvent.click(page.getByRole("button", { name: "Save current" }));
  await userEvent.fill(page.getByRole("textbox", { name: /^Name for / }), name);
  await userEvent.click(page.getByRole("button", { name: "Save", exact: true }));
}

describe("sidebar saved views", () => {
  it("lists threads and Work items views in the filter panel; a view applies and clears", async () => {
    using _scene = scene({
      views: [blockedView],
      pinnedIds: [blockedView.id],
      issueViews: [SPRINT_VIEW],
    });
    await using screen = await renderFilters();
    await openPanel();

    const views = page.getByRole("list", { name: "Saved views" });
    const view = views.getByRole("button", { name: "Blocked in Vantage", exact: true });
    await expect.element(view).toHaveAttribute("aria-pressed", "false");
    await expect
      .element(views.getByRole("button", { name: "Unpin Blocked in Vantage from the rail" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(views.getByRole("button", { name: /^Sprint 9/ })).toBeVisible();

    await userEvent.click(view);
    expect(useNeedsYouFilterStore.getState()).toEqual({
      statuses: ["blocked"],
      projectIds: [],
      order: "manual",
      viewId: blockedView.id,
    });
    await expect.element(view).toHaveAttribute("aria-pressed", "true");
    // The chip names the view; pressing the view again clears it.
    await expect
      .element(screen.getByRole("button", { name: "Clear the Blocked in Vantage view" }))
      .toBeInTheDocument();
    await userEvent.click(view);
    expect(useNeedsYouFilterStore.getState().statuses).toEqual([]);
  });

  it("saving the current filter adds a pinned view and applies it", async () => {
    using _scene = scene({});
    applyNeedsYouFilter("waiting");
    await using _screen = await renderFilters();
    await openPanel();
    await saveCurrent("Needs me · Sprint 9");

    // Settings writes go through the persistence queue, so the snapshot is polled.
    await expect
      .poll(() => getClientSettings().sidebarSavedViews)
      .toEqual([
        {
          id: expect.any(String),
          name: "Needs me · Sprint 9",
          kind: "threads",
          filter: "waiting",
          statuses: ["needs-input"],
          projectIds: [],
          order: "manual",
        },
      ]);
    const created = getClientSettings().sidebarSavedViews[0]!;
    await expect.poll(() => getClientSettings().sidebarPinnedViewIds).toEqual([created.id]);
    expect(useNeedsYouFilterStore.getState()).toMatchObject({
      statuses: ["needs-input"],
      viewId: created.id,
    });
    await expect
      .element(
        page
          .getByRole("list", { name: "Saved views" })
          .getByRole("button", { name: "Needs me · Sprint 9", exact: true }),
      )
      .toHaveAttribute("aria-pressed", "true");
  });

  it("a view saved while focused on one project keeps that project", async () => {
    using _scene = scene({});
    applyNeedsYouFilter("waiting");
    await using _screen = await renderFilters({ scopeProjectId: "project-1" });
    await openPanel();
    await saveCurrent("Waiting here");

    await expect
      .poll(() => getClientSettings().sidebarSavedViews)
      .toEqual([
        {
          id: expect.any(String),
          name: "Waiting here",
          kind: "threads",
          filter: "waiting",
          projectId: "project-1",
          statuses: ["needs-input"],
          projectIds: ["project-1"],
          order: "manual",
        },
      ]);
  });

  it("cannot save the filter again while a save is pending", async () => {
    using _scene = scene({});
    let finish: () => void = () => {};
    // The first save waits for `finish`, then goes through the real (no longer mocked) write.
    vi.mocked(persistClientSettingsUpdate).mockImplementationOnce(
      (update) =>
        new Promise((resolve, reject) => {
          finish = () => void persistClientSettingsUpdate(update).then(resolve, reject);
        }),
    );
    applyNeedsYouFilter("waiting");
    await using _screen = await renderFilters();
    await openPanel();
    await saveCurrent("Needs me");
    await expect.element(page.getByRole("button", { name: "Save current" })).toBeDisabled();

    await act(() => finish());
    await expect.poll(() => getClientSettings().sidebarSavedViews).toHaveLength(1);
    expect(useNeedsYouFilterStore.getState().viewId).toBe(
      getClientSettings().sidebarSavedViews[0]!.id,
    );
  });

  it("warns when saving the view fails and keeps the bare filter", async () => {
    using _scene = scene({});
    using _error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(persistClientSettingsUpdate).mockRejectedValueOnce(new Error("disk full"));
    applyNeedsYouFilter("waiting");
    await using _screen = await renderFilters();
    await openPanel();
    await saveCurrent("Needs me");

    await expect
      .poll(() => toastAdd.mock.calls.at(-1)?.[0])
      .toMatchObject({ type: "warning", title: "Couldn't save Needs me" });
    expect(getClientSettings().sidebarSavedViews).toEqual([]);
    expect(useNeedsYouFilterStore.getState()).toMatchObject({
      statuses: ["needs-input"],
      viewId: null,
    });
    await expect.element(page.getByRole("button", { name: "Save current" })).toBeEnabled();
  });

  it("rejects a view name already in use", async () => {
    using _scene = scene({ views: [blockedView], pinnedIds: [blockedView.id] });
    applyNeedsYouFilter("blocked");
    await using _screen = await renderFilters();
    await openPanel();

    await userEvent.click(page.getByRole("button", { name: "Save current" }));
    await userEvent.fill(page.getByRole("textbox", { name: /^Name for / }), "blocked in vantage");
    await expect.element(page.getByText("A view with this name already exists.")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  });

  it("a Work items view opens Work items with that view applied", async () => {
    using _scene = scene({ issueViews: [SPRINT_VIEW] });
    await using screen = await renderFilters();
    using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    await openPanel();

    await userEvent.click(
      page.getByRole("list", { name: "Saved views" }).getByRole("button", { name: /^Sprint 9/ }),
    );
    expect(navigate).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/issues",
        search: { who: "assigned", status: "open", q: "login", host: "dev.azure.com" },
      }),
    );
    expect(useNeedsYouFilterStore.getState().statuses).toEqual([]);
  });

  it("pins a Work items view, and a deleted one shows a notice instead of opening a list", async () => {
    using _scene = scene({ issueViews: [SPRINT_VIEW] });
    await using screen = await renderFilters();
    using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    await openPanel();

    await userEvent.click(page.getByRole("button", { name: "Pin Sprint 9 to the rail" }));
    await expect
      .poll(() => getClientSettings().sidebarSavedViews)
      .toEqual([
        {
          id: expect.any(String),
          name: "Sprint 9",
          kind: "ado",
          filter: "all",
          adoViewId: SPRINT_VIEW.id,
        },
      ]);
    const [pin] = getClientSettings().sidebarSavedViews;
    await expect.poll(() => getClientSettings().sidebarPinnedViewIds).toEqual([pin!.id]);

    // The saved view is deleted on the Work items page.
    writeLocalStorageValue(
      ISSUE_SAVED_VIEWS.storageKey,
      [],
      ISSUE_SAVED_VIEWS.empty,
      ISSUE_SAVED_VIEWS.schema,
    );
    const views = page.getByRole("list", { name: "Saved views" });
    await expect
      .element(views.getByText("This view was deleted in Work items. Unpin it to remove it."))
      .toBeVisible();
    await userEvent.click(views.getByRole("button", { name: /^Sprint 9/ }));
    expect(navigate).not.toHaveBeenCalled();
    expect(toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({ type: "warning", title: "Sprint 9 is no longer in Work items" }),
    );
  });

  it("saves a lens's statuses and projects with the current sort, in fields older builds read", async () => {
    using _scene = scene({});
    __setClientSettingsForTests({ ...getClientSettings(), sidebarThreadListOrder: "activity" });
    applyListLens({
      statuses: ["needs-input", "idle"],
      projectIds: ["project-1"],
      order: "manual",
    });
    await using screen = await renderFilters();
    await openPanel();
    await saveCurrent("Mine lately");

    await expect
      .poll(() => getClientSettings().sidebarSavedViews)
      .toEqual([
        {
          id: expect.any(String),
          name: "Mine lately",
          kind: "threads",
          filter: "all",
          projectId: "project-1",
          statuses: ["needs-input", "idle"],
          projectIds: ["project-1"],
          order: "activity",
        },
      ]);
    const created = getClientSettings().sidebarSavedViews[0]!;
    await expect.poll(() => useNeedsYouFilterStore.getState().viewId).toBe(created.id);
    await expect
      .element(screen.getByRole("button", { name: "Clear the Mine lately view" }))
      .toBeInTheDocument();
  });

  it("a view applies its own sort; one saved without a sort follows the saved sort", async () => {
    const lensView: SidebarView = {
      id: "view-lens",
      name: "Recent waiting",
      kind: "threads",
      filter: "all",
      statuses: ["needs-input", "working"],
      projectIds: ["project-1", "project-2"],
      order: "created",
    };
    const legacyView: SidebarView = { ...blockedView, projectId: "project-1" };
    using _scene = scene({
      views: [lensView, legacyView],
      pinnedIds: [lensView.id, legacyView.id],
    });
    __setClientSettingsForTests({ ...getClientSettings(), sidebarThreadListOrder: "activity" });
    await using screen = await renderFilters();
    const trigger = screen.getByTestId("sidebar-list-lens-trigger");
    await openPanel();
    const views = page.getByRole("list", { name: "Saved views" });

    await userEvent.click(views.getByRole("button", { name: "Recent waiting", exact: true }));
    // Statuses apply in the filter's order.
    expect(useNeedsYouFilterStore.getState()).toEqual({
      statuses: ["working", "needs-input"],
      projectIds: ["project-1", "project-2"],
      order: "created",
      viewId: lensView.id,
    });
    await expect.element(trigger).toHaveAccessibleName(/sorted by Created$/);

    await userEvent.click(views.getByRole("button", { name: "Blocked in Vantage", exact: true }));
    expect(useNeedsYouFilterStore.getState()).toMatchObject({
      statuses: ["blocked"],
      projectIds: ["project-1"],
      viewId: legacyView.id,
    });
    await expect.element(trigger).toHaveAccessibleName(/sorted by Recent activity$/);
  });
});

describe("sidebar filter chips and empty state", () => {
  it("renders no chips until a filter applies", async () => {
    using _scene = scene({});
    await using screen = await renderFilters();

    await expect.element(screen.getByTestId("sidebar-active-filter")).not.toBeInTheDocument();
    await act(() => applyNeedsYouFilter("waiting"));
    await expect
      .element(screen.getByRole("list", { name: "Active filters" }).getByText("Waiting on you"))
      .toBeVisible();
    await expect
      .element(screen.getByTestId("sidebar-active-filter").getByText("1 match"))
      .toBeVisible();
  });

  it("shows the rail's whole needs-you set as one chip", async () => {
    using _scene = scene({});
    applyNeedsYouFilter("all");
    await using screen = await renderFilters();

    const chips = screen.getByRole("list", { name: "Active filters" });
    await expect.element(chips.getByText("Inbox", { exact: true })).toBeVisible();
    await expect.element(chips.getByText("Waiting on you")).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("sidebar-list-lens-count")).toHaveTextContent("1");
  });

  it("removes one chip at a time, moving focus to the next chip, then to the filter button", async () => {
    using _scene = scene({});
    applyListLens({ statuses: ["working", "blocked"], projectIds: ["project-1"], order: "manual" });
    await using screen = await renderFilters();

    await expect.element(screen.getByTestId("sidebar-list-lens-count")).toHaveTextContent("3");
    await userEvent.click(screen.getByRole("button", { name: "Remove Working filter" }));
    expect(useNeedsYouFilterStore.getState()).toMatchObject({
      statuses: ["blocked"],
      projectIds: ["project-1"],
    });
    await expect
      .element(screen.getByRole("button", { name: "Remove Blocked filter" }))
      .toHaveFocus();
    await userEvent.click(screen.getByRole("button", { name: "Remove Blocked filter" }));
    await userEvent.click(screen.getByRole("button", { name: "Remove Project one filter" }));
    expect(useNeedsYouFilterStore.getState()).toMatchObject({ statuses: [], projectIds: [] });
    await expect.element(screen.getByTestId("sidebar-list-lens-trigger")).toHaveFocus();
  });

  it("Clear all clears the filter and the project focus", async () => {
    using _scene = scene({});
    applyNeedsYouFilter("waiting");
    const onClear = vi.fn();
    await using screen = await renderFilters({
      focus: { keys: ["one"], labels: ["Project one"], onClear },
    });

    await expect.element(screen.getByText("Focus: Project one")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Clear all" }));
    expect(useNeedsYouFilterStore.getState().statuses).toEqual([]);
    expect(onClear).toHaveBeenCalledOnce();
    await expect.element(screen.getByTestId("sidebar-list-lens-trigger")).toHaveFocus();
  });

  it("says nothing matches, offers to clear, and notes the open thread stays listed", async () => {
    using _scene = scene({});
    applyNeedsYouFilter("done");
    const idle = THREADS[1]!;
    await using screen = await renderFilters({ routeKey: `${idle.environmentId}:${idle.id}` });

    const empty = screen.getByTestId("sidebar-filter-empty");
    await expect.element(empty.getByText("No threads match these filters")).toBeVisible();
    await expect.element(empty.getByText("The open thread stays listed below.")).toBeVisible();
    await userEvent.click(empty.getByRole("button", { name: "Clear filters" }));
    expect(useNeedsYouFilterStore.getState().statuses).toEqual([]);
    await expect.element(screen.getByTestId("sidebar-list-lens-trigger")).toHaveFocus();
  });

  it("names matches the project focus hides and offers to show every project", async () => {
    using _scene = scene({});
    applyNeedsYouFilter("waiting");
    const onShowAllProjects = vi.fn();
    await using screen = await renderFilters({
      scopedProjectKeys: new Set(["environment-test:another-project"]),
      onShowAllProjects,
    });

    await expect.element(screen.getByText("No threads match these filters")).toBeVisible();
    await expect.element(screen.getByText("1 match is outside the focused projects")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Show all projects", exact: true }));
    expect(onShowAllProjects).toHaveBeenCalledOnce();
  });

  it("says when a needs-you status leaves settled matches out, instead of a bare 'no match'", async () => {
    using _scene = scene({});
    applyNeedsYouFilter("blocked");
    const settledBlocked = makeThreadFixture({
      id: ThreadId.make("settled-blocked"),
      projectId: ProjectId.make("project-1"),
      settledOverride: "settled",
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: "codex",
        providerName: "Codex",
        lastError: "Provider turn failed.",
        updatedAt: "2026-03-09T10:05:00.000Z",
      } as unknown as SidebarThreadSummary["runtime"],
    });
    await using screen = await renderFilters({ threads: [settledBlocked] });

    await expect.element(screen.getByText("Only settled or snoozed threads match")).toBeVisible();
    const shelved = screen.getByLabelText(
      "1 more match is settled or snoozed, so it is not listed",
    );
    await expect.element(shelved).toHaveTextContent("+1 settled");
  });

  it("announces matches politely after a filter change, and when filters clear", async () => {
    using _scene = scene({ views: [blockedView] });
    await using screen = await renderFilters();
    const live = screen.getByRole("status");
    await expect.element(live).toHaveAttribute("aria-live", "polite");
    await expect.element(live).toHaveTextContent("");

    await openPanel();
    await userEvent.click(page.getByRole("checkbox", { name: "Waiting on you" }));
    await expect.element(live).toHaveTextContent("1 match");
    await userEvent.click(page.getByRole("button", { name: "Blocked in Vantage" }));
    await expect.element(live).toHaveTextContent("Blocked in Vantage view: 0 matches");
    await userEvent.click(
      page
        .getByRole("dialog", { name: "Filter and sort threads" })
        .getByRole("button", { name: "Clear filters" }),
    );
    await expect.element(live).toHaveTextContent("Filters cleared");
  });

  it("arrow keys move between saved views, and across a view's buttons", async () => {
    const doneView: SidebarView = {
      id: "view-done",
      name: "Done",
      kind: "threads",
      filter: "done",
    };
    using _scene = scene({ views: [blockedView, doneView], pinnedIds: [blockedView.id] });
    await using _screen = await renderFilters();
    await openPanel();
    const views = page.getByRole("list", { name: "Saved views" });
    const first = views.getByRole("button", { name: "Blocked in Vantage", exact: true });

    first.element().focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect
      .element(views.getByRole("button", { name: "Unpin Blocked in Vantage from the rail" }))
      .toHaveFocus();
    await userEvent.keyboard("{ArrowRight}");
    await expect
      .element(views.getByRole("button", { name: "Delete Blocked in Vantage" }))
      .toHaveFocus();
    // Down from a view's delete button moves to the next view.
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(views.getByRole("button", { name: "Done", exact: true })).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(first).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(first).toHaveAttribute("aria-pressed", "true");
  });
});
