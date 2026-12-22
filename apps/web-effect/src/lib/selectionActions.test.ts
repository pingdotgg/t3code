import { assert, it } from "@effect/vitest";

import { resolveSelectionToolbarPosition } from "./selectionActions.ts";

const space = {
  bounds: { left: 100, top: 50, right: 900, bottom: 650 },
  viewport: { width: 1000, height: 700 },
  size: { width: 240, height: 36 },
};

it("puts Cite under where a mouse drag let go, and clear of it near the edge, as apps/web (#52849)", () => {
  const at = (x: number, y: number) =>
    resolveSelectionToolbarPosition({
      ...space,
      selection: { top: 300, bottom: 320 },
      anchorLeft: 180,
      release: { x, y },
    });
  // The first action sits under the cursor.
  assert.deepStrictEqual(at(400, 310), { x: 400 - 16, y: 310 - 14 });
  // Near the right edge the toolbar can't reach the cursor, so it drops just below it.
  assert.deepStrictEqual(at(880, 310), { x: 900 - 8 - 240, y: 310 + 6 });
  // Let go over the composer, below the timeline: it stays inside, above the cursor.
  assert.deepStrictEqual(at(400, 680), { x: 384, y: 650 - 8 - 36 });
});
