import { describe, expect, it } from "vite-plus/test";
import type { ServerConfigStreamEvent } from "@t3tools/contracts";

import { createKeybindingsUpdateToastController } from "./KeybindingsUpdateToast.logic";

function keybindingsUpdated(issueMessages: ReadonlyArray<string>): ServerConfigStreamEvent {
  return {
    version: 1,
    type: "keybindingsUpdated",
    payload: {
      keybindings: [],
      issues: issueMessages.map((message, index) => ({
        kind: "keybindings.invalid-entry" as const,
        message,
        index,
      })),
    },
  };
}

describe("keybindings update toast", () => {
  it("summarizes multiple skipped shortcuts in one warning", () => {
    const controller = createKeybindingsUpdateToastController({});
    const event = keybindingsUpdated(Array.from({ length: 43 }, (_, i) => `Unknown command ${i}`));
    expect(controller.handle(event)).toEqual({
      _tag: "InvalidConfiguration",
      message: "Skipped 43 invalid shortcuts in keybindings.json. Other shortcuts still work.",
    });
    expect(controller.handle(event)).toBeNull();
  });

  it("warns again when different shortcuts are skipped with the same count", () => {
    const controller = createKeybindingsUpdateToastController({ now: () => 0 });
    expect(
      controller.handle(keybindingsUpdated(["Missing command", "Unknown old.b"])),
    ).not.toBeNull();
    expect(controller.handle(keybindingsUpdated(["Unknown new.c", "Unknown new.d"]))).toEqual({
      _tag: "InvalidConfiguration",
      message: "Skipped 2 invalid shortcuts in keybindings.json. Other shortcuts still work.",
    });
  });

  it("shows one warning when a save and the file watcher report the same issue", () => {
    let currentTime = 0;
    const controller = createKeybindingsUpdateToastController({ now: () => currentTime });
    const invalid = { _tag: "InvalidConfiguration", message: "unknown command" };

    expect(controller.handle(keybindingsUpdated(["unknown command"]))).toEqual(invalid);
    currentTime = 100;
    expect(controller.handle(keybindingsUpdated(["unknown command"]))).toBeNull();

    currentTime = 200;
    expect(controller.handle(keybindingsUpdated(["bad shortcut"]))).toEqual({
      _tag: "InvalidConfiguration",
      message: "bad shortcut",
    });

    currentTime = 5_000;
    expect(controller.handle(keybindingsUpdated(["bad shortcut"]))).toEqual({
      _tag: "InvalidConfiguration",
      message: "bad shortcut",
    });
    currentTime = 5_100;
    expect(controller.handle(keybindingsUpdated([]))).toEqual({ _tag: "Success" });
    currentTime = 5_200;
    expect(controller.handle(keybindingsUpdated([]))).toBeNull();
  });
});
