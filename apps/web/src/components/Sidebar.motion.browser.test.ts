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

  // regression: #56171 following the open row must not jump when Show more or Show less resizes the list above it
  it("follows the open row only when a reorder sorts it ahead", async () => {
    await using screen = await render(null);
    const viewport = document.createElement("div");
    viewport.dataset.slot = "scroll-area-viewport";
    viewport.style.cssText = "height: 200px; overflow: auto; overflow-anchor: none";
    const list = document.createElement("ul");
    list.style.cssText = "position: relative; margin: 0; padding: 0";
    const rows = Array.from({ length: 20 }, () => {
      const row = document.createElement("li");
      row.style.height = "40px";
      return row;
    });
    list.append(...rows);
    viewport.append(list);
    screen.container.append(viewport);
    const open = rows[10]!;
    const motion = createSidebarListMotion(list);
    viewport.scrollTop = 400;
    motion.update(false, open);

    // Show more above pushes the open row down.
    const shown = Array.from({ length: 10 }, () => {
      const row = document.createElement("li");
      row.style.height = "40px";
      return row;
    });
    open.before(...shown);
    motion.update(false, open);
    expect(viewport.scrollTop).toBe(400);

    // Show less above pulls it up past the viewport top.
    for (const row of [...shown, ...rows.slice(2, 10)]) row.remove();
    motion.update(false, open);
    expect(viewport.scrollTop).toBe(280);

    // A send sorts it to the top.
    viewport.scrollTop = 80;
    motion.update(false, open);
    list.prepend(open);
    motion.update(false, open);
    expect(viewport.scrollTop).toBe(0);
    motion.dispose();
  });
});
