import { assert, describe, expect, it } from "vite-plus/test";
import { STATIC_KEYBINDING_COMMANDS, type ResolvedKeybindingsConfig } from "@t3tools/contracts";
import {
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
  parseKeybindingShortcut,
} from "@t3tools/shared/keybindings";

import { mFallback, type Msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { trackKeyboardLayout } from "../../keyboardLayout";
import { resolveShortcutCommand } from "../../keybindings";

import {
  buildKeybindingRows,
  buildWhenVariableOptions,
  commandLabel,
  commandMatchesQuery,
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

  it("finds a shortcut by its translated source badge", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "chat.new", key: "mod+alt+n" },
        { command: "script.build.run", key: "mod+alt+b" },
      ]),
      "Linux x86_64",
    );
    const german = { Custom: "Benutzerdefiniert", Project: "Projekt" };
    const resolve = ((message: string | Msg) => {
      const source = mFallback(message);
      return german[source as keyof typeof german] ?? source;
    }) as MessageResolver;
    const search = (query: string) =>
      filterKeybindingRows(rows, query, resolve, "Linux x86_64").map((row) => row.command);
    expect(search("Benutzerdefiniert")).toEqual(["chat.new"]);
    expect(search("projekt")).toEqual(["script.build.run"]);
    expect(search("Custom")).toEqual(["chat.new"]);
  });

  it("matches command labels and source badges typed with decomposed accents", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "sidebar.toggle", key: "mod+b" },
        { command: "chat.new", key: "mod+alt+n" },
      ]),
      "Linux x86_64",
    );
    const french = {
      "Toggle sidebar": "Barre latérale : afficher/masquer",
      Custom: "Personnalisé",
    };
    const resolve = ((message: string | Msg) => {
      const source = mFallback(message);
      return french[source as keyof typeof french] ?? source;
    }) as MessageResolver;
    const search = (query: string) =>
      filterKeybindingRows(rows, query, resolve, "Linux x86_64").map((row) => row.command);
    expect(search("late\u0301rale")).toEqual(["sidebar.toggle"]);
    expect(search("personnalise\u0301")).toEqual(["chat.new"]);
    expect(commandMatchesQuery("sidebar.toggle", "late\u0301rale", resolve)).toBe(true);
  });

  it("lists back and forward under Navigation", () => {
    const groups = groupKeybindingRows(
      buildKeybindingRows(
        compileResolvedKeybindingsConfig([
          { command: "navigation.back", key: "mod+[" },
          { command: "navigation.forward", key: "mod+]" },
        ]),
        "MacIntel",
      ),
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
    const rows = buildKeybindingRows(bindings);
    expect(rows.map(({ command, key, when }) => ({ command, key, when }))).toEqual([
      { command: "chat.new", key: "mod+esc", when: "terminalFocus" },
      { command: "terminal.toggle", key: "mod+esc", when: "terminalFocus" },
      { command: "terminal.toggle", key: "mod+esc", when: "!terminalFocus" },
      { command: "terminal.toggle", key: "mod+j", when: "terminalFocus" },
    ]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(4);
    expect(rows.find((row) => row.command === "chat.new")?.conflicts).toEqual(["Toggle terminal"]);
    expect(buildKeybindingRows(bindings.slice(1)).map((row) => row.id)).toEqual(
      rows.map((row) => row.id),
    );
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
    const rows = buildKeybindingRows(bindings, "MacIntel");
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
        buildKeybindingRows(binding, "Win32", mode)[0]?.previewLabels;
      const shortcuts = (mode: "enter" | "mod-enter" | "mod-enter-multiline") =>
        buildKeybindingRows(binding, "Win32", mode)[0]?.previewShortcuts.map(
          shortcutToKeybindingParts,
        );
      expect(labels("enter")).toEqual(["Ctrl+Enter"]);
      expect(labels("mod-enter")).toEqual(["Ctrl+Shift+Enter"]);
      expect(labels("mod-enter-multiline")).toEqual(["Ctrl+Enter", "Ctrl+Shift+Enter"]);
      expect(shortcuts("enter")).toEqual([["mod", "enter"]]);
      expect(shortcuts("mod-enter")).toEqual([["mod", "shift", "enter"]]);
      expect(shortcuts("mod-enter-multiline")).toEqual([
        ["mod", "enter"],
        ["mod", "shift", "enter"],
      ]);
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

  it("waits for a key when only a modifier is pressed", () => {
    expect(
      keybindingFromKeyboardEvent(
        {
          key: "Meta",
          code: "MetaLeft",
          metaKey: true,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
        },
        "MacIntel",
      ),
    ).toBeNull();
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
    for (const { key, code, altKey = false, shiftKey, expected, defaultInput } of [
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
    ]) {
      const pressed = {
        key,
        code,
        metaKey: false,
        ctrlKey: false,
        altKey,
        shiftKey,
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

  it("records a letter key that types a symbol apart from the symbol's own key", async () => {
    const layoutMap = Promise.resolve(
      new Map([
        ["KeyH", "."],
        ["Period", "."],
        ["KeyW", ","],
        ["Comma", "w"],
      ]),
    );
    const stop = trackKeyboardLayout({ getLayoutMap: () => layoutMap });
    await layoutMap;
    const record = (key: string, code: string) =>
      keybindingFromKeyboardEvent(
        { key, code, metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
        "Linux x86_64",
        { layoutCharacter: true },
      );
    try {
      expect(record(".", "KeyH")).toBe("mod+h");
      expect(record(".", "Period")).toBe("mod+.");
      expect(record(",", "KeyW")).toBe("mod+,");
    } finally {
      stop();
    }
  });

  it("keeps a literal plus key as its own part", () => {
    expect(shortcutToKeybindingParts(parseKeybindingShortcut("mod++")!)).toEqual(["mod", "+"]);
    expect(shortcutToKeybindingParts(parseKeybindingShortcut("mod+shift++")!)).toEqual([
      "mod",
      "shift",
      "+",
    ]);
    expect(
      buildKeybindingRows(
        compileResolvedKeybindingsConfig([{ command: "preview.zoomIn", key: "mod++" }]),
      )[0]?.previewShortcuts.map(shortcutToKeybindingParts),
    ).toEqual([["mod", "+"]]);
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
    const rows = buildKeybindingRows([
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
    ] satisfies ResolvedKeybindingsConfig);

    expect(rows[0]?.conflicts).toEqual(["New local thread"]);
    const disabledRows = buildKeybindingRows([
      rows[0]!.binding,
      { ...rows[1]!.binding, whenAst: { type: "identifier", name: "false" } },
    ]);
    expect(disabledRows.find((row) => row.when === "false")?.previewLabels).toEqual([]);
    expect(disabledRows.map((row) => row.conflicts)).toEqual([[], []]);
    expect(
      keybindingConflictLabels(rows, {
        rowId: rows[0]?.id ?? "",
        key: "mod+n",
        when: "",
      }),
    ).toEqual(["New local thread"]);
  });

  it.each([
    { platform: "Linux x86_64", ctrl: ["New thread"], meta: [] },
    { platform: "Win32", ctrl: ["New thread"], meta: [] },
    { platform: "MacIntel", ctrl: [], meta: ["New thread"] },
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
    ).toEqual(["New local thread", ...expected.ctrl].toSorted());
  });

  it.each([
    {
      platform: "MacIntel",
      visible: ["", "!isMac || terminalFocus", "isMac", "isMac && isDesktop"],
    },
    { platform: "Linux x86_64", visible: ["", "!isMac", "!isMac || terminalFocus"] },
  ])("lists only the $platform platform variants", ({ platform, visible }) => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "layout.focusDown", key: "mod+alt+arrowdown", when: "isMac" },
        { command: "layout.focusDown", key: "alt+shift+arrowdown", when: "!isMac" },
        { command: "layout.focusDown", key: "mod+alt+j", when: "isMac && isDesktop" },
        { command: "layout.focusDown", key: "ctrl+j", when: "!isMac || terminalFocus" },
        { command: "layout.focusDown", key: "f9" },
      ]),
      platform,
    );

    expect(rows.map((row) => row.when).toSorted()).toEqual(visible);
  });

  it("treats a true condition like no condition when reporting conflicts", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "chat.new", key: "mod+k", when: "true" },
        { command: "chat.newLocal", key: "mod+k", when: "terminalFocus" },
      ]),
      "Linux x86_64",
    );

    expect(rows.map((row) => row.conflicts)).toEqual([["New local thread"], ["New thread"]]);
  });

  it("keeps mod and ctrl shortcuts apart when their when contexts differ", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "chat.new", key: "mod+k", when: "!terminalFocus" },
        { command: "chat.newLocal", key: "ctrl+k", when: "terminalFocus" },
      ]),
      "Linux x86_64",
    );

    expect(rows.map((row) => row.conflicts)).toEqual([[], []]);
  });
});
