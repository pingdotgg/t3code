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

  it("warns about an invalid keybindings file already present when the app connects", () => {
    const controller = createKeybindingsUpdateToastController({});
    const snapshot = (
      issues: ReadonlyArray<{ kind: "keybindings.invalid-entry"; message: string; index: number }>,
    ) =>
      ({ version: 1, type: "snapshot", config: { issues } }) as unknown as ServerConfigStreamEvent;

    expect(
      controller.handle(
        snapshot([{ kind: "keybindings.invalid-entry", message: "unknown command", index: 0 }]),
      ),
    ).toEqual({ _tag: "InvalidConfiguration", message: "unknown command" });
    expect(controller.handle(snapshot([]))).toBeNull();
  });

  it("warns once per distinct invalid file across reconnects", () => {
    const controller = createKeybindingsUpdateToastController({});
    const snapshot = (message: string): ServerConfigStreamEvent =>
      ({
        version: 1,
        type: "snapshot",
        config: { issues: [{ kind: "keybindings.invalid-entry", message, index: 0 }] },
      }) as unknown as ServerConfigStreamEvent;

    expect(controller.handle(snapshot("unknown command"))).toEqual({
      _tag: "InvalidConfiguration",
      message: "unknown command",
    });
    // A reconnect re-sends the same snapshot.
    expect(controller.handle(snapshot("unknown command"))).toBeNull();
    // A warning already shown for a reload is not repeated by the next snapshot.
    expect(controller.handle(keybindingsUpdated(["bad shortcut"]))).toEqual({
      _tag: "InvalidConfiguration",
      message: "bad shortcut",
    });
    expect(controller.handle(snapshot("bad shortcut"))).toBeNull();
    // A different problem is a new warning.
    expect(controller.handle(snapshot("unknown command"))).toEqual({
      _tag: "InvalidConfiguration",
      message: "unknown command",
    });
  });
});
