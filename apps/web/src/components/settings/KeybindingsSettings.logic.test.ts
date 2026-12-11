import { assert, describe, expect, it } from "vite-plus/test";
import { type ResolvedKeybindingsConfig } from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
  parseKeybindingShortcut,
} from "@t3tools/shared/keybindings";
import { resolveShortcutCommand } from "../../keybindings";
import { type MessageResolver } from "../../i18n/messages";

import {
  buildKeybindingRows,
  buildWhenVariableOptions,
  filterKeybindingRows,
  keybindingConflictLabels,
  keybindingFromKeyboardEvent,
  keybindingRowShortcutLabel,
  parseWhenExpressionDraft,
  shortcutToKeybindingInput,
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

  it("finds an accented label from an unaccented or decomposed query", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([{ command: "chat.new", key: "mod+shift+o" }]),
      "Linux x86_64",
    );
<<<<<<< HEAD
    const german = { Custom: "Benutzerdefiniert", Project: "Projekt" };
    const resolve = ((message: string) => {
      const source = decodeOptions(message)?.$_source ?? message;
      return german[source as keyof typeof german] ?? source;
    }) as MessageResolver;
    const search = (query: string) =>
      filterKeybindingRows(rows, query, resolve, "Linux x86_64").map((row) => row.command);
    expect(search("Benutzerdefiniert")).toEqual(["chat.new"]);
    expect(search("projekt")).toEqual(["script.build.run"]);
    expect(search("Custom")).toEqual(["chat.new"]);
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

  it("binds note capture to alt+n outside the terminal, and no other command to that key", () => {
    const rows = buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS).filter(
      (row) => row.key === "alt+n" || row.command === "notes.capture",
    );
    expect(rows.map(({ command, key, when }) => ({ command, key, when }))).toEqual([
      { command: "notes.capture", key: "alt+n", when: "!terminalFocus" },
    ]);
    expect(commandLabel("notes.capture")).toBe("Notes: Capture");
  });

  it.each([
    { name: "fresh config", rules: [] },
    { name: "existing config", rules: [{ key: "ctrl+g", command: "board.open" as const }] },
  ])("lists the default attach-note binding for a $name", ({ rules }) => {
    const bindings = mergeWithDefaultKeybindings(compileResolvedKeybindingsConfig(rules));
    const rows = buildKeybindingRows(bindings, "MacIntel").filter(
      (row) => row.key === "alt+shift+n" || row.command === "composer.attachNote",
    );
    expect(rows.map(({ command, key, when }) => ({ command, key, when }))).toEqual([
      { command: "composer.attachNote", key: "alt+shift+n", when: "!terminalFocus" },
    ]);
    expect(commandLabel("composer.attachNote")).toBe("Composer: Attach note");
  });

  it.each([
    { terminalFocus: false, expected: "composer.attachNote" },
    { terminalFocus: true, expected: null },
  ])(
    "dispatches Option+Shift+N with terminalFocus $terminalFocus",
    ({ terminalFocus, expected }) => {
      expect(
        resolveShortcutCommand(
          { key: "˜", code: "KeyN", altKey: true, shiftKey: true, metaKey: false, ctrlKey: false },
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform: "MacIntel", context: { terminalFocus } },
        ),
      ).toBe(expected);
    },
  );

  it("lists a customized attach-note shortcut in place of the default", () => {
    const bindings = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "alt+shift+j", command: "composer.attachNote", when: "!terminalFocus" },
      ]),
    );
    const rows = buildKeybindingRows(bindings).filter(
      (row) => row.key === "alt+shift+n" || row.command === "composer.attachNote",
    );
    expect(rows.map(({ command, key, when, source }) => ({ command, key, when, source }))).toEqual([
      {
        command: "composer.attachNote",
        key: "alt+shift+j",
        when: "!terminalFocus",
        source: "Custom",
      },
    ]);
  });

  it.each([
    { context: { terminalFocus: false }, expected: "notes.capture" },
    { context: {}, expected: "notes.capture" },
    { context: { terminalFocus: true }, expected: null },
  ])("dispatches Option+N with context $context to $expected", ({ context, expected }) => {
    expect(
      resolveShortcutCommand(
        {
          key: "Dead",
          code: "KeyN",
          altKey: true,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
        },
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "MacIntel", context },
      ),
    ).toBe(expected);
  });

  it("lists Board: Open as a default row bound to mod+alt+g", () => {
    const row = buildKeybindingRows(
      mergeWithDefaultKeybindings(compileResolvedKeybindingsConfig([])),
      "Linux x86_64",
    ).find((candidate) => candidate.command === "board.open");
    expect(commandLabel("board.open")).toBe("Board: Open");
    expect(row).toMatchObject({
      key: "mod+alt+g",
      when: "!terminalFocus",
      source: "Default",
      isUnassigned: false,
    });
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
    expect(rows.find((row) => row.command === "chat.new")?.conflicts).toEqual(["Terminal: Toggle"]);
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
||||||| 163c174803
    const german = { Custom: "Benutzerdefiniert", Project: "Projekt" };
    const resolve = ((message: string) => {
      const source = decodeOptions(message)?.$_source ?? message;
      return german[source as keyof typeof german] ?? source;
    }) as MessageResolver;
    const search = (query: string) =>
      filterKeybindingRows(rows, query, resolve, "Linux x86_64").map((row) => row.command);
    expect(search("Benutzerdefiniert")).toEqual(["chat.new"]);
    expect(search("projekt")).toEqual(["script.build.run"]);
    expect(search("Custom")).toEqual(["chat.new"]);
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
    expect(rows.find((row) => row.command === "chat.new")?.conflicts).toEqual(["Terminal: Toggle"]);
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
=======
    const french = (() => "Créer une discussion") as MessageResolver;
    for (const query of ["creer", "Cre\u0301er"]) {
>>>>>>> 48308f146c
      expect(
        filterKeybindingRows(rows, query, french, "Linux x86_64").map((row) => row.command),
      ).toEqual(["chat.new"]);
    }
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

  it.each([["@", "Digit2", "mod+shift+2"]])(
    "captures %s at %s by physical key",
    (key, code, expected) => {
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
    },
  );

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

    expect(rows[0]?.conflicts).toEqual(["Chat: New Local"]);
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
    ).toEqual(["Chat: New Local"]);
  });
});

