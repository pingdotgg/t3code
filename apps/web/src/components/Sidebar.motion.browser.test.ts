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
  it("slides rows above a removal at the bottom instead of jumping with the scroll clamp", async () => {
    await using screen = await render(null);
    const { viewport, rows, motion, scroll } = createList(screen.container);
    using _motion = { [Symbol.dispose]: () => motion.dispose() };
    scroll(viewport.scrollHeight);
    const above = rows[7]!;
    const before = above.getBoundingClientRect().top;

    rows[8]!.remove();
    // The clamp's scroll event can land while the update waits for its frame.
    motion.scheduleUpdate(true);
    viewport.dispatchEvent(new Event("scroll"));
    motion.update(true);
    for (const animation of above.getAnimations()) animation.pause();

    expect(above.getBoundingClientRect().top).toBe(before);
  });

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

  it("keeps the release scroll position after a reorder at the bottom of the list", async () => {
    await using screen = await render(null);
    const { viewport, list, motion, scroll } = createList(screen.container);
    using _motion = { [Symbol.dispose]: () => motion.dispose() };
    const restingMax = viewport.scrollHeight - viewport.clientHeight;
    scroll(restingMax);

    const reorder = async () => {
      motion.suspend();
      const overflow = document.createElement("li");
      overflow.style.cssText = "position: absolute; bottom: -120px; height: 1px; width: 1px";
      list.append(overflow);
      motion.update(false);
      const dragMax = viewport.scrollHeight - viewport.clientHeight;
      scroll(viewport.scrollTop + 64);
      const releaseTop = viewport.scrollTop;
      motion.release();
      overflow.remove();
      list.insertBefore(list.lastElementChild!, list.children[7]!);
      motion.update(false);
      await Promise.allSettled(
        list.getAnimations({ subtree: true }).map((animation) => animation.finished),
      );
      expect(viewport.scrollTop).toBe(releaseTop);
      return dragMax;
    };

    const dragMax = await reorder();
    expect(await reorder()).toBeLessThanOrEqual(dragMax);
    scroll(restingMax - 100);
    expect(viewport.scrollTop).toBe(restingMax - 100);
    expect(viewport.scrollHeight - viewport.clientHeight).toBe(restingMax);
  });
});
