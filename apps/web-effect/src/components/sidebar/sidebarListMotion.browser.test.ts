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
});
