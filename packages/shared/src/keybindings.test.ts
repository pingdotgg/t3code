import {
  MAX_KEYBINDINGS_COUNT,
  canonicalJsonDigest,
  type KeybindingRule,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { assert, describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_KEYBINDINGS,
  DEFAULT_RESOLVED_KEYBINDINGS,
  KEYBINDINGS_DEFAULTS_DIGEST,
  compileResolvedKeybindingsConfig,
  extractKeybindingOverrides,
  matchesKeybindingShortcut,
  mergeWithDefaultKeybindings,
  parseKeybindingShortcut,
  resolveShortcutForComposerModifier,
} from "./keybindings.ts";

it("keeps a single Mod+N default per focus context and the fork's prefix bindings", () => {
  expect(DEFAULT_KEYBINDINGS.filter(({ key }) => key === "mod+n")).toEqual([
    { key: "mod+n", command: "terminal.new", when: "terminalFocus" },
    { key: "mod+n", command: "chat.new", when: "!terminalFocus" },
  ]);
  expect(
    DEFAULT_KEYBINDINGS.filter(
      ({ command, when }) => command === "prefix.start" || when === "prefixActive",
    ),
  ).toEqual([
    { key: "ctrl+space", command: "prefix.start" },
    { key: "a", command: "thread.nextWaiting", when: "prefixActive" },
    { key: "c", command: "chat.new", when: "prefixActive" },
  ]);
});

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

describe("pair seat cycling defaults", () => {
  const rulesFor = (command: string) =>
    DEFAULT_KEYBINDINGS.filter((rule) => rule.command === command);

  it.each([
    { command: "seat.previous", key: "mod+alt+[" },
    { command: "seat.next", key: "mod+alt+]" },
  ])("binds $command to $key outside a terminal only", ({ command, key }) => {
    expect(rulesFor(command)).toEqual([{ key, command, when: "!terminalFocus" }]);
  });

  it("leaves Ctrl+Alt+[ / ] to terminal cycling while a terminal has focus", () => {
    expect([...rulesFor("terminal.previous"), ...rulesFor("terminal.next")]).toEqual([
      { key: "ctrl+alt+[", command: "terminal.previous", when: "terminalFocus && !isMac" },
      { key: "cmd+shift+[", command: "terminal.previous", when: "terminalFocus && isMac" },
      { key: "ctrl+alt+]", command: "terminal.next", when: "terminalFocus && !isMac" },
      { key: "cmd+shift+]", command: "terminal.next", when: "terminalFocus && isMac" },
    ]);
  });
});

describe("KEYBINDINGS_DEFAULTS_DIGEST", () => {
  it("computes a stable deterministic hex digest that changes when defaults change", () => {
    expect(KEYBINDINGS_DEFAULTS_DIGEST).toMatch(/^[0-9a-f]{16}$/);
    const modifiedDefaults = compileResolvedKeybindingsConfig(
      DEFAULT_KEYBINDINGS.map((rule) =>
        rule.command === "sidebar.toggle" ? { ...rule, key: "mod+shift+b" } : rule,
      ),
    );
    expect(
      canonicalJsonDigest({ maxCount: MAX_KEYBINDINGS_COUNT, defaults: modifiedDefaults }),
    ).not.toBe(KEYBINDINGS_DEFAULTS_DIGEST);
  });
});

describe("extractKeybindingOverrides", () => {
  it("returns an empty override list for default keybindings", () => {
    const overrides = extractKeybindingOverrides(DEFAULT_RESOLVED_KEYBINDINGS);

    expect(overrides).toEqual([]);
    expect(mergeWithDefaultKeybindings(overrides)).toEqual(DEFAULT_RESOLVED_KEYBINDINGS);

    const legacyBytes = Buffer.byteLength(JSON.stringify(DEFAULT_RESOLVED_KEYBINDINGS));
    const compactBytes = Buffer.byteLength(JSON.stringify(overrides));
    expect(legacyBytes).toBeGreaterThan(10_000);
    expect(compactBytes).toBe(2);
  });

  it("extracts only overridden commands including unbinds, sibling defaults, and scripts", () => {
    const customOverrides: KeybindingRule[] = [
      { key: "mod+shift+o", command: "chat.new", when: "!terminalFocus" },
      { key: "mod+alt+y", command: "terminal.toggle" },
      { key: "mod+d", command: "diff.toggle", when: "false" },
      { key: "mod+alt+n", command: "chat.new" },
      { key: "mod+shift+b", command: "script.build.run" },
    ];
    const resolved = mergeWithDefaultKeybindings(compileResolvedKeybindingsConfig(customOverrides));
    const overrides = extractKeybindingOverrides(resolved);

    // `chat.new` carries both its retained sibling default and its new binding because
    // `mergeWithDefaultKeybindings` replaces all defaults for any overridden command.
    expect(overrides.map((rule) => rule.command)).toEqual([
      "chat.new",
      "terminal.toggle",
      "diff.toggle",
      "chat.new",
      "script.build.run",
    ]);

    const merged = mergeWithDefaultKeybindings(overrides);
    expect(merged).toEqual(resolved);
    const modifierKey = (
      rule: ResolvedKeybindingsConfig[number],
      isMac: boolean,
      composerRequiresModifier: boolean,
    ) => {
      const shortcut = resolveShortcutForComposerModifier(rule, composerRequiresModifier);
      return `${shortcut.metaKey || (isMac && shortcut.modKey)}|${shortcut.ctrlKey || (!isMac && shortcut.modKey)}|${shortcut.shiftKey}|${shortcut.altKey}`;
    };
    for (const isMac of [true, false]) {
      for (const composerRequiresModifier of [false, true]) {
        for (const modifiers of new Set(
          resolved.map((rule) => modifierKey(rule, isMac, composerRequiresModifier)),
        )) {
          expect(
            merged.filter(
              (rule) => modifierKey(rule, isMac, composerRequiresModifier) === modifiers,
            ),
          ).toEqual(
            resolved.filter(
              (rule) => modifierKey(rule, isMac, composerRequiresModifier) === modifiers,
            ),
          );
        }
      }
    }

    const legacyBytes = Buffer.byteLength(JSON.stringify(resolved));
    const compactBytes = Buffer.byteLength(JSON.stringify(overrides));
    expect(compactBytes / legacyBytes).toBeLessThan(0.1);

    // Replacing single-rule defaults in place (appending the override to the end) also compacts.
    const singleRuleEdited = compileResolvedKeybindingsConfig([
      ...DEFAULT_KEYBINDINGS.filter(
        (rule) => rule.command !== "terminal.toggle" && rule.command !== "diff.toggle",
      ),
      { key: "mod+alt+y", command: "terminal.toggle" },
      { key: "mod+d", command: "diff.toggle", when: "false" },
      { key: "mod+shift+b", command: "script.build.run" },
    ]);
    const singleRuleOverrides = extractKeybindingOverrides(singleRuleEdited);
    expect(singleRuleOverrides.map((rule) => rule.command)).toEqual([
      "terminal.toggle",
      "diff.toggle",
      "script.build.run",
    ]);
    expect(mergeWithDefaultKeybindings(singleRuleOverrides)).toEqual(singleRuleEdited);
  });

  it("falls back to the full list when re-merging would invert same-key precedence", () => {
    const resolved = compileResolvedKeybindingsConfig([
      { key: "mod+j", command: "script.before-default.run" },
      ...DEFAULT_KEYBINDINGS,
    ]);
    const extracted = extractKeybindingOverrides(resolved);

    // Re-merging just the script override would move default `terminal.toggle` ahead of it.
    expect(extracted).toBe(resolved);
    expect(extracted).toHaveLength(resolved.length);
    expect(mergeWithDefaultKeybindings(extracted)).toEqual(resolved);

    const overflowScripts: KeybindingRule[] = Array.from(
      { length: MAX_KEYBINDINGS_COUNT },
      (_, index) => ({
        key: "mod+alt+f1",
        command: `script.overflow-${index}.run`,
      }),
    );
    const overflowResolved: ResolvedKeybindingsConfig =
      compileResolvedKeybindingsConfig(overflowScripts);
    const overflowExtracted = extractKeybindingOverrides(overflowResolved);
    expect(overflowExtracted).toBe(overflowResolved);
    expect(mergeWithDefaultKeybindings(overflowExtracted)).toEqual(overflowResolved);
  });

  it("preserves precedence under composerRequiresModifier when default steer rules are reordered", () => {
    const defaultSteerRules = DEFAULT_KEYBINDINGS.filter(
      (rule) => rule.command === "thread.steerQueuedMessage",
    );
    expect(defaultSteerRules.map((rule) => rule.key)).toEqual(["mod+shift+enter", "ctrl+enter"]);

    const reorderedSteer = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig(defaultSteerRules),
    );
    const extracted = extractKeybindingOverrides(reorderedSteer);

    // Stripping the identical steer rules back to [] would restore default order, where
    // `composer.sendAlternate` / `composer.sendBackground` / `composer.sendAndNextThread`
    // transform to `mod+shift+enter` later.
    expect(extracted).toBe(reorderedSteer);
    const roundTripped = mergeWithDefaultKeybindings(extracted);
    expect(roundTripped).toEqual(reorderedSteer);
    const modShiftSteerIndex = roundTripped.findIndex(
      (rule) =>
        rule.command === "thread.steerQueuedMessage" &&
        rule.shortcut.modKey &&
        rule.shortcut.shiftKey,
    );
    const ctrlEnterSteerIndex = roundTripped.findIndex(
      (rule) =>
        rule.command === "thread.steerQueuedMessage" &&
        rule.shortcut.ctrlKey &&
        !rule.shortcut.modKey &&
        !rule.shortcut.shiftKey,
    );
    const sendAltIndex = roundTripped.findIndex(
      (rule) => rule.command === "composer.sendAlternate",
    );
    const sendBgIndex = roundTripped.findIndex(
      (rule) => rule.command === "composer.sendBackground",
    );
    const sendNextIndex = roundTripped.findIndex(
      (rule) => rule.command === "composer.sendAndNextThread",
    );
    expect(modShiftSteerIndex).toBeGreaterThan(sendAltIndex);
    expect(modShiftSteerIndex).toBeGreaterThan(sendBgIndex);
    expect(modShiftSteerIndex).toBeGreaterThan(sendNextIndex);
    expect(ctrlEnterSteerIndex).toBeGreaterThan(modShiftSteerIndex);

    // Moving default `ctrl+enter` steer before `composer.send*` (including startup late-default
    // backfill order) must fall back so non-Mac `composerRequiresModifier: false` precedence holds.
    const defaultCtrlEnterSteer = defaultSteerRules.find((rule) => rule.key === "ctrl+enter")!;
    const migratedCtrlEnterSteer = compileResolvedKeybindingsConfig([
      defaultCtrlEnterSteer,
      ...DEFAULT_KEYBINDINGS.filter((rule) => rule !== defaultCtrlEnterSteer),
    ]);
    expect(extractKeybindingOverrides(migratedCtrlEnterSteer)).toBe(migratedCtrlEnterSteer);

    const defaultWithoutCtrlEnterSteer = DEFAULT_KEYBINDINGS.filter(
      (rule) => rule !== defaultCtrlEnterSteer,
    );
    const defaultModShiftSteerIndex = defaultWithoutCtrlEnterSteer.findIndex(
      (rule) => rule.command === "thread.steerQueuedMessage",
    );
    const ctrlEnterBeforeSend = compileResolvedKeybindingsConfig([
      ...defaultWithoutCtrlEnterSteer.slice(0, defaultModShiftSteerIndex + 1),
      defaultCtrlEnterSteer,
      ...defaultWithoutCtrlEnterSteer.slice(defaultModShiftSteerIndex + 1),
    ]);
    expect(extractKeybindingOverrides(ctrlEnterBeforeSend)).toBe(ctrlEnterBeforeSend);

    // Re-declaring `composer.sendAlternate` after default `ctrl+enter` steer must also fall back
    // because `mod+enter` collides with `ctrl+enter` on non-Mac when `composerRequiresModifier` is false.
    const sendAltAfterCtrlEnterSteer = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        {
          key: "mod+enter",
          command: "composer.sendAlternate",
          when: "composerFocus && turnRunning",
        },
      ]),
    );
    expect(extractKeybindingOverrides(sendAltAfterCtrlEnterSteer)).toBe(sendAltAfterCtrlEnterSteer);

    // `composer.sendAndNextThread` transforms `mod+enter` -> `mod+shift+enter` when
    // `composerRequiresModifier` is true and stays `mod+enter` when false.
    const defaultSendNext = DEFAULT_RESOLVED_KEYBINDINGS.find(
      (rule) => rule.command === "composer.sendAndNextThread",
    )!;
    expect(resolveShortcutForComposerModifier(defaultSendNext, false)).toEqual(
      defaultSendNext.shortcut,
    );
    expect(resolveShortcutForComposerModifier(defaultSendNext, true)).toEqual({
      ...defaultSendNext.shortcut,
      shiftKey: true,
    });

    // Re-declaring `composer.sendAndNextThread` after a custom `mod+shift+enter` rule must fall
    // back to the full list because re-merging would invert precedence under `composerRequiresModifier`.
    const sendNextAfterShiftedOverride = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "mod+shift+enter", command: "script.shifted.run" },
        {
          key: "mod+enter",
          command: "composer.sendAndNextThread",
          when: "composerFocus && !draftThreadRoute && !turnRunning",
        },
      ]),
    );
    expect(extractKeybindingOverrides(sendNextAfterShiftedOverride)).toBe(
      sendNextAfterShiftedOverride,
    );

    // Even alongside an unrelated override, reordered default steer rules must still trigger fallback.
    const reorderedSteerWithOtherOverride = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "mod+alt+y", command: "terminal.toggle" },
        ...defaultSteerRules,
      ]),
    );
    expect(extractKeybindingOverrides(reorderedSteerWithOtherOverride)).toBe(
      reorderedSteerWithOtherOverride,
    );

    // Re-declaring only `mod+shift+enter` drops the `ctrl+enter` default, so it compacts to a single
    // override whose merge preserves the reordered `mod+shift+enter` precedence and omits `ctrl+enter`.
    const singleModShiftSteer = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "mod+shift+enter", command: "thread.steerQueuedMessage", when: "!terminalFocus" },
      ]),
    );
    const compactSingleModShiftSteer = extractKeybindingOverrides(singleModShiftSteer);
    expect(compactSingleModShiftSteer).toHaveLength(1);
    expect(compactSingleModShiftSteer[0]?.command).toBe("thread.steerQueuedMessage");
    expect(mergeWithDefaultKeybindings(compactSingleModShiftSteer)).toEqual(singleModShiftSteer);

    // A custom steer shortcut still compacts to a single override while preserving both modes.
    const customSteer = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "mod+alt+enter", command: "thread.steerQueuedMessage", when: "!terminalFocus" },
      ]),
    );
    const compactCustomSteer = extractKeybindingOverrides(customSteer);
    expect(compactCustomSteer).toHaveLength(1);
    expect(compactCustomSteer[0]?.command).toBe("thread.steerQueuedMessage");
    expect(mergeWithDefaultKeybindings(compactCustomSteer)).toEqual(customSteer);

    // A custom steer `when` clause on `mod+shift+enter` also compacts cleanly and keeps steer last.
    const customSteerWhen = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "mod+shift+enter", command: "thread.steerQueuedMessage", when: "composerFocus" },
      ]),
    );
    const compactCustomSteerWhen = extractKeybindingOverrides(customSteerWhen);
    expect(compactCustomSteerWhen).toHaveLength(1);
    expect(mergeWithDefaultKeybindings(compactCustomSteerWhen)).toEqual(customSteerWhen);
  });

  it("falls back to the full list when re-merging would reorder rules matched by one event across distinct keys", () => {
    const reorderedNavigationBack = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "mod+ü", command: "script.build.run" },
        { key: "mod+[", command: "navigation.back", when: "!terminalFocus" },
      ]),
    );
    const extractedNavigationBack = extractKeybindingOverrides(reorderedNavigationBack);
    expect(extractedNavigationBack).toBe(reorderedNavigationBack);
    const mergedNavigationBack = mergeWithDefaultKeybindings(extractedNavigationBack);
    expect(mergedNavigationBack).toEqual(reorderedNavigationBack);

    const germanBracketEvent = {
      key: "ü",
      code: "BracketLeft",
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
    };
    expect(
      mergedNavigationBack
        .filter((rule) => matchesKeybindingShortcut(germanBracketEvent, rule.shortcut, "MacIntel"))
        .map((rule) => rule.command),
    ).toEqual(["script.build.run", "navigation.back"]);

    const reorderedUsageDay = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "mod+shift+!", command: "sidebar.toggle" },
        { key: "mod+shift+1", command: "usage.period.day", when: "usagePageOpen" },
      ]),
    );
    const extractedUsageDay = extractKeybindingOverrides(reorderedUsageDay);
    expect(extractedUsageDay).toBe(reorderedUsageDay);
    const mergedUsageDay = mergeWithDefaultKeybindings(extractedUsageDay);
    expect(mergedUsageDay).toEqual(reorderedUsageDay);

    const shiftedDigitOneEvent = {
      key: "!",
      code: "Digit1",
      metaKey: true,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
    };
    expect(
      mergedUsageDay
        .filter((rule) =>
          matchesKeybindingShortcut(shiftedDigitOneEvent, rule.shortcut, "MacIntel"),
        )
        .map((rule) => rule.command),
    ).toEqual(["sidebar.toggle", "usage.period.day"]);

    // Standard overrides without re-declaring defaults after them still compact cleanly.
    const standardScriptOverride = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([{ key: "mod+ü", command: "script.build.run" }]),
    );
    const compactScriptOverride = extractKeybindingOverrides(standardScriptOverride);
    expect(compactScriptOverride.map((rule) => rule.command)).toEqual(["script.build.run"]);
    expect(mergeWithDefaultKeybindings(compactScriptOverride)).toEqual(standardScriptOverride);

    const standardSidebarOverride = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([{ key: "mod+shift+!", command: "sidebar.toggle" }]),
    );
    const compactSidebarOverride = extractKeybindingOverrides(standardSidebarOverride);
    expect(compactSidebarOverride.map((rule) => rule.command)).toEqual(["sidebar.toggle"]);
    expect(mergeWithDefaultKeybindings(compactSidebarOverride)).toEqual(standardSidebarOverride);
  });
});
