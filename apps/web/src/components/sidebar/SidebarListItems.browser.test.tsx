import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { installSidebarTree } from "../../lib/sidebarTree";
import { createSidebarRowVisibility } from "../Sidebar.rowVisibility";
import { SidebarListItems } from "./SidebarListItems";

const rows = (count: number) =>
  Array.from({ length: count }, (_, index) => (
    <li key={index} data-row={index}>
      <div data-sidebar-row={index} data-skips-offscreen="" tabIndex={0} style={{ height: 40 }}>
        <span>Row {index}</span>
      </div>
    </li>
  ));
const mountedRows = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("[data-row]"), (row) =>
    Number(row.getAttribute("data-row")),
  );
const COLLAPSED = ["group"];
const EXPANDED: readonly string[] = [];

// regression: #66758 expanding a large group mounted every row in one task
it("fills in the rows of an expanded group in order, and mounts other rows at once", async () => {
  const onFillingChange = vi.fn();
  const list = (count: number, collapsedGroups: readonly string[], mountAll = false) => (
    <ul>
      <SidebarListItems
        items={rows(count)}
        collapsedGroups={collapsedGroups}
        mountAll={mountAll}
        onFillingChange={onFillingChange}
      />
    </ul>
  );
  await using screen = await render(list(5, COLLAPSED));

  await screen.rerender(list(300, EXPANDED));
  await vi.waitFor(() => expect(onFillingChange.mock.calls).toEqual([[false], [true], [false]]));
  expect(mountedRows(screen.container)).toEqual(Array.from({ length: 300 }, (_, index) => index));

  onFillingChange.mockClear();
  // A drag measures every row.
  await screen.rerender(list(5, COLLAPSED));
  await screen.rerender(list(300, EXPANDED, true));
  // An environment connects.
  await screen.rerender(list(5, EXPANDED));
  await screen.rerender(list(300, EXPANDED));
  expect(mountedRows(screen.container)).toHaveLength(300);
  expect(onFillingChange).not.toHaveBeenCalled();
});

it("moves focus to the last row when End is pressed while a group fills in", async () => {
  function Harness() {
    const [expanded, setExpanded] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setExpanded(true)}>
          Expand
        </button>
        <ul
          ref={(list) => {
            if (list) return installSidebarTree(list);
          }}
        >
          <SidebarListItems
            items={rows(expanded ? 300 : 5)}
            collapsedGroups={expanded ? EXPANDED : COLLAPSED}
            mountAll={false}
            onFillingChange={() => {}}
          />
        </ul>
      </>
    );
  }
  await using screen = await render(<Harness />);
  const row = (index: number) =>
    screen.container.querySelector<HTMLElement>(`[data-sidebar-row='${index}']`);
  row(0)!.focus();

  screen.container.querySelector("button")!.click();
  // React commits the click in a microtask, and the slices need later tasks.
  await Promise.resolve();
  expect(mountedRows(screen.container).length).toBeGreaterThan(5);
  expect(row(299)).toBeNull();
  row(0)!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));

  expect(document.activeElement).toBe(row(299));
  expect(mountedRows(screen.container)).toHaveLength(300);
});

// regression: #66758 a scroll jump painted one frame of empty rows
it("shows the rows a scroll jump lands on before its first frame", async () => {
  await using screen = await render(
    <div data-slot="scroll-area-viewport" style={{ height: 200, overflow: "auto" }}>
      <style>{"[data-skips-offscreen] { content-visibility: auto }"}</style>
      <ul style={{ position: "relative" }}>{rows(200)}</ul>
    </div>,
  );
  const viewport = screen.container.querySelector<HTMLElement>("[data-slot]")!;
  const visibility = createSidebarRowVisibility(viewport.querySelector("ul")!);
  const contentVisibility = (row: number) =>
    getComputedStyle(viewport.querySelector(`[data-row='${row}'] > div`)!).contentVisibility;
  const jump = (top: number) => {
    viewport.scrollTop = top;
    viewport.dispatchEvent(new Event("scroll"));
  };
  const skipped = (row: number) =>
    !viewport
      .querySelector(`[data-row='${row}'] span`)!
      .checkVisibility({ contentVisibilityAuto: true });
  await vi.waitFor(() => expect([0, 101].map(skipped)).toEqual([false, true]));

  // The browser has not run a frame since the jump, so only the listener can have shown the row.
  jump(4000);
  expect([0, 101, 199].map(contentVisibility)).toEqual(["auto", "visible", "auto"]);
  // Ordinary scrolling is left to the browser.
  jump(4150);
  expect([101, 108].map(contentVisibility)).toEqual(["visible", "auto"]);
  jump(0);
  expect([0, 101, 199].map(contentVisibility)).toEqual(["auto", "auto", "auto"]);
  visibility.dispose();
});
