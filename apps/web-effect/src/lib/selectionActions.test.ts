import { assert, it } from "@effect/vitest";

import { resolveSelectionToolbarPosition } from "./selectionActions.ts";

const space = {
  bounds: { left: 100, top: 50, right: 900, bottom: 650 },
  viewport: { width: 1000, height: 700 },
  size: { width: 240, height: 36 },
};

it("opens Cite below the selected text, lined up with where a mouse drag let go, as apps/web (#67488)", () => {
  const at = (selection: { top: number; bottom: number }, releaseX: number | null) =>
    resolveSelectionToolbarPosition({ ...space, selection, anchorLeft: 180, releaseX });
  // Below the selection, never over it, with its first action under the cursor's column.
  assert.deepStrictEqual(at({ top: 300, bottom: 320 }, 400), { x: 400 - 16, y: 320 + 6 });
  // Without a release point it lines up with the message's edge.
  assert.deepStrictEqual(at({ top: 300, bottom: 320 }, null), { x: 180, y: 326 });
  // Near the right edge it stays inside.
  assert.deepStrictEqual(at({ top: 300, bottom: 320 }, 880), { x: 900 - 8 - 240, y: 326 });
  // No room below: it goes above.
  assert.deepStrictEqual(at({ top: 580, bottom: 630 }, 400), { x: 384, y: 580 - 6 - 36 });
  // A selection that leaves no room on either side is overlapped at its bottom edge.
  assert.deepStrictEqual(at({ top: 40, bottom: 700 }, 400), { x: 384, y: 650 - 8 - 36 });
});
