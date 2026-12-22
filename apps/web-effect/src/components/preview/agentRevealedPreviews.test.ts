import { assert, it } from "@effect/vitest";

import { revealAction } from "./agentRevealedPreviews.ts";

it("an agent's browser tab floats again after its float was closed, while the panel is closed, as apps/web (#51465)", () => {
  const reveal = { autoShow: true, force: false, inPanel: true };
  assert.strictEqual(revealAction({ ...reveal, panelOpen: false }), "float");
  assert.isNull(revealAction({ ...reveal, panelOpen: true }));
  assert.strictEqual(revealAction({ ...reveal, inPanel: false, panelOpen: true }), "float");
  assert.strictEqual(revealAction({ ...reveal, force: true, panelOpen: false }), "show-panel");
  assert.isNull(revealAction({ ...reveal, autoShow: false, inPanel: false, panelOpen: false }));
});