describe("keybindingRowShortcutLabel", () => {
  const labelFor = (
    rules: Parameters<typeof compileResolvedKeybindingsConfig>[0],
    platform: string,
    pick: (row: ReturnType<typeof buildKeybindingRows>[number]) => boolean,
  ) => {
    const rows = buildKeybindingRows(
      mergeWithDefaultKeybindings(compileResolvedKeybindingsConfig(rules)),
      platform,
    );
    const row = rows.find(pick);
    assert(row);
    return keybindingRowShortcutLabel(row, platform);
  };
  const nextWaiting = (row: { command: string }) => row.command === "thread.nextWaiting";

  it.each([
    {
      name: "next waiting on Linux",
      platform: "Linux",
      pick: nextWaiting,
      expected: "Ctrl+Space, A",
    },
    {
      name: "next waiting on macOS",
      platform: "MacIntel",
      pick: nextWaiting,
      expected: "⌃Space, A",
    },
    {
      name: "new chat after the prefix",
      platform: "Linux",
      pick: (row: { command: string; key: string }) =>
        row.command === "chat.new" && row.key === "c",
      expected: "Ctrl+Space, C",
    },
    {
      name: "new chat without the prefix",
      platform: "Linux",
      pick: (row: { command: string; key: string }) =>
        row.command === "chat.new" && row.key === "mod+n",
      expected: "Ctrl+N",
    },
    {
      name: "the prefix itself",
      platform: "Linux",
      pick: (row: { command: string }) => row.command === "prefix.start",
      expected: "Ctrl+Space",
    },
  ])("reads $name as $expected", ({ platform, pick, expected }) => {
    expect(labelFor([], platform, pick)).toBe(expected);
  });

  it("keeps prefixShortcut null on rows that do not need the prefix", () => {
    const rows = buildKeybindingRows(mergeWithDefaultKeybindings([]), "Linux");
    const plain = rows.find((row) => row.command === "chat.new" && row.key === "mod+n");
    const prefixed = rows.find((row) => row.command === "thread.nextWaiting");
    expect(plain?.prefixShortcut).toBeNull();
    expect(prefixed?.prefixShortcut).toMatchObject({ key: " ", ctrlKey: true });
  });

  it("relabels every prefix row when the prefix is rebound, leaving the rules alone", () => {
    const rules = [{ command: "prefix.start" as const, key: "ctrl+b" }];
    expect(labelFor(rules, "Linux", nextWaiting)).toBe("Ctrl+B, A");
    expect(labelFor(rules, "Linux", (row) => row.command === "chat.new" && row.key === "c")).toBe(
      "Ctrl+B, C",
    );
    const rows = buildKeybindingRows(
      mergeWithDefaultKeybindings(compileResolvedKeybindingsConfig(rules)),
      "Linux",
    );
    expect(rows.find(nextWaiting)?.key).toBe("a");
    expect(rows.find(nextWaiting)?.when).toBe("prefixActive");
  });

  it("shows the bare key when the prefix is unassigned", () => {
    expect(
      labelFor(
        [{ command: "prefix.start", key: "ctrl+space", when: "false" }],
        "Linux",
        nextWaiting,
      ),
    ).toBe("A");
  });

  it("shows the bare key when no prefix rule exists", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "thread.nextWaiting", key: "a", when: "prefixActive" },
      ]),
      "Linux",
    );
    const row = rows.find(nextWaiting);
    assert(row);
    expect(keybindingRowShortcutLabel(row, "Linux")).toBe("A");
    expect(row.when).toBe("prefixActive");
  });

  it.each([
    { when: "prefixActive && terminalFocus", expected: "Ctrl+Space, X" },
    { when: "terminalFocus && prefixActive", expected: "Ctrl+Space, X" },
    { when: "(terminalFocus && prefixActive) && isDesktop", expected: "Ctrl+Space, X" },
    { when: "!prefixActive", expected: "X" },
    { when: "!prefixActive && terminalFocus", expected: "X" },
    { when: "prefixActive || terminalFocus", expected: "X" },
    { when: "terminalFocus", expected: "X" },
  ])("labels a rule with condition `$when` as $expected", ({ when, expected }) => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "prefix.start", key: "ctrl+space" },
        { command: "chat.newLocal", key: "x", when },
      ]),
      "Linux",
    );
    const row = rows.find((candidate) => candidate.command === "chat.newLocal");
    assert(row);
    expect(keybindingRowShortcutLabel(row, "Linux")).toBe(expected);
  });

  it("reads an unassigned row as Unassigned even when it carries a prefix", () => {
    const rows = buildKeybindingRows(mergeWithDefaultKeybindings([]), "Linux");
    const row = rows.find(nextWaiting);
    assert(row);
    expect(keybindingRowShortcutLabel({ ...row, isUnassigned: true }, "Linux")).toBe("Unassigned");
  });
});

