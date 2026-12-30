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

  it("reverses a group fold without retaining duplicate rows or moving the heading", async () => {
    await using screen = await render(null);
    const list = document.createElement("ul");
    list.style.position = "relative";
    const heading = document.createElement("li");
    heading.style.height = "32px";
    const row = document.createElement("li");
    row.style.height = "40px";
    row.dataset.threadItem = "a";
    const button = document.createElement("button");
    button.dataset.sidebarRow = "a";
    button.dataset.sidebarParent = "group:active:a";
    row.append(button);
    list.append(heading, row);
    screen.container.append(list);
    const motion = createSidebarListMotion(list);
    try {
      motion.update(false);
      row.remove();
      motion.update(true);
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (!reduced) {
        const exit = list.lastElementChild!.getAnimations()[0]!;
        exit.pause();
        exit.currentTime = 45;
      }
      const next = row.cloneNode(true) as HTMLElement;
      list.append(next);
      motion.update(true);
      expect(list.children).toHaveLength(2);
      expect(heading.getAnimations()).toHaveLength(0);
      if (!reduced) {
        const effect = next.getAnimations()[0]!.effect as KeyframeEffect;
        const first = effect.getKeyframes()[0]!;
        expect(first.clipPath).toBeDefined();
        expect(Number(first.opacity)).toBeGreaterThan(0);
        expect(Number(first.opacity)).toBeLessThan(1);
        next.remove();
        motion.update(true);
        const last = row.cloneNode(true) as HTMLElement;
        last.style.height = "0";
        list.append(last);
        motion.update(true);
        expect(list.children).toHaveLength(2);
      }
    } finally {
      motion.dispose();
    }
  });

  it("animates only rows whose move passes the viewport", async () => {
    await using screen = await render(null);
    const viewport = document.createElement("div");
    viewport.dataset.slot = "scroll-area-viewport";
    viewport.style.cssText = "height: 300px; overflow: auto; overflow-anchor: none";
    const list = document.createElement("ul");
    list.style.position = "relative";
    const rows = Array.from({ length: 200 }, () => {
      const row = document.createElement("li");
      row.style.height = "40px";
      return row;
    });
    list.append(...rows);
    viewport.append(list);
    screen.container.append(viewport);
    viewport.scrollTop = 4000;
    const motion = createSidebarListMotion(list);
    motion.update(false);

    const last = rows.at(-1)!;
    list.prepend(last);
    motion.update(true);

    expect(rows[102]!.getAnimations()).toHaveLength(1);
    expect(last.getAnimations()).toHaveLength(1);
    expect(list.getAnimations({ subtree: true }).length).toBeLessThan(20);
    motion.dispose();
  });
});
