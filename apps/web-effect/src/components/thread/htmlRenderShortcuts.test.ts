import { assert, it } from "@effect/vitest";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";

import { htmlRenderShortcuts, isHtmlRenderShortcut } from "./htmlRenderShortcuts.ts";

it("an HTML render page forwards only shortcuts that change what the reader sees, as apps/web", () => {
  const shortcuts = htmlRenderShortcuts(DEFAULT_RESOLVED_KEYBINDINGS, "MacIntel");
  const press = (key: string, modifiers: { meta?: boolean; shift?: boolean } = {}) => ({
    key,
    code: `Key${key.toUpperCase()}`,
    metaKey: modifiers.meta ?? false,
    ctrlKey: false,
    shiftKey: modifiers.shift ?? false,
    altKey: false,
  });
  // Cmd+K opens the command palette over the page.
  assert.isTrue(isHtmlRenderShortcut(press("k", { meta: true }), shortcuts, "MacIntel"));
  // A plain key stays the page's own.
  assert.isFalse(isHtmlRenderShortcut(press("k"), shortcuts, "MacIntel"));
});
