import { assert, describe, expect, it } from "vite-plus/test";
import { STATIC_KEYBINDING_COMMANDS, type ResolvedKeybindingsConfig } from "@t3tools/contracts";
import {
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
  parseKeybindingShortcut,
} from "@t3tools/shared/keybindings";

import { m, type MessageResolver } from "../../i18n/messages";
import { resolveShortcutCommand } from "../../keybindings";

import {
  buildKeybindingRows,
  buildWhenVariableOptions,
  commandLabel,
  filterKeybindingRows,
  groupKeybindingRows,
  keybindingConflictLabels,
  keybindingFromKeyboardEvent,
  parseWhenExpressionDraft,
  shortcutToKeybindingInput,
  shortcutToKeybindingParts,
  unknownWhenVariables,
  whenAstToExpression,
} from "./KeybindingsSettings.logic";

describe("KeybindingsSettings.logic", () => {
  it("finds a shortcut by the label its row shows", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "commandPalette.toggle", key: "mod+k" },
        { command: "chat.new", key: "mod+shift+o" },
      ]),
      "Linux x86_64",
    );
    expect(
      filterKeybindingRows(rows, "Ctrl+K", undefined, "Linux x86_64").map((row) => row.command),
    ).toEqual(["commandPalette.toggle"]);
    expect(
      filterKeybindingRows(rows, "ctrl+shift+o", undefined, "Linux x86_64").map(
        (row) => row.command,
      ),
    ).toEqual(["chat.new"]);
  });

  it("finds disabled and never-bound shortcuts by their Unassigned label", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "commandPalette.toggle", key: "mod+k", when: "false" },
        { command: "chat.new", key: "mod+shift+o" },
      ]),
      "Linux x86_64",
    );
    const unassigned = filterKeybindingRows(rows, "unassigned", undefined, "Linux x86_64");
    expect(unassigned.map((row) => row.command)).toContain("commandPalette.toggle");
    expect(unassigned.some((row) => row.binding === null)).toBe(true);
    expect(unassigned.map((row) => row.command)).not.toContain("chat.new");
  });

  it("finds shortcuts with no condition by their Always label", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "commandPalette.toggle", key: "mod+k" },
        { command: "chat.new", key: "mod+shift+o", when: "terminalFocus" },
      ]),
      "Linux x86_64",
    );
    const always = filterKeybindingRows(rows, "always", undefined, "Linux x86_64");
    expect(always.map((row) => row.command)).toContain("commandPalette.toggle");
    expect(always.map((row) => row.command)).not.toContain("chat.new");
    expect(always.some((row) => row.isUnassigned)).toBe(false);
  });

  it("finds an accented label from an unaccented or decomposed query", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([{ command: "chat.new", key: "mod+shift+o" }]),
      "Linux x86_64",
    );
    const french = ((message) =>
      m(message) === "Chat: New" ? "Créer une discussion" : m(message)) as MessageResolver;
    for (const query of ["creer", "Cre\u0301er"]) {
      expect(
        filterKeybindingRows(rows, query, french, "Linux x86_64").map((row) => row.command),
      ).toEqual(["chat.new"]);
    }
  });

  it("lists back and forward under Navigation", () => {
    const groups = groupKeybindingRows(
      buildKeybindingRows(
        compileResolvedKeybindingsConfig([
          { command: "navigation.back", key: "mod+[" },
          { command: "navigation.forward", key: "mod+]" },
        ]),
        "MacIntel",
      ).filter((row) => row.binding !== null),
    );
    expect(groups.map((group) => group.id)).toEqual(["navigation"]);
  });

  it("keeps sibling row identities when a saved binding moves to the end", () => {
    const bindings = compileResolvedKeybindingsConfig([
      { command: "chat.new", key: "mod+n" },
      { command: "terminal.toggle", key: "mod+j" },
      { command: "terminal.toggle", key: "mod+k", when: "terminalFocus" },
    ]);
    const before = buildKeybindingRows(bindings);
    const after = buildKeybindingRows([
      ...bindings.slice(1),
      ...compileResolvedKeybindingsConfig([{ command: "chat.new", key: "mod+shift+n" }]),
    ]);

    expect(after.filter((row) => row.command === "terminal.toggle").map((row) => row.id)).toEqual(
      before.filter((row) => row.command === "terminal.toggle").map((row) => row.id),
    );
    expect(after.find((row) => row.command === "chat.new")?.id).not.toBe(
      before.find((row) => row.command === "chat.new")?.id,
    );
  });

  it("resets an edited shortcut to the built-in one its command no longer has", () => {
    const rows = buildKeybindingRows(
      mergeWithDefaultKeybindings(
        compileResolvedKeybindingsConfig([
          { command: "chat.new", key: "mod+n", when: "!terminalFocus" },
          { command: "chat.new", key: "f8", when: "!terminalFocus" },
        ]),
      ),
    );
    expect(
      rows
        .filter((row) => row.command === "chat.new")
        .map(({ key, defaultKey }) => ({ key, defaultKey })),
    ).toEqual([
      { key: "f8", defaultKey: "mod+shift+o" },
      { key: "mod+n", defaultKey: "mod+n" },
    ]);
    const unassigned = buildKeybindingRows(
      mergeWithDefaultKeybindings(
        compileResolvedKeybindingsConfig([
          { command: "chat.new", key: "mod+n", when: "!terminalFocus" },
          { command: "chat.new", key: "mod+shift+o", when: "false" },
          { command: "chat.new", key: "f8", when: "!terminalFocus" },
        ]),
      ),
    );
    expect(unassigned.find((row) => row.key === "f8")?.defaultKey).toBe("mod+n");
  });

  it("gives every built-in command a translatable label", () => {
    const translated = (() => "translated") as unknown as MessageResolver;
    expect(
      STATIC_KEYBINDING_COMMANDS.filter(
        (command) => commandLabel(command, translated) !== "translated",
      ),
    ).toEqual([]);
  });

  it("shares a stable editor for resolved duplicates but separates commands, shortcuts, and conditions", () => {
    const bindings = compileResolvedKeybindingsConfig([
      { command: "terminal.toggle", key: "mod+esc", when: "terminalFocus" },
      { command: "terminal.toggle", key: "mod+escape", when: "(terminalFocus)" },
      { command: "terminal.toggle", key: "mod+esc", when: "!terminalFocus" },
      { command: "terminal.toggle", key: "mod+j", when: "terminalFocus" },
      { command: "chat.new", key: "mod+esc", when: "terminalFocus" },
    ]);
    const rows = buildKeybindingRows(bindings).filter((row) => row.binding !== null);
    expect(rows.map(({ command, key, when }) => ({ command, key, when }))).toEqual([
      { command: "chat.new", key: "mod+esc", when: "terminalFocus" },
      { command: "terminal.toggle", key: "mod+esc", when: "terminalFocus" },
      { command: "terminal.toggle", key: "mod+esc", when: "!terminalFocus" },
      { command: "terminal.toggle", key: "mod+j", when: "terminalFocus" },
    ]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(4);
    expect(rows.find((row) => row.command === "chat.new")?.conflicts).toEqual(["Terminal: Toggle"]);
    expect(
      buildKeybindingRows(bindings.slice(1))
        .filter((row) => row.binding !== null)
        .map((row) => row.id),
    ).toEqual(rows.map((row) => row.id));
  });

  it("marks only bindings shadowed by later unconditional or matching conditions", () => {
    const bindings = compileResolvedKeybindingsConfig([
      { command: "sidebar.toggle", key: "mod+b" },
      { command: "terminal.toggle", key: "meta+b", when: "true" },
      { command: "chat.new", key: "mod+n", when: "terminalFocus" },
      { command: "terminal.new", key: "mod+n", when: "(terminalFocus)" },
      { command: "chat.new", key: "mod+j" },
      { command: "terminal.toggle", key: "mod+j", when: "terminalFocus" },
      { command: "chat.new", key: "mod+k", when: "!terminalFocus" },
      { command: "terminal.toggle", key: "mod+k", when: "terminalFocus" },
      { command: "chat.new", key: "mod+l", when: "terminalFocus" },
      { command: "terminal.toggle", key: "mod+l" },
    ]);
    const rows = buildKeybindingRows(bindings, "MacIntel").filter((row) => row.binding !== null);
    expect(rows.filter((row) => row.previewLabels.length === 0).map((row) => row.binding)).toEqual([
      bindings[8],
      bindings[2],
      bindings[0],
    ]);
    expect(rows.filter((row) => row.previewLabels.length > 0)).toHaveLength(7);
    const sendBindings = compileResolvedKeybindingsConfig([
      { command: "composer.sendAlternate", key: "mod+enter" },
      { command: "chat.new", key: "mod+enter" },
    ]);
    for (const sendShortcut of ["enter", "mod-enter", "mod-enter-multiline"] as const) {
      expect(
        buildKeybindingRows(sendBindings, "MacIntel", sendShortcut).find(
          (row) => row.command === "composer.sendAlternate",
        )?.previewLabels.length === 0,
      ).toBe(sendShortcut === "enter");
    }
    for (const command of ["composer.sendAlternate", "composer.sendBackground"] as const) {
      const binding = compileResolvedKeybindingsConfig([{ command, key: "mod+enter" }]);
      const labels = (mode: "enter" | "mod-enter" | "mod-enter-multiline") =>
        buildKeybindingRows(binding, "Win32", mode).find((row) => row.command === command)
          ?.previewLabels;
      expect(labels("enter")).toEqual(["Ctrl+Enter"]);
      expect(labels("mod-enter")).toEqual(["Ctrl+Shift+Enter"]);
      expect(labels("mod-enter-multiline")).toEqual(["Ctrl+Enter", "Ctrl+Shift+Enter"]);
    }
    const shiftedBindings = compileResolvedKeybindingsConfig([
      { command: "chat.new", key: "mod+shift+enter" },
      { command: "composer.sendAlternate", key: "mod+enter" },
    ]);
    for (const sendShortcut of ["enter", "mod-enter", "mod-enter-multiline"] as const) {
      expect(
        buildKeybindingRows(shiftedBindings, "MacIntel", sendShortcut).find(
          (row) => row.command === "chat.new",
        )?.previewLabels.length === 0,
      ).toBe(sendShortcut === "mod-enter");
    }
    expect(
      buildKeybindingRows(bindings, "Win32").find((row) => row.command === "sidebar.toggle")
        ?.previewLabels.length === 0,
    ).toBe(false);
  });

  it("captures platform-specific mod shortcuts", () => {
    expect(
      keybindingFromKeyboardEvent(
        { key: "K", code: "KeyK", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true },
        "MacIntel",
      ),
    ).toBe("mod+shift+k");
    expect(
      keybindingFromKeyboardEvent(
        { key: "K", code: "KeyK", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true },
        "Win32",
      ),
    ).toBe("mod+shift+k");
  });

  it("captures Insert like the other named keys", () => {
    expect(
      keybindingFromKeyboardEvent(
        {
          key: "Insert",
          code: "Insert",
          metaKey: false,
          ctrlKey: true,
          altKey: false,
          shiftKey: false,
        },
        "Linux x86_64",
        { layoutCharacter: true },
      ),
    ).toBe("mod+insert");
  });

  it("keeps recording after a modifier, a bare dead key or AltGr text input", () => {
    const released = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
    const altGraph = { ...released, getModifierState: (key: string) => key === "AltGraph" };
    for (const { platform, ...pressed } of [
      { ...released, key: "Meta", code: "MetaLeft", metaKey: true, platform: "MacIntel" },
      { ...released, key: "Dead", code: "KeyE", platform: "MacIntel" },
      { ...altGraph, key: "Dead", code: "KeyE", ctrlKey: true, altKey: true, platform: "Win32" },
      { ...altGraph, key: "@", code: "KeyQ", ctrlKey: true, altKey: true, platform: "Win32" },
      { ...altGraph, key: "l", code: "KeyL", platform: "Linux" },
    ]) {
      expect(keybindingFromKeyboardEvent(pressed, platform)).toBeNull();
      expect(keybindingFromKeyboardEvent(pressed, platform, { layoutCharacter: true })).toBeNull();
    }
  });

  it.each([
    ["@", "Digit2", "mod+shift+2"],
    ['"', "Digit2", "mod+shift+2"],
    ["@", "Quote", "mod+shift+'"],
  ])("captures %s at %s by physical key", (key, code, expected) => {
    expect(
      keybindingFromKeyboardEvent(
        {
          key,
          code,
          metaKey: true,
          ctrlKey: false,
          altKey: false,
          shiftKey: true,
        },
        "MacIntel",
      ),
    ).toBe(expected);
  });

  it("records layout punctuation while preserving physical Alt shortcuts; saved bindings still trigger", () => {
    for (const { key, code, metaKey = false, altKey = false, shiftKey, expected, defaultInput } of [
      { key: "#", code: "Backslash", shiftKey: false, expected: "#", defaultInput: "\\" },
      {
        key: "'",
        code: "Backslash",
        shiftKey: true,
        expected: "shift+'",
        defaultInput: "shift+\\",
      },
      {
        key: "¡",
        code: "Digit1",
        altKey: true,
        shiftKey: false,
        expected: "alt+1",
        defaultInput: "alt+1",
      },
      {
        key: "π",
        code: "KeyP",
        altKey: true,
        shiftKey: false,
        expected: "alt+p",
        defaultInput: "alt+p",
      },
      // Dvorak Option+L and AZERTY Option+A: not the US glyph at its US key.
      {
        key: "¬",
        code: "KeyP",
        altKey: true,
        shiftKey: false,
        expected: "alt+¬",
        defaultInput: "alt+¬",
      },
      {
        key: "æ",
        code: "KeyQ",
        altKey: true,
        shiftKey: false,
        expected: "alt+æ",
        defaultInput: "alt+æ",
      },
      // US Mac Option+E is a dead key; without a layout map only event.code names the letter.
      {
        key: "Dead",
        code: "KeyE",
        metaKey: true,
        altKey: true,
        shiftKey: false,
        expected: "mod+alt+e",
        defaultInput: "mod+alt+e",
      },
      // With Cmd held, Safari reports the dead key's spacing accent instead of "Dead".
      {
        key: "´",
        code: "KeyE",
        metaKey: true,
        altKey: true,
        shiftKey: false,
        expected: "mod+alt+e",
        defaultInput: "mod+alt+e",
      },
    ]) {
      const pressed = {
        key,
        code,
        metaKey,
        ctrlKey: false,
        altKey,
        shiftKey,
        // A macOS browser may report Option as AltGraph.
        getModifierState: (modifier: string) => altKey && modifier === "AltGraph",
      };
      expect(keybindingFromKeyboardEvent(pressed, "MacIntel")).toBe(defaultInput);
      const input = keybindingFromKeyboardEvent(pressed, "MacIntel", { layoutCharacter: true });
      expect(input).toBe(expected);
      assert(input);
      const shortcut = parseKeybindingShortcut(input);
      assert(shortcut);
      expect(
        resolveShortcutCommand(pressed, [{ command: "chat.new", shortcut }], {
          platform: "MacIntel",
        }),
      ).toBe("chat.new");
    }
  });

  it("captures Latin layout keys instead of their punctuation position", () => {
    expect(
      keybindingFromKeyboardEvent(
        {
          key: "m",
          code: "Semicolon",
          metaKey: true,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
        },
        "MacIntel",
      ),
    ).toBe("mod+m");
  });

  it("records the physical letter for Cyrillic and Greek layouts, so it works after switching back", () => {
    const record = (key: string, code: string) =>
      keybindingFromKeyboardEvent(
        { key, code, metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
        "Linux x86_64",
        { layoutCharacter: true },
      );
    expect(record("л", "KeyK")).toBe("mod+k");
    expect(record("Л", "KeyK")).toBe("mod+k");
    expect(record("ν", "KeyN")).toBe("mod+n");
    expect(record("ö", "Semicolon")).toBe("mod+ö");
    const shortcut = parseKeybindingShortcut(record("л", "KeyK")!)!;
    const russianCtrlK = {
      key: "л",
      code: "KeyK",
      metaKey: false,
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
    };
    expect(
      resolveShortcutCommand(russianCtrlK, [{ command: "chat.new", shortcut }], {
        platform: "Linux x86_64",
      }),
    ).toBe("chat.new");
  });

  it("records the physical letter for non-Latin Alt shortcuts on Linux and Windows", () => {
    const record = (platform: string) =>
      keybindingFromKeyboardEvent(
        { key: "и", code: "KeyB", metaKey: false, ctrlKey: true, altKey: true, shiftKey: false },
        platform,
        { layoutCharacter: true },
      );
    expect(record("Win32")).toBe("mod+alt+b");
    const recorded = record("Linux x86_64");
    expect(recorded).toBe("mod+alt+b");
    assert(recorded);
    const shortcut = parseKeybindingShortcut(recorded);
    assert(shortcut);
    for (const key of ["b", "и"]) {
      expect(
        resolveShortcutCommand(
          { key, code: "KeyB", metaKey: false, ctrlKey: true, altKey: true, shiftKey: false },
          [{ command: "chat.new", shortcut }],
          { platform: "Linux x86_64" },
        ),
      ).toBe("chat.new");
    }
  });

  it("keeps a literal plus key as its own part", () => {
    expect(shortcutToKeybindingParts(parseKeybindingShortcut("mod++")!)).toEqual(["mod", "+"]);
    expect(shortcutToKeybindingParts(parseKeybindingShortcut("mod+shift++")!)).toEqual([
      "mod",
      "shift",
      "+",
    ]);
  });

  it("serializes shortcuts and when expressions for upserts", () => {
    expect(
      shortcutToKeybindingInput({
        key: " ",
        modKey: true,
        metaKey: false,
        ctrlKey: false,
        altKey: true,
        shiftKey: false,
      }),
    ).toBe("mod+alt+space");

    expect(
      whenAstToExpression({
        type: "and",
        left: { type: "identifier", name: "editorFocus" },
        right: {
          type: "not",
          node: { type: "identifier", name: "terminalFocus" },
        },
      }),
    ).toBe("editorFocus && !terminalFocus");

    expect(parseWhenExpressionDraft("editorFocus && (!terminalFocus || modelPickerOpen)")).toEqual({
      ok: true,
      value: {
        type: "and",
        left: { type: "identifier", name: "editorFocus" },
        right: {
          type: "or",
          left: {
            type: "not",
            node: { type: "identifier", name: "terminalFocus" },
          },
          right: { type: "identifier", name: "modelPickerOpen" },
        },
      },
    });
    for (const [expression, condition] of [
      ["previewOpen && !previewFocus", "previewOpen"],
      ["composerFocus && turnRunning && composerEmpty", "composerEmpty"],
    ] as const) {
      const draft = parseWhenExpressionDraft(expression);
      assert(draft.ok);
      expect(unknownWhenVariables(draft.value)).toEqual([]);
      expect(buildWhenVariableOptions()).toContain(condition);
    }
    expect(parseWhenExpressionDraft("editorFocus &&")).toEqual({
      ok: false,
      message: "Use variables with !, &&, ||, and parentheses.",
    });

    expect(parseWhenExpressionDraft("!(terminalFocus || modelPickerOpen)")).toEqual({
      ok: true,
      value: {
        type: "not",
        node: {
          type: "or",
          left: { type: "identifier", name: "terminalFocus" },
          right: { type: "identifier", name: "modelPickerOpen" },
        },
      },
    });
  });

  it("reports conflicting shortcuts that share an active when context", () => {
    const config = [
      {
        command: "chat.new",
        shortcut: {
          key: "n",
          modKey: true,
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
        },
        whenAst: {
          type: "not",
          node: { type: "identifier", name: "terminalFocus" },
        },
      },
      {
        command: "chat.newLocal",
        shortcut: {
          key: "n",
          modKey: true,
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
        },
        whenAst: {
          type: "not",
          node: { type: "identifier", name: "terminalFocus" },
        },
      },
    ] as const satisfies ResolvedKeybindingsConfig;
    const rows = buildKeybindingRows(config);
    const chatNew = rows.find((row) => row.command === "chat.new");

    expect(chatNew?.conflicts).toEqual(["Chat: New Local"]);
    const disabledRows = buildKeybindingRows([
      config[0],
      { ...config[1], whenAst: { type: "identifier", name: "false" } },
    ]);
    expect(disabledRows.find((row) => row.when === "false")?.previewLabels).toEqual([]);
    expect(disabledRows.flatMap((row) => row.conflicts)).toEqual([]);

    expect(
      keybindingConflictLabels(rows, {
        rowId: chatNew?.id ?? "",
        key: "mod+n",
        when: "",
      }),
    ).toEqual(["Chat: New Local"]);
  });

  it.each([
    { platform: "Linux x86_64", ctrl: ["Chat: New"], meta: [] },
    { platform: "Win32", ctrl: ["Chat: New"], meta: [] },
    { platform: "MacIntel", ctrl: [], meta: ["Chat: New"] },
  ])("resolves mod to the $platform modifier when reporting conflicts", (expected) => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "chat.new", key: "mod+k" },
        { command: "chat.newLocal", key: "ctrl+k" },
        { command: "thread.copyReference", key: "meta+k" },
      ]),
      expected.platform,
    );
    const conflictsFor = (key: string) => rows.find((row) => row.key === key)?.conflicts;

    expect(conflictsFor("ctrl+k")).toEqual(expected.ctrl);
    expect(conflictsFor("meta+k")).toEqual(expected.meta);
    expect(
      keybindingConflictLabels(rows, { rowId: "new", key: "ctrl+k", when: "" }, expected.platform),
    ).toEqual(["Chat: New Local", ...expected.ctrl].toSorted());
  });

  it("treats a true condition like no condition when reporting conflicts", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "chat.new", key: "mod+k", when: "true" },
        { command: "chat.newLocal", key: "mod+k", when: "terminalFocus" },
      ]),
      "Linux x86_64",
    ).filter((row) => row.binding !== null);

    expect(rows.map((row) => row.conflicts)).toEqual([["Chat: New Local"], ["Chat: New"]]);
  });

  it("keeps mod and ctrl shortcuts apart when their when contexts differ", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "chat.new", key: "mod+k", when: "!terminalFocus" },
        { command: "chat.newLocal", key: "ctrl+k", when: "terminalFocus" },
      ]),
      "Linux x86_64",
    ).filter((row) => row.binding !== null);

    expect(rows.map((row) => row.conflicts)).toEqual([[], []]);
  });
});
