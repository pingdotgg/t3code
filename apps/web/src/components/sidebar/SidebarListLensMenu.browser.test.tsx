import appCss from "../../index.css?inline";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { SidebarProvider } from "../ui/sidebar";
import { applyListLens, clearNeedsYouFilter, useNeedsYouFilterStore } from "./needsYouFilterStore";
import { SidebarListLensMenu, type ProjectFocus } from "./SidebarListLensMenu";
import type { LensProjectOption } from "./threadListLens";

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+alt+f", command: "sidebar.openFilter" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

const PROJECTS: ReadonlyArray<LensProjectOption> = [
  { key: "vantage", label: "Vantage", projectIds: ["p1", "p2"] },
  { key: "tools", label: "Tools", projectIds: ["p3"] },
];

function scene(): Disposable {
  // Without the app's styles the popup renders under base-ui's inert backdrop, so clicks miss it.
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  const previousSettings = getClientSettings();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS });
  return {
    [Symbol.dispose]: () => {
      style.remove();
      clearNeedsYouFilter();
      __setClientSettingsForTests(previousSettings);
    },
  };
}

function renderMenu(projects: ReadonlyArray<LensProjectOption> = PROJECTS, focus?: ProjectFocus) {
  return render(
    <SidebarProvider>
      <SidebarListLensMenu focus={focus} projects={projects} />
    </SidebarProvider>,
  );
}

const panel = () => page.getByRole("dialog", { name: "Filter and sort threads" });

