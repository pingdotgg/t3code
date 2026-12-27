import {
  MAX_KEYBINDINGS_COUNT,
  canonicalJsonDigest,
  type KeybindingRule,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_KEYBINDINGS,
  DEFAULT_RESOLVED_KEYBINDINGS,
  KEYBINDINGS_DEFAULTS_DIGEST,
  compileResolvedKeybindingsConfig,
  extractKeybindingOverrides,
  matchesKeybindingShortcut,
  mergeWithDefaultKeybindings,
  resolveShortcutForComposerModifier,
} from "./keybindings.ts";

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
    expect(defaultSteerRules.map((rule) => rule.key)).toEqual(["mod+shift+enter"]);

    const reorderedSteer = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig(defaultSteerRules),
    );
    const extracted = extractKeybindingOverrides(reorderedSteer);

    // Stripping the identical steer rule back to [] would restore default order, where
    // `composer.sendAlternate` / `composer.sendBackground` transform to `mod+shift+enter` later.
    expect(extracted).toBe(reorderedSteer);
    const roundTripped = mergeWithDefaultKeybindings(extracted);
    expect(roundTripped).toEqual(reorderedSteer);
    const modShiftSteerIndex = roundTripped.findIndex(
      (rule) =>
        rule.command === "thread.steerQueuedMessage" &&
        rule.shortcut.modKey &&
        rule.shortcut.shiftKey,
    );
    const sendAltIndex = roundTripped.findIndex(
      (rule) => rule.command === "composer.sendAlternate",
    );
    const sendBgIndex = roundTripped.findIndex(
      (rule) => rule.command === "composer.sendBackground",
    );
    expect(modShiftSteerIndex).toBeGreaterThan(sendAltIndex);
    expect(modShiftSteerIndex).toBeGreaterThan(sendBgIndex);

    // `composer.sendBackground` transforms `mod+enter` -> `mod+shift+enter` when
    // `composerRequiresModifier` is true and stays `mod+enter` when false.
    const defaultSendBg = DEFAULT_RESOLVED_KEYBINDINGS.find(
      (rule) =>
        rule.command === "composer.sendBackground" && rule.shortcut.modKey && !rule.shortcut.altKey,
    )!;
    expect(resolveShortcutForComposerModifier(defaultSendBg, false)).toEqual(
      defaultSendBg.shortcut,
    );
    expect(resolveShortcutForComposerModifier(defaultSendBg, true)).toEqual({
      ...defaultSendBg.shortcut,
      shiftKey: true,
    });

    // Re-declaring `composer.sendAlternate` after a custom `mod+shift+enter` rule must fall
    // back to the full list because re-merging would invert precedence under `composerRequiresModifier`.
    const sendAltAfterShiftedOverride = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "mod+shift+enter", command: "script.shifted.run" },
        {
          key: "mod+enter",
          command: "composer.sendAlternate",
          when: "composerFocus && turnRunning",
        },
      ]),
    );
    expect(extractKeybindingOverrides(sendAltAfterShiftedOverride)).toBe(
      sendAltAfterShiftedOverride,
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

    const defaultThreadPreviousRules = DEFAULT_KEYBINDINGS.filter(
      (rule) => rule.command === "thread.previous",
    );
    const reorderedThreadPrevious = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "mod+shift+{", command: "sidebar.toggle" },
        ...defaultThreadPreviousRules,
      ]),
    );
    const extractedThreadPrevious = extractKeybindingOverrides(reorderedThreadPrevious);
    expect(extractedThreadPrevious).toBe(reorderedThreadPrevious);
    const mergedThreadPrevious = mergeWithDefaultKeybindings(extractedThreadPrevious);
    expect(mergedThreadPrevious).toEqual(reorderedThreadPrevious);

    const shiftedBracketEvent = {
      key: "{",
      code: "BracketLeft",
      metaKey: true,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
    };
    expect(
      mergedThreadPrevious
        .filter((rule) => matchesKeybindingShortcut(shiftedBracketEvent, rule.shortcut, "MacIntel"))
        .map((rule) => rule.command),
    ).toEqual(["terminal.previous", "sidebar.toggle", "thread.previous"]);

    // Standard overrides without re-declaring defaults after them still compact cleanly.
    const standardScriptOverride = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([{ key: "mod+ü", command: "script.build.run" }]),
    );
    const compactScriptOverride = extractKeybindingOverrides(standardScriptOverride);
    expect(compactScriptOverride.map((rule) => rule.command)).toEqual(["script.build.run"]);
    expect(mergeWithDefaultKeybindings(compactScriptOverride)).toEqual(standardScriptOverride);

    const standardSidebarOverride = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([{ key: "mod+shift+{", command: "sidebar.toggle" }]),
    );
    const compactSidebarOverride = extractKeybindingOverrides(standardSidebarOverride);
    expect(compactSidebarOverride.map((rule) => rule.command)).toEqual(["sidebar.toggle"]);
    expect(mergeWithDefaultKeybindings(compactSidebarOverride)).toEqual(standardSidebarOverride);
  });
});