describe("pair seat shortcuts", () => {
  it("lists Pair: Previous seat and Pair: Next seat under Threads", () => {
    const rows = buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS, "Linux x86_64")
      .filter((row) => row.command.startsWith("seat."))
      .toSorted((left, right) => left.command.localeCompare(right.command));
    expect(rows.map(({ command, key, when }) => ({ command, key, when }))).toEqual([
      { command: "seat.next", key: "mod+alt+]", when: "!terminalFocus" },
      { command: "seat.previous", key: "mod+alt+[", when: "!terminalFocus" },
    ]);
    expect(commandLabel("seat.previous")).toBe("Pair: Previous seat");
    expect(commandLabel("seat.next")).toBe("Pair: Next seat");
    expect(groupKeybindingRows(rows).map((group) => group.id)).toEqual(["threads"]);
  });

  const bracket = (key: "[" | "]") => ({
    key,
    code: key === "[" ? "BracketLeft" : "BracketRight",
    shiftKey: false,
  });

  it.each([
    { key: "[", terminalFocus: false, expected: "seat.previous" },
    { key: "]", terminalFocus: false, expected: "seat.next" },
    { key: "[", terminalFocus: true, expected: "terminal.previous" },
    { key: "]", terminalFocus: true, expected: "terminal.next" },
  ] as const)(
    "sends Ctrl+Alt+$key on Linux with terminalFocus $terminalFocus to $expected",
    ({ key, terminalFocus, expected }) => {
      expect(
        resolveShortcutCommand(
          { ...bracket(key), ctrlKey: true, altKey: true, metaKey: false },
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform: "Linux x86_64", context: { terminalFocus } },
        ),
      ).toBe(expected);
    },
  );

  it.each([
    { key: "[", typed: "“", terminalFocus: false, expected: "seat.previous" },
    { key: "]", typed: "‘", terminalFocus: false, expected: "seat.next" },
    { key: "]", typed: "‘", terminalFocus: true, expected: null },
  ] as const)(
    "sends Command+Option+$key on a Mac with terminalFocus $terminalFocus to $expected",
    ({ key, typed, terminalFocus, expected }) => {
      expect(
        resolveShortcutCommand(
          { ...bracket(key), key: typed, metaKey: true, altKey: true, ctrlKey: false },
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform: "MacIntel", context: { terminalFocus } },
        ),
      ).toBe(expected);
    },
  );

  it("does not cycle seats on Ctrl+[ without Alt or on Ctrl+Alt+Shift+[", () => {
    const commands = [
      { ...bracket("["), ctrlKey: true, altKey: false, metaKey: false },
      { ...bracket("["), ctrlKey: true, altKey: true, metaKey: false, shiftKey: true },
    ].map((event) =>
      resolveShortcutCommand(event, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Linux x86_64",
        context: { terminalFocus: false },
      }),
    );
    expect(commands).not.toContain("seat.previous");
  });
});
