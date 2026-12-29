import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { DATA_GRID_ROW_HEIGHT, DataGrid, type DataGridColumn } from "./data-grid";

interface Item {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly owner: string;
}

const NAMES = ["Cherry", "Apple", "Banana"];
const items: Item[] = NAMES.map((name, index) => ({
  id: `item-${index}`,
  name,
  status: index % 2 === 0 ? "open" : "done",
  owner: `owner-${index}`,
}));

const columns: DataGridColumn<Item>[] = [
  { id: "name", header: "Name", cell: (row) => row.name, sortValue: (row) => row.name },
  { id: "status", header: "Status", cell: (row) => row.status },
  { id: "owner", header: "Owner", cell: (row) => row.owner },
];

function Harness(props: { rows?: Item[]; density?: "compact" | "default" | "comfortable" }) {
  return (
    <div style={{ height: 320, width: 640, display: "flex" }}>
      <DataGrid
        rows={props.rows ?? items}
        columns={columns}
        getRowId={(row) => row.id}
        labels={{ columns: "Columns", grid: "Items" }}
        density={props.density}
        onRowClick={() => undefined}
        empty={<p>Nothing here</p>}
      />
    </div>
  );
}

const cellTexts = (container: HTMLElement) =>
  [...container.querySelectorAll('[role="gridcell"][aria-colindex="1"]')].map(
    (cell) => cell.textContent,
  );

describe("DataGrid", () => {
  it("sorts on header click, cycling asc, desc and none", async () => {
    await using screen = await render(<Harness />);
    const header = screen.getByRole("button", { name: "Name" });
    await header.click();
    await vi.waitFor(() =>
      expect(cellTexts(screen.container)).toEqual(["Apple", "Banana", "Cherry"]),
    );
    await header.click();
    await vi.waitFor(() =>
      expect(cellTexts(screen.container)).toEqual(["Cherry", "Banana", "Apple"]),
    );
    await header.click();
    await vi.waitFor(() => expect(cellTexts(screen.container)).toEqual(NAMES));
  });

  it("hides a column through the column chooser", async () => {
    await using screen = await render(<Harness />);
    await expect.element(screen.getByRole("columnheader", { name: "Owner" })).toBeVisible();
    await screen.getByRole("button", { name: "Columns" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Owner" }).click();
    await expect
      .element(screen.getByRole("columnheader", { name: "Owner" }))
      .not.toBeInTheDocument();
  });

  it("moves the active row with the arrow keys and activates it with Enter", async () => {
    const onRowClick = vi.fn();
    await using screen = await render(
      <div style={{ height: 320, width: 640, display: "flex" }}>
        <DataGrid
          rows={items}
          columns={columns}
          getRowId={(row) => row.id}
          labels={{ columns: "Columns", grid: "Items" }}
          onRowClick={onRowClick}
        />
      </div>,
    );
    screen.container.querySelector<HTMLElement>('[role="grid"]')?.focus();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowUp}{Enter}");
    expect(onRowClick).toHaveBeenCalledTimes(1);
    expect(onRowClick).toHaveBeenCalledWith(items[0]);
    expect(screen.container.querySelector("[data-active]")?.textContent).toContain("Cherry");
  });

  it("shows a cut-off cell's full text on hover and from the keyboard", async () => {
    const long = "Dell Latitude 7650 with the extended warranty and the docking station bundle";
    await using screen = await render(
      <Harness rows={[{ id: "long", name: long, status: "open", owner: "someone" }]} />,
    );
    const tooltip = () => document.querySelector('[data-slot="tooltip-popup"]')?.textContent;
    const cell = screen.getByRole("gridcell").first();
    await cell.hover();
    await vi.waitFor(() => expect(tooltip()).toBe(long));
    await screen.getByRole("gridcell").nth(1).hover();
    await vi.waitFor(() => expect(tooltip()).toBeUndefined());
    const grid = screen.container.querySelector<HTMLElement>('[role="grid"]');
    grid?.focus();
    await userEvent.keyboard("{ArrowDown}{ArrowRight}");
    await vi.waitFor(() => expect(tooltip()).toBe(long));
    expect(grid?.getAttribute("aria-activedescendant")).toBe(cell.element().id);
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(tooltip()).toBeUndefined());
  });

  it.each(["compact", "default", "comfortable"] as const)(
    "uses the %s row height",
    async (density) => {
      await using screen = await render(<Harness density={density} />);
      await expect.element(screen.getByRole("row").nth(1)).toBeVisible();
      const row = screen.container.querySelector('[data-slot="data-grid-row"]');
      expect(row?.getBoundingClientRect().height).toBe(DATA_GRID_ROW_HEIGHT[density]);
    },
  );

  it("renders only a window of 1,000 rows and reports the full count", async () => {
    const many = Array.from({ length: 1000 }, (_, index) => ({
      id: `row-${index}`,
      name: `Item ${index}`,
      status: "open",
      owner: "someone",
    }));
    await using screen = await render(<Harness rows={many} />);
    await expect.element(screen.getByRole("grid")).toHaveAttribute("aria-rowcount", "1001");
    const rendered = screen.container.querySelectorAll('[data-slot="data-grid-row"]').length;
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThan(200);
  });

  it("shows the empty slot when there are no rows", async () => {
    await using screen = await render(<Harness rows={[]} />);
    await expect.element(screen.getByText("Nothing here")).toBeVisible();
  });
});
