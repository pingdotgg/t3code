import { assert, it } from "@effect/vitest";

import { resolveSelectionToolbarPosition } from "./selectionActions.ts";

const space = {
  bounds: { left: 100, top: 50, right: 900, bottom: 650 },
  viewport: { width: 1000, height: 700 },
  size: { width: 240, height: 36 },
};

it("keeps a message's selection actions in one place, above the selection at the message's edge", () => {
  // Wherever the selection's lines end, or whichever way it was dragged, the anchor is the message.
  const short = resolveSelectionToolbarPosition({
    ...space,
    selection: { top: 300, bottom: 320 },
    anchorLeft: 180,
  });
  const long = resolveSelectionToolbarPosition({
    ...space,
    selection: { top: 300, bottom: 380 },
    anchorLeft: 180,
  });
  assert.deepStrictEqual(short, { x: 180, y: 300 - 6 - 36 });
  assert.deepStrictEqual(long, short);

  // Without room above, it goes below; filling the timeline, it pins to the timeline's top.
  assert.deepStrictEqual(
    resolveSelectionToolbarPosition({
      ...space,
      selection: { top: 60, bottom: 90 },
      anchorLeft: 180,
    }),
    { x: 180, y: 96 },
  );
  assert.deepStrictEqual(
    resolveSelectionToolbarPosition({
      ...space,
      selection: { top: 0, bottom: 700 },
      anchorLeft: 180,
    }),
    { x: 180, y: 58 },
  );
  // A message near the right edge keeps the toolbar inside the timeline.
  assert.strictEqual(
    resolveSelectionToolbarPosition({
      ...space,
      selection: { top: 300, bottom: 320 },
      anchorLeft: 800,
    }).x,
    900 - 8 - 240,
  );
});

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
