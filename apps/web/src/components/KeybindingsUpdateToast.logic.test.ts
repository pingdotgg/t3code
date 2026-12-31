import { expect, it } from "vite-plus/test";
import type { ServerConfigStreamEvent } from "@t3tools/contracts/server";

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

it("warns about new problems only, not while the user removes them one by one", () => {
  const controller = createKeybindingsUpdateToastController();
  const tag = (messages: ReadonlyArray<string>) =>
    controller.handle(keybindingsUpdated(messages))?._tag ?? null;

  expect(tag(["unknown command", "bad shortcut"])).toBe("Warn");
  // A save and the file watcher report the same file twice.
  expect(tag(["unknown command", "bad shortcut"])).toBeNull();
  expect(tag(["bad shortcut"])).toBe("Close");
  expect(tag(["bad shortcut", "bad condition"])).toBe("Warn");
  expect(tag([])).toBe("Close");
  expect(tag([])).toBeNull();
  expect(tag(["bad shortcut"])).toBe("Warn");
  // Two entries can share a message.
  expect(tag(["bad shortcut", "bad shortcut"])).toBe("Warn");
  expect(tag(["bad shortcut"])).toBe("Close");
});
