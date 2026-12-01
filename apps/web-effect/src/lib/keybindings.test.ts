import { compileResolvedKeybindingsConfig, DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { afterEach, assert, it } from "@effect/vitest";

import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  resolveHandledCommand,
  setActiveKeybindings,
  shortcutLabelForCommand,
} from "./keybindings.ts";

const press = (key: string, mods: { meta?: boolean; ctrl?: boolean; shift?: boolean } = {}) => ({
  key,
  meta: mods.meta ?? false,
  ctrl: mods.ctrl ?? false,
  shift: mods.shift ?? false,
  alt: false,
});

afterEach(() => setActiveKeybindings(DEFAULT_RESOLVED_KEYBINDINGS));

it("resolves every listener's keys against the user's keymap once the server sends it", () => {
  const custom = compileResolvedKeybindingsConfig([
    ...DEFAULT_KEYBINDINGS,
    { key: "ctrl+shift+y", command: "sidebar.toggle" },
  ]);
  const handled = new Set(["sidebar.toggle"]);
  assert.isNull(resolveHandledCommand(press("y", { ctrl: true, shift: true }), handled));

  setActiveKeybindings(custom);
  // Listeners that pass no keymap, such as the app's and the sidebar's, follow the user's.
  assert.strictEqual(
    resolveHandledCommand(press("y", { ctrl: true, shift: true }), handled, { platform: "Linux" }),
    "sidebar.toggle",
  );
  assert.match(shortcutLabelForCommand("sidebar.toggle", { platform: "Linux" }) ?? "", /Y/);
});
