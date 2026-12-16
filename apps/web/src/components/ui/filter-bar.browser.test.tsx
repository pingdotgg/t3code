import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useState } from "react";

import "~/index.css";
import { render } from "../../../test/render";
import { FilterBar, type FilterBarLabels, type FilterDefinition } from "./filter-bar";
import {
  createSavedView,
  isViewDirty,
  type SavedView,
  type SavedViewFilters,
} from "./saved-view-model";

const labels: FilterBarLabels = {
  searchPlaceholder: "Search items",
  searchLabel: "Search",
  clear: "Clear all",
  removeFilter: (filter, option) => `Remove ${filter} ${option}`,
  views: "Views",
  saveView: "Save current view",
  viewName: "View name",
  save: "Save",
  cancel: "Cancel",
  noViews: "No saved views",
  modified: "Modified",
  nameErrors: { empty: "Enter a name", "too-long": "Too long", duplicate: "Name taken" },
};

const filters: FilterDefinition[] = [
  {
    id: "status",
    label: "Status",
    multiple: true,
    options: [
      { value: "open", label: "Open" },
      { value: "done", label: "Done" },
    ],
  },
];

function Harness(props: {
  onChange?: (value: SavedViewFilters) => void;
  initialViews?: SavedView[];
}) {
  const [value, setValue] = useState<SavedViewFilters>({});
  const [search, setSearch] = useState("");
  const [views, setViews] = useState<SavedView[]>(props.initialViews ?? []);
  const [activeId, setActiveId] = useState<string | null>(null);
  const active = views.find((view) => view.id === activeId);
  return (
    <FilterBar
      filters={filters}
      value={value}
      onValueChange={(next) => {
        setValue(next);
        props.onChange?.(next);
      }}
      search={search}
      onSearchChange={setSearch}
      labels={labels}
      savedViews={{
        views,
        activeViewId: activeId,
        dirty: active ? isViewDirty({ filters: value }, active) : false,
        onSelect: (id) => {
          setActiveId(id);
          setValue(views.find((view) => view.id === id)?.filters ?? {});
        },
        onSave: (name) => {
          const view = createSavedView(`view-${views.length}`, name, { filters: value });
          setViews([...views, view]);
          setActiveId(view.id);
        },
      }}
    />
  );
}

describe("FilterBar", () => {
  it("emits a selected filter, shows a chip and removes it", async () => {
    const onChange = vi.fn();
    await using screen = await render(<Harness onChange={onChange} />);
    await screen.getByRole("button", { name: "Status" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Open" }).click();
    expect(onChange).toHaveBeenLastCalledWith({ status: ["open"] });
    await userEvent.keyboard("{Escape}");
    await screen.getByRole("button", { name: "Remove Status Open" }).click();
    expect(onChange).toHaveBeenLastCalledWith({});
  });

  it("saves the current filters as a view and flags it dirty after a change", async () => {
    await using screen = await render(<Harness />);
    await screen.getByRole("button", { name: "Status" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Open" }).click();
    await userEvent.keyboard("{Escape}");

    await screen.getByRole("button", { name: "Views" }).click();
    await page.getByRole("menuitem", { name: "Save current view" }).click();
    await userEvent.type(screen.getByRole("textbox", { name: "View name" }), "Open only{Enter}");
    await expect.element(screen.getByRole("button", { name: /Open only/ })).toBeVisible();
    expect(screen.container.textContent).not.toContain("Modified");

    await screen.getByRole("button", { name: "Remove Status Open" }).click();
    await expect.element(screen.getByText("Modified")).toBeVisible();
  });

  it("rejects a duplicate view name", async () => {
    const existing = createSavedView("v0", "Open only", { filters: {} });
    await using screen = await render(<Harness initialViews={[existing]} />);
    await screen.getByRole("button", { name: "Views" }).click();
    await page.getByRole("menuitem", { name: "Save current view" }).click();
    await userEvent.type(screen.getByRole("textbox", { name: "View name" }), "open only");
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Name taken");
    await expect.element(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });
});
