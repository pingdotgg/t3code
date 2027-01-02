import { assert, describe, it } from "@effect/vitest";

import { observeSidebarListMotion } from "./sidebarListMotion.ts";

describe("sidebar list motion", () => {
  it("animates only rows whose move passes the viewport, as apps/web (#66759)", async () => {
    const list = document.body.appendChild(document.createElement("ul"));
    list.style.cssText = "position: relative; height: 300px; overflow: auto; overflow-anchor: none";
    const rows = Array.from({ length: 200 }, () => {
      const row = document.createElement("li");
      row.style.height = "40px";
      return row;
    });
    list.append(...rows);
    list.scrollTop = 4000;
    const stop = observeSidebarListMotion(list);
    try {
      const last = rows.at(-1)!;
      list.prepend(last);
      // The observer reports the move in the microtask after it.
      await Promise.resolve();
      assert.lengthOf(rows[102]!.getAnimations(), 1);
      assert.lengthOf(last.getAnimations(), 1);
      assert.isBelow(list.getAnimations({ subtree: true }).length, 20);
    } finally {
      stop();
      list.remove();
    }
  });

  it("a group reopened while its rows fade out shows each row once, as apps/web (#69175)", async () => {
    const list = document.body.appendChild(document.createElement("ul"));
    list.style.cssText = "position: relative; height: 300px; overflow: auto";
    const row = (id: string) => {
      const item = document.createElement("li");
      item.style.height = "40px";
      const surface = item.appendChild(document.createElement("div"));
      surface.dataset.sidebarRow = id;
      surface.textContent = id;
      return item;
    };
    const ids = ["a", "b", "c"];
    list.append(row("header"), ...ids.map(row));
    const stop = observeSidebarListMotion(list);
    const clones = () => list.querySelectorAll(":scope > [aria-hidden=true]").length;
    try {
      // Collapsing removes the rows; each leaves a fading copy.
      for (const item of [...list.children].slice(1)) item.remove();
      await Promise.resolve();
      assert.strictEqual(clones(), 3);
      // Reopening mounts new rows for the same threads before those copies finish.
      list.append(...ids.map(row));
      await Promise.resolve();
      assert.strictEqual(clones(), 0);
      const returned = list.children[1] as HTMLElement;
      const [enter] = returned.getAnimations();
      const start = (enter?.effect as KeyframeEffect | undefined)?.getKeyframes()[0]?.opacity;
      assert.isAbove(Number(start), 0);
    } finally {
      stop();
      list.remove();
    }
  });
});
