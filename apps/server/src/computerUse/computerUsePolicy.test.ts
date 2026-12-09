import { ComputerActInputStrict } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { computerUseVerdict } from "./computerUsePolicy.ts";

const defaults = { computerUseAllowedApps: [], computerUseAllowTerminals: false };

describe("computerUseVerdict", () => {
  it("never lets agents drive secrets, security settings or T3 Code itself", () => {
    for (const bundleId of [
      "com.apple.keychainaccess",
      "com.apple.Passwords",
      "com.apple.systempreferences",
      "com.1password.1password",
      "com.bitwarden.desktop",
      "com.t3tools.t3code",
      "com.t3tools.t3code.preview",
      "com.t3tools.t3code.dev.local",
    ]) {
      const app = { name: bundleId, bundleId };
      expect(computerUseVerdict(app, defaults)).toBe("denied");
      // Neither the allow list nor the terminal switch unlocks them.
      expect(
        computerUseVerdict(app, {
          computerUseAllowedApps: [{ bundleId, name: bundleId }],
          computerUseAllowTerminals: true,
        }),
      ).toBe("denied");
    }
    expect(computerUseVerdict({ name: "T3 Code (Beta)", bundleId: null }, defaults)).toBe("denied");
  });

  it("keeps terminals off until the user allows them, then asks like any app", () => {
    const terminal = { name: "Ghostty", bundleId: "com.mitchellh.ghostty" };
    expect(computerUseVerdict(terminal, defaults)).toBe("terminal");
    expect(
      computerUseVerdict(terminal, {
        computerUseAllowedApps: [{ bundleId: "com.mitchellh.ghostty", name: "Ghostty" }],
        computerUseAllowTerminals: false,
      }),
    ).toBe("terminal");
    expect(computerUseVerdict(terminal, { ...defaults, computerUseAllowTerminals: true })).toBe(
      "ask",
    );
  });

  it("treats apps that run shell scripts as terminals", () => {
    for (const bundleId of [
      "com.apple.ScriptEditor2",
      "com.apple.Automator",
      "com.apple.shortcuts",
    ]) {
      const app = { name: bundleId, bundleId };
      expect(computerUseVerdict(app, defaults)).toBe("terminal");
      expect(computerUseVerdict(app, { ...defaults, computerUseAllowTerminals: true })).toBe("ask");
    }
  });

  it("never lets agents drive the running T3 Code, whatever its bundle id", () => {
    const own = new Set([4242]);
    const devElectron = { name: "Electron", bundleId: "com.github.Electron", pid: 4242 };
    expect(computerUseVerdict(devElectron, defaults, own)).toBe("denied");
    expect(
      computerUseVerdict(
        devElectron,
        {
          computerUseAllowedApps: [{ bundleId: "com.github.Electron", name: "Electron" }],
          computerUseAllowTerminals: true,
        },
        own,
      ),
    ).toBe("denied");
    expect(computerUseVerdict({ ...devElectron, pid: 7 }, defaults, own)).toBe("ask");
    expect(computerUseVerdict({ name: "Untitled", bundleId: null, pid: 4242 }, defaults, own)).toBe(
      "denied",
    );
  });

  it("asks about other apps unless the user always allows them", () => {
    const textEdit = { name: "TextEdit", bundleId: "com.apple.TextEdit" };
    expect(computerUseVerdict(textEdit, defaults)).toBe("ask");
    expect(
      computerUseVerdict(textEdit, {
        ...defaults,
        computerUseAllowedApps: [{ bundleId: "com.apple.textedit", name: "TextEdit" }],
      }),
    ).toBe("allowed");
  });
});

describe("ComputerActInputStrict", () => {
  const valid = Schema.is(ComputerActInputStrict);
  const one = (action: object) => valid({ app: "TextEdit", actions: [action] });

  it("accepts one target per pointer action and the inputs each action needs", () => {
    expect(one({ action: "click", ref: "e3" })).toBe(true);
    expect(one({ action: "click", x: 10, y: 20, button: "middle", clickCount: 2 })).toBe(true);
    expect(one({ action: "click", ref: "e3", key: "cmd+shift", duration: 0.5 })).toBe(true);
    expect(one({ action: "press", key: "cmd+shift+t" })).toBe(true);
    expect(one({ action: "press", key: "Return", ref: "e4", duration: 1 })).toBe(true);
    expect(one({ action: "drag", ref: "e1", toX: 5, toY: 6 })).toBe(true);
    expect(one({ action: "set_value", ref: "e2", value: "hi" })).toBe(true);
    expect(one({ action: "scroll", direction: "down" })).toBe(true);
    expect(one({ action: "scroll", ref: "e5", direction: "up", amount: 0.5 })).toBe(true);
    expect(one({ action: "paste", text: "# Hi", format: "markdown" })).toBe(true);
    expect(one({ action: "secondary", ref: "e6", name: "showMenu" })).toBe(true);
    expect(one({ action: "select_text", ref: "e7", text: "cat", prefix: "the " })).toBe(true);
    expect(one({ action: "select_text", ref: "e7", text: "cat", cursor: "after" })).toBe(true);
  });

  it("refuses ambiguous or incomplete actions", () => {
    expect(one({ action: "click", ref: "e3", x: 1, y: 2 })).toBe(false);
    expect(one({ action: "click", x: 1 })).toBe(false);
    expect(one({ action: "click", ref: "e3", clickCount: 4 })).toBe(false);
    expect(one({ action: "press", key: "a", x: 1, y: 2 })).toBe(false);
    expect(one({ action: "press", key: "a", duration: 31 })).toBe(false);
    expect(one({ action: "scroll", ref: "e1" })).toBe(false);
    expect(one({ action: "drag", ref: "e1" })).toBe(false);
    expect(one({ action: "set_value", value: "hi" })).toBe(false);
    expect(one({ action: "paste", text: "" })).toBe(false);
    expect(one({ action: "secondary", ref: "e6" })).toBe(false);
    expect(one({ action: "select_text", text: "cat" })).toBe(false);
    expect(valid({ app: "", actions: [{ action: "focus", ref: "e1" }] })).toBe(false);
  });

  it("takes a batch of up to 20 actions, run in order", () => {
    const focus = { action: "focus", ref: "e1" };
    expect(valid({ app: "TextEdit", actions: [focus, { action: "type", text: "a" }] })).toBe(true);
    expect(valid({ app: "TextEdit", actions: [] })).toBe(false);
    expect(valid({ app: "TextEdit", actions: Array.from({ length: 21 }, () => focus) })).toBe(
      false,
    );
    expect(valid({ app: "TextEdit", actions: [focus, { action: "click" }], snapshot: false })).toBe(
      false,
    );
  });
});
