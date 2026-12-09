import { describe, expect, it } from "vite-plus/test";
import { createSidebarListMotion } from "./Sidebar.motion";

function mountList(rowCount: number) {
  const viewport = document.createElement("div");
  viewport.dataset.slot = "scroll-area-viewport";
  viewport.style.cssText = "display: flex; flex-direction: column; height: 400px; overflow: auto";
  const list = document.createElement("ul");
  list.style.cssText =
    "position: relative; display: flex; flex-direction: column; flex: 1; margin: 0; padding: 0; list-style: none";
  const rows = Array.from({ length: rowCount }, (_, index) => {
    const row = document.createElement("li");
    row.style.height = "40px";
    if (index === 0) row.style.marginTop = "auto";
    list.append(row);
    return row;
  });
  viewport.append(list);
  document.body.append(viewport);
  const motion = createSidebarListMotion(list);
  return {
    viewport,
    rows,
    motion,
    [Symbol.dispose]: () => {
      motion.dispose();
      viewport.remove();
    },
  };
}

// Observers run in creation order, so this one fires after the motion's own.
function nextResize(target: Element) {
  return new Promise<void>((resolve) => {
    const observer = new ResizeObserver(() => {
      observer.disconnect();
      resolve();
    });
    observer.observe(target);
  });
}

describe("createSidebarListMotion", () => {
  it("does not animate rows from offsets a resize made stale", async () => {
    using mounted = mountList(4);
    mounted.motion.update(false);
    await nextResize(mounted.viewport);

    const resized = nextResize(mounted.viewport);
    mounted.viewport.style.height = "700px";
    await resized;

    const last = mounted.rows.at(-1)!;
    const removed = mounted.rows[0]!;
    mounted.rows[1]!.style.marginTop = "auto";
    removed.remove();
    mounted.motion.update(true);

    // The bottom-anchored last row did not move, so it must not slide in from its pre-resize place.
    expect(last.getAnimations()).toHaveLength(0);
  });

  it("does not animate rows from offsets a row's own resize made stale", async () => {
    using mounted = mountList(4);
    mounted.rows[0]!.style.marginTop = "";
    mounted.motion.update(false);
    await nextResize(mounted.viewport);

    const grown = mounted.rows[0]!;
    const resized = nextResize(grown);
    grown.style.height = "80px";
    await resized;

    const below = mounted.rows[2]!;
    mounted.rows[3]!.remove();
    mounted.motion.update(true);

    expect(below.getAnimations()).toHaveLength(0);
  });
});
