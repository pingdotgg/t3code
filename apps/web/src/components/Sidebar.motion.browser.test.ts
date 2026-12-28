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

  it("folds a closing bottom shelf without extending the viewport scrollHeight", async () => {
    await using screen = await render(null);
    const viewport = document.createElement("div");
    viewport.dataset.slot = "scroll-area-viewport";
    viewport.style.cssText = "display: flex; flex-direction: column; height: 300px; overflow: auto";
    const list = document.createElement("ul");
    list.style.cssText =
      "position: relative; display: flex; flex-direction: column; flex: 1; margin: 0; padding: 0";
    const heading = document.createElement("li");
    heading.dataset.shelfHeading = "settled";
    heading.style.cssText = "height: 40px; margin-top: auto; list-style: none";
    const rows = Array.from({ length: 4 }, () => {
      const row = document.createElement("li");
      row.dataset.threadItem = "t";
      row.style.cssText = "height: 36px; list-style: none";
      return row;
    });
    list.append(heading, ...rows);
    viewport.append(list);
    screen.container.append(viewport);
    const motion = createSidebarListMotion(list);
    motion.update(false);

    for (const row of rows) row.remove();
    motion.update(true, { groups: false, shelves: true });

    expect(list.querySelector("[data-fold-layer]")).not.toBeNull();
    expect(viewport.scrollHeight).toBe(viewport.clientHeight);
    motion.dispose();
  });
});