describe("sidebar filter and sort panel", () => {
  it("chooses statuses and projects as checkboxes, with a count on the button", async () => {
    using _scene = scene();
    await using screen = await renderMenu();
    const trigger = screen.getByTestId("sidebar-list-lens-trigger");
    await expect.element(trigger).toHaveAccessibleName("Filter and sort threads: sorted by Manual");
    await expect.element(screen.getByTestId("sidebar-list-lens-sorted")).not.toBeInTheDocument();

    await userEvent.click(trigger);
    const working = panel().getByRole("checkbox", { name: "Working" });
    await expect.element(working).toHaveAttribute("aria-checked", "false");
    await userEvent.click(working);
    await expect.element(working).toHaveAttribute("aria-checked", "true");
    await userEvent.click(panel().getByRole("checkbox", { name: "Blocked" }));
    expect(useNeedsYouFilterStore.getState().statuses).toEqual(["working", "blocked"]);

    // A project stands for every project id in its sidebar group.
    await userEvent.click(panel().getByRole("checkbox", { name: "Vantage" }));
    expect(useNeedsYouFilterStore.getState().projectIds).toEqual(["p1", "p2"]);
    await expect.element(screen.getByTestId("sidebar-list-lens-count")).toHaveTextContent("3");

    await userEvent.keyboard("{Escape}");
    // The button says what applies in text, not only with its badge.
    await expect
      .element(trigger)
      .toHaveAccessibleName(
        "Filter and sort threads: Working, Blocked in Vantage; sorted by Manual",
      );

    await userEvent.click(trigger);
    await userEvent.click(panel().getByRole("button", { name: "Clear filters" }));
    expect(useNeedsYouFilterStore.getState()).toMatchObject({ statuses: [], projectIds: [] });
    await expect.element(screen.getByTestId("sidebar-list-lens-count")).not.toBeInTheDocument();
  });

  it("saves the sort as a setting, apart from the filter", async () => {
    using _scene = scene();
    await using screen = await renderMenu();

    await userEvent.click(screen.getByTestId("sidebar-list-lens-trigger"));
    const sort = panel().getByRole("radiogroup", { name: "Sort" });
    await expect
      .element(sort.getByRole("radio", { name: /^Manual/ }))
      .toHaveAttribute("aria-checked", "true");
    await userEvent.click(sort.getByRole("radio", { name: "Created" }));
    await expect.poll(() => getClientSettings().sidebarThreadListOrder).toBe("created");
    await expect
      .element(sort.getByRole("radio", { name: "Created" }))
      .toHaveAttribute("aria-checked", "true");
    // A sort alone filters nothing, so the button shows no count, but marks that a sort applies.
    await expect.element(screen.getByTestId("sidebar-list-lens-count")).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("sidebar-list-lens-sorted")).toBeInTheDocument();

    // Arrow keys move through the sort options and choose, as a radio group does.
    sort.getByRole("radio", { name: "Created" }).element().focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => getClientSettings().sidebarThreadListOrder).toBe("activity");
    await expect.element(sort.getByRole("radio", { name: "Recent activity" })).toHaveFocus();
  });

  it("changing an applied view's sort leaves the view for a bare lens with the same filter", async () => {
    using _scene = scene();
    applyListLens({ statuses: ["done"], projectIds: [], order: "activity" }, "view-1");
    await using screen = await renderMenu();

    await userEvent.click(screen.getByTestId("sidebar-list-lens-trigger"));
    await userEvent.click(panel().getByRole("radio", { name: "Created" }));
    expect(useNeedsYouFilterStore.getState()).toMatchObject({ statuses: ["done"], viewId: null });
    await expect.poll(() => getClientSettings().sidebarThreadListOrder).toBe("created");
  });

  it("works from the keyboard", async () => {
    using _scene = scene();
    await using screen = await renderMenu();

    screen.getByTestId("sidebar-list-lens-trigger").element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(panel()).toBeVisible();
    // The panel focuses its first enabled control: the first status (Clear filters is disabled).
    await expect.element(panel().getByRole("checkbox", { name: "Working" })).toHaveFocus();
    await userEvent.keyboard(" ");
    expect(useNeedsYouFilterStore.getState().statuses).toEqual(["working"]);
    await expect.element(panel()).toBeVisible();
  });

  it("arrow keys move within a section; Home and End reach its ends", async () => {
    using _scene = scene();
    await using screen = await renderMenu();

    await userEvent.click(screen.getByTestId("sidebar-list-lens-trigger"));
    const status = panel().getByRole("group", { name: "Status" });
    await expect.element(status.getByRole("checkbox", { name: "Working" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(status.getByRole("checkbox", { name: "Waiting on you" })).toHaveFocus();
    await userEvent.keyboard("{End}");
    await expect.element(status.getByRole("checkbox", { name: "Idle" })).toHaveFocus();
    // The ends wrap, and a section's arrows stay in it.
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(status.getByRole("checkbox", { name: "Working" })).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}{Home}");
    await expect.element(status.getByRole("checkbox", { name: "Working" })).toHaveFocus();
    // Tab still leaves the section for the next one.
    await userEvent.keyboard("{Tab}");
    await expect.element(status.getByRole("checkbox", { name: "Waiting on you" })).toHaveFocus();
  });

  it("the filter shortcut opens the panel on its first option and closes it again", async () => {
    using _scene = scene();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await renderMenu();

    await userEvent.keyboard("{Control>}{Alt>}f{/Alt}{/Control}");
    await expect.element(panel()).toBeVisible();
    await expect.element(panel().getByRole("checkbox", { name: "Working" })).toHaveFocus();
    await userEvent.keyboard("{Control>}{Alt>}f{/Alt}{/Control}");
    await expect.element(panel()).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("sidebar-list-lens-trigger")).toBeInTheDocument();
  });

  it("lets ids of projects no longer offered be dropped, and unticks a partly chosen group", async () => {
    using _scene = scene();
    applyListLens({ statuses: [], projectIds: ["p1", "archived-p9"], order: "manual" }, "view-1");
    await using screen = await renderMenu();

    await userEvent.click(screen.getByTestId("sidebar-list-lens-trigger"));
    const vantage = panel().getByRole("checkbox", { name: "Vantage" });
    await expect.element(vantage).toHaveAttribute("aria-checked", "true");
    const other = panel().getByRole("checkbox", { name: "1 other project" });
    await expect.element(other).toHaveAttribute("aria-checked", "true");
    await userEvent.click(other);
    expect(useNeedsYouFilterStore.getState().projectIds).toEqual(["p1"]);
    await userEvent.click(vantage);
    expect(useNeedsYouFilterStore.getState().projectIds).toEqual([]);
  });

  it("searches projects when there are many", async () => {
    using _scene = scene();
    const many = Array.from({ length: 10 }, (_, index) => ({
      key: `k${index}`,
      label: index === 7 ? "Billing service" : `Project ${index}`,
      projectIds: [`p${index}`],
    }));
    await using screen = await renderMenu(many);

    await userEvent.click(screen.getByTestId("sidebar-list-lens-trigger"));
    await userEvent.fill(panel().getByRole("searchbox", { name: "Search projects" }), "bill");
    await expect.element(panel().getByRole("checkbox", { name: "Billing service" })).toBeVisible();
    await expect
      .element(panel().getByRole("checkbox", { name: "Project 1" }))
      .not.toBeInTheDocument();
  });

  it("offers only the focused projects, and hides the list for one", async () => {
    using _scene = scene();
    let cleared = 0;
    const focus = (keys: string[]): ProjectFocus => ({
      keys,
      labels: keys.map((key) => PROJECTS.find((project) => project.key === key)!.label),
      onClear: () => {
        cleared += 1;
      },
    });
    await using screen = await renderMenu(PROJECTS, focus(["vantage", "tools"]));
    await userEvent.click(screen.getByTestId("sidebar-list-lens-trigger"));
    await expect.element(panel().getByText("Focused on Vantage, Tools")).toBeVisible();
    await expect.element(panel().getByRole("checkbox", { name: "Tools" })).toBeVisible();

    await screen.rerender(
      <SidebarProvider>
        <SidebarListLensMenu focus={focus(["tools"])} projects={PROJECTS} />
      </SidebarProvider>,
    );
    await expect.element(panel().getByRole("checkbox", { name: "Tools" })).not.toBeInTheDocument();
    await userEvent.click(panel().getByRole("button", { name: "Show all" }));
    expect(cleared).toBe(1);
  });

  it("keeps a chosen project outside the focus in the panel, so it can be unchecked", async () => {
    using _scene = scene();
    // Chosen before the focus moved to Tools, or by a view: the chip and badge count it.
    applyListLens({ statuses: [], projectIds: ["p1", "p2"], order: "manual" });
    await using screen = await renderMenu(PROJECTS, {
      keys: ["tools"],
      labels: ["Tools"],
      onClear: () => {},
    });
    await userEvent.click(screen.getByTestId("sidebar-list-lens-trigger"));
    const vantage = panel().getByRole("checkbox", { name: "Vantage" });
    await expect.element(vantage).toHaveAttribute("aria-checked", "true");
    await expect.element(panel().getByRole("checkbox", { name: "Tools" })).not.toBeInTheDocument();
    await userEvent.click(vantage);
    expect(useNeedsYouFilterStore.getState().projectIds).toEqual([]);
    await expect.element(vantage).not.toBeInTheDocument();
  });
});
