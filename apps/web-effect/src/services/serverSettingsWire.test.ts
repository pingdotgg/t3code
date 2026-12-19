import { assert, it } from "@effect/vitest";
import {
  DEFAULT_KEYBINDINGS,
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
  extractKeybindingOverrides,
} from "@t3tools/shared/keybindings";

import { keybindingsOfReply } from "./serverSettingsWire.ts";

it("an overrides-only keybinding reply reads as the defaults with its changes", () => {
  assert.deepStrictEqual(
    keybindingsOfReply({ keybindings: [], issues: [], overridesOnly: true }),
    DEFAULT_RESOLVED_KEYBINDINGS,
  );
  const full = compileResolvedKeybindingsConfig([
    ...DEFAULT_KEYBINDINGS,
    { key: "mod+shift+o", command: "chat.new" },
  ]);
  assert.deepStrictEqual(
    keybindingsOfReply({
      keybindings: extractKeybindingOverrides(full),
      issues: [],
      overridesOnly: true,
    }),
    full,
  );
});
