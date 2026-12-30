import type { CodeViewScrollTarget } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { createCodeViewFileReveal } from "./useCodeViewFileReveal";

function viewer(initialItems: ReadonlyArray<string>) {
  const items = new Set(initialItems);
  const scrolls: CodeViewScrollTarget[] = [];
  const collapsed = new Set<string>();
  return {
    items,
    collapsed,
    scrolls,
    getInstance: () => ({}),
    getItem: (id: string) => (items.has(id) ? { collapsed: collapsed.has(id) } : undefined),
    scrollTo: (target: CodeViewScrollTarget) => scrolls.push(target),
  };
}

describe("createCodeViewFileReveal", () => {
  it("scrolls at once to a file the viewer holds", () => {
    const reveal = createCodeViewFileReveal();
    const view = viewer(["a"]);
    reveal.attach(view);

    reveal.request("a");

    expect(view.scrolls).toEqual([{ type: "item", id: "a", align: "start" }]);
    const range = { start: 12, side: "deletions", end: 15, endSide: "additions" } as const;
    view.collapsed.add("a");
    reveal.request("a", range);
    expect(view.scrolls).toHaveLength(1);
    view.collapsed.delete("a");
    reveal.flush();
    expect(view.scrolls.at(-1)).toEqual({ type: "range", id: "a", range, align: "center" });
  });

  it("applies a reveal asked before the viewer mounted once it holds the file", () => {
    const reveal = createCodeViewFileReveal();
    const view = viewer([]);
    let positioned = 0;

    reveal.request("a", undefined, () => {
      positioned += 1;
    });
    reveal.attach(view);
    expect(view.scrolls).toEqual([]);
    expect(positioned).toBe(0);

    view.items.add("a");
    view.collapsed.add("a");
    reveal.flush();
    expect(view.scrolls).toEqual([]);
    expect(positioned).toBe(0);

    view.collapsed.delete("a");
    reveal.flush();
    expect(view.scrolls).toEqual([{ type: "item", id: "a", align: "start" }]);
    expect(positioned).toBe(1);
  });

  it("drops a pending reveal when the diff changes to one with the same file", () => {
    const reveal = createCodeViewFileReveal();
    const next = viewer(["a"]);

    reveal.setScope("turn-1");
    reveal.request("a");
    reveal.setScope("turn-2");
    reveal.attach(next);
    reveal.flush();

    expect(next.scrolls).toEqual([]);
  });
});
