import { assert, describe, it } from "@effect/vitest";

import { DEFAULT_RESOLVED_KEYBINDINGS } from "../../lib/keybindings.ts";
import { previewForwardedShortcuts } from "./reopenClosedView.ts";

describe("preview forwarded shortcuts", () => {
  it("forward Reopen Closed Tab only while there is something to reopen, as apps/web", () => {
    const reopens = (hasHistory: boolean) =>
      previewForwardedShortcuts(DEFAULT_RESOLVED_KEYBINDINGS, false, hasHistory).filter(
        (entry) => entry.command === "view.reopenClosed",
      );
    assert.deepInclude(reopens(true)[0]?.shortcut, { key: "t", shiftKey: true, modKey: true });
    assert.deepStrictEqual(reopens(false), []);
    // The guest's own panel and browser chords come back too.
    assert.isTrue(
      previewForwardedShortcuts(DEFAULT_RESOLVED_KEYBINDINGS, false, false).some(
        (entry) => entry.command === "preview.find",
      ),
    );
  });
});
