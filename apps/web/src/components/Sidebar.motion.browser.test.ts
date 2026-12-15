import { describe, expect, it } from "vite-plus/test";
import { render } from "../../test/render";
import { createSidebarListMotion } from "./Sidebar.motion";

describe("sidebar list motion", () => {
  // regression: #52953 a short list absorbed the release padding and kept it, lifting the shelves
  it("drops release padding a short list's free space absorbs", async () => {
    await using screen = await render(null);
    const viewport = document.createElement("div");
    viewport.dataset.slot = "scroll-area-viewport";
    viewport.style.cssText = "display: flex; flex-direction: column; height: 300px; overflow: auto";
    const list = document.createElement("ul");
    list.style.cssText = "position: relative; flex: 1; margin: 0";
    for (let index = 0; index < 3; index++) {
      const row = document.createElement("li");
      row.style.height = "40px";
      list.append(row);
    }
    const dragSpacer = document.createElement("li");
    dragSpacer.style.cssText = "position: absolute; inset-inline: 0; bottom: -120px; height: 1px";
    list.append(dragSpacer);
    viewport.append(list);
    screen.container.append(viewport);
    const motion = createSidebarListMotion(list);
    motion.update(false);

    viewport.scrollTop = 100;
    motion.release(0);
    dragSpacer.remove();
    motion.update(false);

    expect(list.style.paddingBottom).toBe("");
    expect(viewport.scrollTop).toBe(0);
    motion.dispose();
  });

  it("keeps a moved row in view only when it was in view before the move", async () => {
    await using screen = await render(null);
    const viewport = document.createElement("div");
    viewport.dataset.slot = "scroll-area-viewport";
    viewport.style.cssText = "height: 200px; overflow-y: auto; overflow-anchor: none";
    const list = document.createElement("ul");
    list.style.cssText = "position: relative; margin: 0; padding: 0; list-style: none";
    const row = (key: number) => {
      const item = document.createElement("li");
      item.dataset.threadItem = String(key);
      item.style.height = "64px";
      return item;
    };
    const rows = Array.from({ length: 10 }, (_, key) => list.appendChild(row(key)));
    viewport.append(list);
    screen.container.append(viewport);
    const motion = createSidebarListMotion(list);
    using _motion = { [Symbol.dispose]: () => motion.dispose() };
    motion.update(false);
    const scroll = (top: number) => {
      viewport.scrollTop = top;
      viewport.dispatchEvent(new Event("scroll"));
    };

    scroll(440);
    list.prepend(rows[8]!);
    motion.update(false, rows[8]);
    expect(viewport.scrollTop).toBe(0);

    // The removal clamps the scroll to 376, where the row above the view would count as visible.
    scroll(440);
    rows[9]!.remove();
    list.prepend(rows[4]!);
    motion.update(false, rows[4]);
    expect(viewport.scrollTop).toBe(376);

    const remounted = row(7);
    rows[7]!.remove();
    list.prepend(remounted);
    motion.update(false, remounted);
    expect(viewport.scrollTop).toBe(0);
  });

  it("judges a moved row's old visibility from where the list was before the commit", async () => {
    await using screen = await render(null);
    const viewport = document.createElement("div");
    viewport.dataset.slot = "scroll-area-viewport";
    viewport.style.cssText = "height: 200px; overflow-y: auto; overflow-anchor: none";
    const emptyState = document.createElement("div");
    emptyState.style.height = "300px";
    const list = document.createElement("ul");
    list.style.cssText = "position: relative; margin: 0; padding: 0; list-style: none";
    const rows = Array.from({ length: 10 }, (_, key) => {
      const item = document.createElement("li");
      item.dataset.threadItem = String(key);
      item.style.height = "64px";
      return list.appendChild(item);
    });
    viewport.append(emptyState, list);
    screen.container.append(viewport);
    const motion = createSidebarListMotion(list);
    using _motion = { [Symbol.dispose]: () => motion.dispose() };
    motion.update(false);
    viewport.scrollTop = 700;
    viewport.dispatchEvent(new Event("scroll"));

    emptyState.remove();
    list.prepend(rows[8]!);
    motion.update(false, rows[8]);
    expect(viewport.scrollTop).toBe(0);
  });
});
