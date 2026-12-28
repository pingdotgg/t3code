import { afterEach, expect, it } from "vite-plus/test";

import { measureCodeTop } from "./codeViewTop.ts";

const ROW = 20;

// A scroller holding one file whose diff rows live in a shadow root, as the Pierre viewer draws.
const mount = (rows: ReadonlyArray<"separator" | number>) => {
  const scroller = document.createElement("div");
  scroller.style.cssText = "position:fixed;top:0;left:0;width:400px;height:300px;overflow:auto";
  const item = document.createElement("div");
  item.dataset.slot = "virtual-list-item";
  item.dataset.key = "src/a.ts";
  const host = document.createElement("diffs-container");
  host.style.display = "block";
  const root = host.attachShadow({ mode: "open" });
  // The sticky header's room, then the rows.
  root.innerHTML = `<div style="height:32px"></div>${rows
    .map((row) =>
      row === "separator"
        ? `<div data-separator="line-info" style="height:${ROW}px"></div>`
        : `<div data-line="${row}" data-line-type="change-addition" style="height:${ROW}px"></div>`,
    )
    .join("")}`;
  item.append(host);
  scroller.append(item);
  document.body.append(scroller);
  return scroller;
};

afterEach(() => document.body.replaceChildren());

it("reads the top line under a menu still open over the diff, as apps/web", () => {
  const scroller = mount([1, 2, 3]);
  const menu = document.createElement("div");
  menu.style.cssText = "position:fixed;inset:0;z-index:10";
  document.body.append(menu);

  expect(measureCodeTop(scroller)).toEqual({
    path: "src/a.ts",
    offset: 0,
    line: { lineNumber: 1, side: "additions" },
  });
});

it("reads the line after a hunk separator at the top, as apps/web", () => {
  const scroller = mount(["separator", 40, 41]);

  expect(measureCodeTop(scroller)?.line).toEqual({ lineNumber: 40, side: "additions" });
});
