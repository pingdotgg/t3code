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

function attachNoteShortcut() {
  const rule = DEFAULT_KEYBINDINGS.find(({ command }) => command === "composer.attachNote");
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

it("parses the default attach-note shortcut as Option+Shift+N", () => {
  expect(attachNoteShortcut()).toEqual({
    key: "n",
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    modKey: false,
    shiftKey: true,
  });
});

describe.each([
  { layout: "a layout map", map: new Map([["KeyN", "n"]]) },
  { layout: "no layout map", map: undefined },
])("matches the attach-note shortcut with $layout", ({ map }) => {
  const optionShiftN = {
    key: "˜",
    code: "KeyN",
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: true,
  };

  it.each([
    { name: "Option+Shift+N", overrides: {}, matches: true },
    { name: "Command+Option+Shift+N", overrides: { metaKey: true }, matches: false },
    { name: "Control+Option+Shift+N", overrides: { ctrlKey: true }, matches: false },
    { name: "Option+N", overrides: { shiftKey: false }, matches: false },
    { name: "Shift+N without Option", overrides: { altKey: false }, matches: false },
    { name: "Option+Shift+M", overrides: { code: "KeyM" }, matches: false },
    { name: "no key code", overrides: { code: undefined }, matches: false },
    { name: "an invalid key code", overrides: { code: "KeyNN" }, matches: false },
  ])("checks $name", ({ overrides, matches }) => {
    const { code, ...modifiers } = { ...optionShiftN, ...overrides };
    const event = { ...modifiers, ...(code === undefined ? {} : { code }) };
    expect(matchesKeybindingShortcut(event, attachNoteShortcut(), "MacIntel", map)).toBe(matches);
  });
});
