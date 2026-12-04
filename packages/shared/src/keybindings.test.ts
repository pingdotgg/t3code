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
    const editedRules: KeybindingRule[] = [
      ...DEFAULT_KEYBINDINGS.filter(
        (rule) =>
          rule.command !== "terminal.toggle" &&
          rule.command !== "diff.toggle" &&
          !(rule.command === "chat.new" && rule.key === "mod+n"),
      ),
      { key: "mod+alt+y", command: "terminal.toggle" },
      { key: "mod+d", command: "diff.toggle", when: "false" },
      { key: "mod+alt+n", command: "chat.new" },
      { key: "mod+shift+b", command: "script.build.run" },
    ];
    const resolved = compileResolvedKeybindingsConfig(editedRules);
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
    expect(merged).toHaveLength(resolved.length);
    for (const command of new Set(resolved.map((rule) => rule.command))) {
      expect(merged.filter((rule) => rule.command === command)).toEqual(
        resolved.filter((rule) => rule.command === command),
      );
    }
    const chordKey = (
      rule: ResolvedKeybindingsConfig[number],
      isMac: boolean,
      composerRequiresModifier: boolean,
    ) => {
      const shortcut = resolveShortcutForComposerModifier(rule, composerRequiresModifier);
      return `${shortcut.key}|${shortcut.metaKey || (isMac && shortcut.modKey)}|${shortcut.ctrlKey || (!isMac && shortcut.modKey)}|${shortcut.shiftKey}|${shortcut.altKey}`;
    };
    for (const isMac of [true, false]) {
      for (const composerRequiresModifier of [false, true]) {
        for (const chord of new Set(
          resolved.map((rule) => chordKey(rule, isMac, composerRequiresModifier)),
        )) {
          expect(
            merged.filter((rule) => chordKey(rule, isMac, composerRequiresModifier) === chord),
          ).toEqual(
            resolved.filter((rule) => chordKey(rule, isMac, composerRequiresModifier) === chord),
          );
        }
      }
    }

    const legacyBytes = Buffer.byteLength(JSON.stringify(resolved));
    const compactBytes = Buffer.byteLength(JSON.stringify(overrides));
    expect(compactBytes / legacyBytes).toBeLessThan(0.1);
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

  it("preserves precedence under composerRequiresModifier when default steer rule is reordered", () => {
    const reorderedSteer = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "mod+shift+enter", command: "thread.steerQueuedMessage", when: "!terminalFocus" },
      ]),
    );
    const extracted = extractKeybindingOverrides(reorderedSteer);

    // Stripping the identical steer rule back to [] would restore default order, where
    // `composer.sendAlternate` / `composer.sendBackground` transform to `mod+shift+enter` later.
    expect(extracted).toBe(reorderedSteer);
    const roundTripped = mergeWithDefaultKeybindings(extracted);
    expect(roundTripped).toEqual(reorderedSteer);
    const steerIndex = roundTripped.findIndex(
      (rule) => rule.command === "thread.steerQueuedMessage",
    );
    const sendAltIndex = roundTripped.findIndex(
      (rule) => rule.command === "composer.sendAlternate",
    );
    const sendBgIndex = roundTripped.findIndex(
      (rule) => rule.command === "composer.sendBackground",
    );
    expect(steerIndex).toBeGreaterThan(sendAltIndex);
    expect(steerIndex).toBeGreaterThan(sendBgIndex);

    // Even alongside an unrelated override, reordered steer must still trigger fallback.
    const reorderedSteerWithOtherOverride = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "mod+alt+y", command: "terminal.toggle" },
        { key: "mod+shift+enter", command: "thread.steerQueuedMessage", when: "!terminalFocus" },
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
});
