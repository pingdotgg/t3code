import {
  MAX_KEYBINDINGS_COUNT,
  type KeybindingRule,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_KEYBINDINGS,
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
  extractKeybindingOverrides,
  mergeWithDefaultKeybindings,
} from "./keybindings.ts";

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
    const chordKey = (rule: ResolvedKeybindingsConfig[number], isMac: boolean) => {
      const { shortcut } = rule;
      return `${shortcut.key}|${shortcut.metaKey || (isMac && shortcut.modKey)}|${shortcut.ctrlKey || (!isMac && shortcut.modKey)}|${shortcut.shiftKey}|${shortcut.altKey}`;
    };
    for (const isMac of [true, false]) {
      for (const chord of new Set(resolved.map((rule) => chordKey(rule, isMac)))) {
        expect(merged.filter((rule) => chordKey(rule, isMac) === chord)).toEqual(
          resolved.filter((rule) => chordKey(rule, isMac) === chord),
        );
      }
    }

    const legacyBytes = Buffer.byteLength(JSON.stringify(resolved));
    const compactBytes = Buffer.byteLength(JSON.stringify(overrides));
    expect(compactBytes / legacyBytes).toBeLessThan(0.1);
  });

  it("falls back to the full list if re-merging would change same-key precedence or truncation", () => {
    const scripts: KeybindingRule[] = Array.from({ length: MAX_KEYBINDINGS_COUNT }, (_, index) => ({
      key: "mod+alt+f1",
      command: `script.overflow-${index}.run`,
    }));
    const overflowResolved: ResolvedKeybindingsConfig = compileResolvedKeybindingsConfig(scripts);
    const extracted = extractKeybindingOverrides(overflowResolved);
    expect(mergeWithDefaultKeybindings(extracted)).toEqual(overflowResolved);
  });
});
