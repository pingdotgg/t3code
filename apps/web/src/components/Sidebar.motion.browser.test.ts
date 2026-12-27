import { describe, expect, it, vi } from "vite-plus/test";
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

  // regression: #66758 a change at the top animated every row below it, hundreds of them unseen,
  // and a jump painted a frame of empty rows
  it("animates only rows near the viewport and renders the rows a jump lands on", async () => {
    await using screen = await render(null);
    const viewport = document.createElement("div");
    viewport.dataset.slot = "scroll-area-viewport";
    viewport.style.cssText = "height: 200px; overflow: auto";
    const list = document.createElement("ul");
    list.style.cssText = "position: relative; margin: 0; padding: 0";
    const rows = Array.from({ length: 100 }, () => {
      const row = document.createElement("li");
      row.dataset.skipsOffscreen = "";
      row.style.cssText = "height: 40px; list-style: none";
      list.append(row);
      return row;
    });
    viewport.append(list);
    screen.container.append(viewport);
    const motion = createSidebarListMotion(list);
    motion.update(false);

    const added = document.createElement("li");
    added.style.height = "40px";
    list.prepend(added);
    motion.update(true);
    expect(rows[0]!.getAnimations()).toHaveLength(1);
    expect(rows[50]!.getAnimations()).toHaveLength(0);

    // Rendered for the frames the browser needs, then left to skip offscreen again.
    const landed: string[] = [];
    const observer = new MutationObserver(() => landed.push(rows[50]!.style.contentVisibility));
    observer.observe(rows[50]!, { attributes: true, attributeFilter: ["style"] });
    viewport.scrollTop = 2000;
    await vi.waitFor(() => expect(landed).toEqual(["visible", ""]));
    expect(rows[40]!.style.contentVisibility).toBe("");
    observer.disconnect();
    motion.dispose();
  });
});
