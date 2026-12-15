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

  // regression: #56171 a send lifted the open thread's project to the top and left its row above view
  it("follows the open row a reorder carries off screen, but not one already scrolled away", async () => {
    await using screen = await render(null);
    const viewport = document.createElement("div");
    viewport.dataset.slot = "scroll-area-viewport";
    viewport.style.cssText = "height: 200px; overflow: auto";
    const list = document.createElement("ul");
    list.style.cssText = "position: relative; margin: 0; padding: 0";
    const rows = Array.from({ length: 10 }, () => {
      const row = document.createElement("li");
      row.style.height = "40px";
      row.dataset.sidebarSection = "active";
      list.append(row);
      return row;
    });
    viewport.append(list);
    screen.container.append(viewport);
    const motion = createSidebarListMotion(list);
    viewport.scrollTop = 200;
    motion.update(false);

    const scrolledAway = rows[1]!;
    list.insertBefore(scrolledAway, rows[3]!);
    motion.update(false, scrolledAway);
    expect(viewport.scrollTop).toBe(200);

    const settled = rows[6]!;
    settled.dataset.sidebarSection = "settled";
    list.prepend(settled);
    motion.update(false, settled);
    expect(viewport.scrollTop).toBe(200);

    const open = rows[7]!;
    list.prepend(open);
    motion.update(false, open);
    expect(viewport.scrollTop).toBe(0);
    motion.dispose();
  });
});
