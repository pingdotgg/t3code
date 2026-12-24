import { keybindingValueForCommand } from "@t3tools/client-runtime/project-actions";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { describe, expect, it } from "vite-plus/test";

describe("keybindingValueForCommand", () => {
  it("ignores conditional rules the script editors cannot edit or remove", () => {
    const command = "script.test.run" as const;
    expect(
      keybindingValueForCommand(
        compileResolvedKeybindingsConfig([
          { key: "mod+1", command },
          { key: "mod+2", command, when: "terminalFocus" },
        ]),
        command,
      ),
    ).toBe("mod+1");
    expect(
      keybindingValueForCommand(
        compileResolvedKeybindingsConfig([{ key: "mod+2", command, when: "false" }]),
        command,
      ),
    ).toBeNull();
  });
});
