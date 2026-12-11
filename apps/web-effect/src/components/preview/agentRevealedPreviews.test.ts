import { assert, it } from "@effect/vitest";
import type { PreviewEvent, PreviewSessionSnapshot } from "@t3tools/contracts";

import { revealAction, revealStep } from "./agentRevealedPreviews.ts";

const session = (
  tabId: string,
  revealRequest?: { readonly id: string; readonly force: boolean },
): PreviewSessionSnapshot => ({
  threadId: "thread-reveal",
  tabId,
  navStatus: { _tag: "Success", url: `http://localhost:5173/${tabId}`, title: tabId },
  canGoBack: false,
  canGoForward: false,
  runtime: "server",
  reveal: true,
  updatedAt: "2026-12-10T00:00:00.000Z",
  ...(revealRequest === undefined ? {} : { revealRequest }),
});

const navigated = (snapshot: PreviewSessionSnapshot): PreviewEvent => ({
  type: "navigated",
  threadId: snapshot.threadId,
  tabId: snapshot.tabId,
  createdAt: snapshot.updatedAt,
  serverEpoch: "epoch",
  revision: 1,
  snapshot,
});

it("reveals only tabs that are new or carry a new reveal request once the list loaded, as apps/web", () => {
  const before = revealStep(null, { _tag: "Event", event: navigated(session("early")) });
  assert.isNull(before.revealed);
  const listed = revealStep(null, {
    _tag: "Listed",
    sessions: [session("tab_a", { id: "r1", force: false })],
  });
  assert.isNull(
    revealStep(listed.baseline, {
      _tag: "Event",
      event: navigated(session("tab_a", { id: "r1", force: false })),
    }).revealed,
  );
  assert.deepStrictEqual(
    revealStep(listed.baseline, {
      _tag: "Event",
      event: navigated(session("tab_a", { id: "r2", force: true })),
    }).revealed,
    { tabId: "tab_a", force: true, known: true },
  );
  assert.deepStrictEqual(
    revealStep(listed.baseline, { _tag: "Event", event: navigated(session("tab_b")) }).revealed,
    { tabId: "tab_b", force: false, known: false },
  );
});

it("an agent's browser tab floats again after its float was closed, while the panel is closed, as apps/web (#51465)", () => {
  const reveal = { autoShow: true, force: false, inPanel: true };
  assert.strictEqual(revealAction({ ...reveal, panelOpen: false }), "float");
  assert.isNull(revealAction({ ...reveal, panelOpen: true }));
  assert.strictEqual(revealAction({ ...reveal, inPanel: false, panelOpen: true }), "float");
  assert.strictEqual(revealAction({ ...reveal, force: true, panelOpen: false }), "show-panel");
  assert.isNull(revealAction({ ...reveal, autoShow: false, inPanel: false, panelOpen: false }));
});
