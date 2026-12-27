import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { createSidebarRowVisibility } from "../Sidebar.rowVisibility";
import { SidebarListItems } from "./SidebarListItems";

const rows = (count: number) =>
  Array.from({ length: count }, (_, index) => (
    <li key={index} data-row={index}>
      <div data-skips-offscreen="" style={{ height: 40 }}>
        <span>Row {index}</span>
      </div>
    </li>
  ));

// regression: #66758 expanding a large group mounted every row in one task
it("mounts a large expansion in slices, in order, and all at once for a drag", async () => {
  const mounted: number[] = [];
  const onFillingChange = vi.fn();
  const list = (count: number, mountAll = false) => (
    <ul
      ref={(node) => {
        if (!node) return;
        const observer = new MutationObserver(() => mounted.push(node.children.length));
        observer.observe(node, { childList: true });
        return () => observer.disconnect();
      }}
    >
      <SidebarListItems items={rows(count)} mountAll={mountAll} onFillingChange={onFillingChange} />
    </ul>
  );
  await using screen = await render(list(5));
  const keys = () =>
    Array.from(screen.container.querySelectorAll("[data-row]"), (row) =>
      Number(row.getAttribute("data-row")),
    );
  expect(keys()).toHaveLength(5);

  await screen.rerender(list(300));
  await vi.waitFor(() => expect(onFillingChange).toHaveBeenLastCalledWith(false));
  expect(keys()).toEqual(Array.from({ length: 300 }, (_, index) => index));
  expect(onFillingChange.mock.calls).toEqual([[false], [true], [false]]);

  await screen.rerender(list(5));
  await screen.rerender(list(300, true));
  expect(keys()).toHaveLength(300);
  expect(onFillingChange).toHaveBeenCalledTimes(3);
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
  jump(0);
  expect([0, 101, 199].map(contentVisibility)).toEqual(["auto", "auto", "auto"]);
  visibility.dispose();
});
