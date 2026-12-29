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

  it("does not report positioning when detached before drawing", () => {
    const queued: Array<() => void> = [];
    const reveal = createCodeViewFileReveal(undefined, (run) => queued.push(run));
    const view = viewer(["a"]);
    let positioned = 0;

    reveal.attach(view);
    reveal.request("a", undefined, () => {
      positioned += 1;
    });
    reveal.attach(null);
    while (queued.length > 0) queued.shift()?.();
    expect(view.scrolls).toEqual([]);
    expect(positioned).toBe(0);
  });

  it("drops an earlier scope's pending reveal when switching to a scope with the same file key", () => {
    const queued: Array<() => void> = [];
    const reveal = createCodeViewFileReveal(undefined, (run) => queued.push(run));
    const scopeAView = viewer(["src/app.ts:0"]);
    const scopeBView = viewer(["src/app.ts:0"]);
    let positioned = 0;

    reveal.setScope("scope-a");
    reveal.attach(scopeAView);
    reveal.request("src/app.ts:0", undefined, () => {
      positioned += 1;
    });
    reveal.setScope("scope-b");
    reveal.attach(null);
    reveal.attach(scopeBView);
    reveal.flush();
    while (queued.length > 0) queued.shift()?.();

    expect(scopeAView.scrolls).toEqual([]);
    expect(scopeBView.scrolls).toEqual([]);
    expect(positioned).toBe(0);
  });
});
