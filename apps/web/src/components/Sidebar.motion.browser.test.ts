import { describe, expect, it } from "vite-plus/test";
import { render } from "../../test/render";
import { createSidebarListMotion, sidebarListScrolled } from "./Sidebar.motion";

function createList(container: HTMLElement) {
  const viewport = document.createElement("div");
  viewport.dataset.slot = "scroll-area-viewport";
  viewport.style.cssText = "height: 200px; overflow-y: auto; overflow-anchor: none";
  const list = document.createElement("ul");
  list.style.cssText = "position: relative; margin: 0; padding: 0; list-style: none";
  const rows = Array.from({ length: 10 }, () => {
    const row = document.createElement("li");
    row.style.height = "64px";
    list.append(row);
    return row;
  });
  viewport.append(list);
  container.append(viewport);
  const motion = createSidebarListMotion(list);
  motion.update(false);
  const scroll = (top: number) => {
    viewport.scrollTop = top;
    viewport.dispatchEvent(new Event("scroll"));
  };
  return { viewport, list, rows, motion, scroll };
}

describe("sidebar list motion", () => {

  it("lands rows in place when the app scrolls right after a clamped update", async () => {
    await using screen = await render(null);
    const viewport = document.createElement("div");
    viewport.dataset.slot = "scroll-area-viewport";
    viewport.style.cssText = "height: 200px; overflow-y: auto; overflow-anchor: none";
    const list = document.createElement("ul");
    list.style.cssText = "position: relative; margin: 0; padding: 0; list-style: none";
    const rows = Array.from({ length: 10 }, () => {
      const row = document.createElement("li");
      row.style.height = "64px";
      list.append(row);
      return row;
    });
    viewport.append(list);
    screen.container.append(viewport);
    const motion = createSidebarListMotion(list);
    using _motion = { [Symbol.dispose]: () => motion.dispose() };
    motion.update(false);
    viewport.scrollTop = viewport.scrollHeight;
    viewport.dispatchEvent(new Event("scroll"));

    rows[8]!.remove();
    motion.update(true);
    viewport.scrollTop = 0;
    sidebarListScrolled(list);
    for (const animation of rows[0]!.getAnimations()) animation.pause();

    expect(rows[0]!.getBoundingClientRect().top).toBe(viewport.getBoundingClientRect().top);
  });

});
