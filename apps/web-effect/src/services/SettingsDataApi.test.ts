import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { assert, it } from "@effect/vitest";

import { dataKeybindings } from "./SettingsDataApi.ts";

it("script editors ignore conditional shortcuts they cannot edit, as apps/web (#51646)", () => {
  const command = "script.test.run";
  assert.deepStrictEqual(
    dataKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "mod+1", command },
        { key: "mod+2", command, when: "terminalFocus" },
      ]),
    ),
    [{ command, key: "mod+1" }],
  );
});
