import { assert, describe, it } from "@effect/vitest";

import { isTerminalFindShortcut } from "./terminalKeys.ts";

describe("isTerminalFindShortcut", () => {
  it("opens with Ctrl+Shift+F at the F key on a non-Latin layout, as apps/web (#57861)", () => {
    assert.isTrue(
      isTerminalFindShortcut(
        {
          key: "А",
          code: "KeyF",
          type: "keydown",
          metaKey: false,
          ctrlKey: true,
          altKey: false,
          shiftKey: true,
        },
        "Linux x86_64",
      ),
    );
  });
});
