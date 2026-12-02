import { assert, describe, expect, it } from "vite-plus/test";

import { matchesKeybindingShortcut } from "./keybindingMatching.ts";
import { DEFAULT_KEYBINDINGS, parseKeybindingShortcut } from "./keybindings.ts";

function noteCaptureShortcut() {
  const rule = DEFAULT_KEYBINDINGS.find(({ command }) => command === "notes.capture");
  assert(rule);
  const shortcut = parseKeybindingShortcut(rule.key);
  assert(shortcut);
  return shortcut;
}

it("parses the default note capture shortcut as Option+N", () => {
  expect(noteCaptureShortcut()).toEqual({
    key: "n",
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    modKey: false,
    shiftKey: false,
  });
});

describe.each([
  {
    layout: "a layout map",
    map: new Map([
      ["KeyN", "n"],
      ["KeyM", "m"],
    ]),
  },
  { layout: "no layout map", map: undefined },
])("matches the note capture shortcut with $layout", ({ map }) => {
  const optionN = { altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, code: "KeyN" };

  describe.each(["Dead", "˜"])("when macOS reports %s", (key) => {
    it.each([
      { name: "Option+N", overrides: {}, matches: true },
      { name: "Command+Option+N", overrides: { metaKey: true }, matches: false },
      { name: "Control+Option+N", overrides: { ctrlKey: true }, matches: false },
      { name: "Shift+Option+N", overrides: { shiftKey: true }, matches: false },
      { name: "N without Option", overrides: { altKey: false }, matches: false },
      { name: "Option+M", overrides: { code: "KeyM" }, matches: false },
      { name: "no key code", overrides: { code: undefined }, matches: false },
      { name: "an invalid key code", overrides: { code: "KeyNN" }, matches: false },
    ])("checks $name", ({ overrides, matches }) => {
      const { code, ...modifiers } = { ...optionN, ...overrides };
      const event = { key, ...modifiers, ...(code === undefined ? {} : { code }) };
      expect(matchesKeybindingShortcut(event, noteCaptureShortcut(), "MacIntel", map)).toBe(
        matches,
      );
    });
  });
});
