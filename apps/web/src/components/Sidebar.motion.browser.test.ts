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

  // regression: #56171 reordering the open thread to the top scrolled it above the viewport
  it("follows the open row into view after a reorder when it was visible, and leaves other cases alone", async () => {
    await using screen = await render(null);
    const viewport = document.createElement("div");
    viewport.dataset.slot = "scroll-area-viewport";
    viewport.style.cssText = "height: 160px; overflow: auto";
    const list = document.createElement("ul");
    list.style.cssText =
      "position: relative; margin: 0; padding: 0; list-style: none; overflow-anchor: none";
    const rows = Array.from({ length: 12 }, (_, index) => {
      const row = document.createElement("li");
      row.style.height = "40px";
      const button = document.createElement("button");
      button.textContent = `row-${index}`;
      row.append(button);
      list.append(row);
      return { row, button };
    });
    const open = rows[9]!;
    open.button.setAttribute("aria-current", "page");
    viewport.append(list);
    screen.container.append(viewport);
    const motion = createSidebarListMotion(list);
    motion.update(false);

    // Open row (360..400) is in view at scrollTop=240 (viewport 240..400).
    viewport.scrollTop = 240;
    viewport.dispatchEvent(new Event("scroll"));
    // Reorder the open row (and a folder header) to the top, like a Boring sidebar send.
    list.prepend(rows[8]!.row, open.row);
    motion.update(true);
    expect(viewport.scrollTop).toBe(40);
    const effect = rows[10]!.row.getAnimations()[0]?.effect;
    expect(effect instanceof KeyframeEffect ? effect.getKeyframes()[0]?.transform : undefined).toBe(
      "translateY(-200px)",
    );

    // Reordering the open row below the viewport follows it down too.
    list.append(open.row);
    motion.update(true);
    expect(viewport.scrollTop).toBe(320);

    // Crossing into the Working shelf fades instead of sliding and does not yank scrollTop.
    open.row.dataset.sidebarSection = "working";
    list.prepend(open.row);
    motion.update(true);
    expect(viewport.scrollTop).toBe(320);
    delete open.row.dataset.sidebarSection;
    list.append(open.row);
    motion.update(true);

    // Move back to the top while visible, then verify expanding rows above does not pull the viewport down.
    list.prepend(rows[8]!.row, open.row);
    motion.update(true);
    expect(viewport.scrollTop).toBe(40);

    viewport.scrollTop = 0;
    viewport.dispatchEvent(new Event("scroll"));
    const inserted = Array.from({ length: 6 }, () => {
      const row = document.createElement("li");
      row.style.height = "40px";
      return row;
    });
    list.prepend(...inserted);
    motion.update(true);
    expect(viewport.scrollTop).toBe(0);

    // When the user already scrolled away from the open row (at 280..320), reordering does not jump.
    viewport.scrollTop = 400;
    viewport.dispatchEvent(new Event("scroll"));
    list.prepend(open.row);
    motion.update(true);
    expect(viewport.scrollTop).toBe(400);
    motion.dispose();
  });
});
