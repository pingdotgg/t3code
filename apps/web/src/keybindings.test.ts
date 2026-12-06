import { assert, describe, it } from "vite-plus/test";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";

import {
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import {
  formatShortcutLabel,
  isRichTextBoldShortcut,
  isSidebarToggleShortcut,
  isTerminalNewShortcut,
  isTerminalSplitShortcut,
  resolveChatShortcutCommand,
  resolveShortcutCommand,
  shouldShowThreadJumpHintsForModifiers,
  shortcutLabelForCommand,
  terminalNavigationShortcutData,
  type ShortcutEventLike,
} from "./keybindings";
import { resolveRightPanelTabTarget } from "./shortcuts/rightPanelShortcuts";

function event(overrides: Partial<ShortcutEventLike> = {}): ShortcutEventLike {
  return {
    key: "j",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  };
}

describe("terminal word navigation", () => {
  it.each(["Win32"])("leaves Ctrl+Arrow to the terminal encoder on %s", (platform) => {
    for (const key of ["ArrowLeft", "ArrowRight"]) {
      assert.equal(terminalNavigationShortcutData(event({ key, ctrlKey: true }), platform), null);
    }
  });

  it.each(["Win32", "MacIntel"])("preserves Alt+Arrow word navigation on %s", (platform) => {
    assert.equal(
      terminalNavigationShortcutData(event({ key: "ArrowLeft", altKey: true }), platform),
      "\u001bb",
    );
    assert.equal(
      terminalNavigationShortcutData(event({ key: "ArrowRight", altKey: true }), platform),
      "\u001bf",
    );
  });
});

function modShortcut(
  key: string,
  overrides: Partial<Omit<KeybindingShortcut, "key">> = {},
): KeybindingShortcut {
  return {
    key,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    modKey: true,
    ...overrides,
  };
}

function whenIdentifier(name: string): KeybindingWhenNode {
  return { type: "identifier", name };
}

function whenNot(node: KeybindingWhenNode): KeybindingWhenNode {
  return { type: "not", node };
}

function whenAnd(left: KeybindingWhenNode, right: KeybindingWhenNode): KeybindingWhenNode {
  return { type: "and", left, right };
}

interface TestBinding {
  shortcut: KeybindingShortcut;
  command: KeybindingCommand;
  whenAst?: KeybindingWhenNode;
}

function compile(bindings: TestBinding[]): ResolvedKeybindingsConfig {
  return bindings.map((binding) => ({
    command: binding.command,
    shortcut: binding.shortcut,
    ...(binding.whenAst ? { whenAst: binding.whenAst } : {}),
  }));
}

const DEFAULT_BINDINGS = compile([
  { shortcut: modShortcut("b"), command: "sidebar.toggle" },
  { shortcut: modShortcut("j"), command: "terminal.toggle" },
  { shortcut: modShortcut("b", { altKey: true }), command: "rightPanel.toggle" },
  {
    shortcut: modShortcut("d"),
    command: "terminal.split",
    whenAst: whenIdentifier("terminalFocus"),
  },
  {
    shortcut: modShortcut("d", { shiftKey: true }),
    command: "terminal.splitVertical",
    whenAst: whenIdentifier("terminalFocus"),
  },
  {
    shortcut: modShortcut("n"),
    command: "terminal.new",
    whenAst: whenIdentifier("terminalFocus"),
  },
  {
    shortcut: modShortcut("w"),
    command: "terminal.close",
    whenAst: whenIdentifier("terminalFocus"),
  },
  {
    shortcut: modShortcut("w"),
    command: "rightPanel.close",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("d"),
    command: "diff.toggle",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("k"),
    command: "commandPalette.toggle",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("p"),
    command: "filePicker.toggle",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("f", { shiftKey: true }),
    command: "projectSearch.toggle",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("t", { altKey: true, shiftKey: true }),
    command: "themeEditor.toggle",
  },
  {
    shortcut: modShortcut("f"),
    command: "chat.find",
    whenAst: whenAnd(
      whenNot(whenIdentifier("terminalFocus")),
      whenNot(whenIdentifier("previewFocus")),
    ),
  },
  {
    shortcut: modShortcut("m", { shiftKey: true }),
    command: "modelPicker.toggle",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  { shortcut: modShortcut("o", { shiftKey: true }), command: "chat.new" },
  { shortcut: modShortcut("n", { shiftKey: true }), command: "chat.newLocal" },
  { shortcut: modShortcut("o"), command: "editor.openFavorite" },
  { shortcut: modShortcut("[", { shiftKey: true }), command: "thread.previous" },
  { shortcut: modShortcut("]", { shiftKey: true }), command: "thread.next" },
  {
    shortcut: modShortcut("c", { shiftKey: true }),
    command: "thread.copyReference",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  {
    shortcut: modShortcut("s", { shiftKey: true }),
    command: "thread.settle",
    whenAst: whenNot(whenIdentifier("terminalFocus")),
  },
  { shortcut: modShortcut("1"), command: "thread.jump.1" },
  { shortcut: modShortcut("2"), command: "thread.jump.2" },
  { shortcut: modShortcut("3"), command: "thread.jump.3" },
  {
    shortcut: modShortcut("1"),
    command: "modelPicker.jump.1",
    whenAst: whenIdentifier("modelPickerOpen"),
  },
  {
    shortcut: modShortcut("2"),
    command: "modelPicker.jump.2",
    whenAst: whenIdentifier("modelPickerOpen"),
  },
  {
    shortcut: modShortcut("3"),
    command: "modelPicker.jump.3",
    whenAst: whenIdentifier("modelPickerOpen"),
  },
]);

describe("thread undo shortcut", () => {
  it("leaves native undo alone inside text fields and terminals", () => {
    assert.isNull(
      resolveShortcutCommand(event({ key: "z", ctrlKey: true }), DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Win32",
        context: { editableFocus: true },
      }),
    );
    assert.isNull(
      resolveShortcutCommand(event({ key: "z", ctrlKey: true }), DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Win32",
        context: { terminalFocus: true },
      }),
    );
  });
});

describe("split/new/close terminal shortcuts", () => {
  it("supports when expressions", () => {
    const keybindings = compile([
      {
        shortcut: modShortcut("\\"),
        command: "terminal.split",
        whenAst: whenAnd(whenIdentifier("terminalOpen"), whenNot(whenIdentifier("terminalFocus"))),
      },
      {
        shortcut: modShortcut("n", { shiftKey: true }),
        command: "terminal.new",
        whenAst: whenAnd(whenIdentifier("terminalOpen"), whenNot(whenIdentifier("terminalFocus"))),
      },
      { shortcut: modShortcut("j"), command: "terminal.toggle" },
    ]);
    assert.isTrue(
      isTerminalSplitShortcut(event({ key: "\\", ctrlKey: true }), keybindings, {
        platform: "Win32",
        context: { terminalOpen: true, terminalFocus: false },
      }),
    );
    assert.isFalse(
      isTerminalSplitShortcut(event({ key: "\\", ctrlKey: true }), keybindings, {
        platform: "Win32",
        context: { terminalOpen: false, terminalFocus: false },
      }),
    );
    assert.isTrue(
      isTerminalNewShortcut(event({ key: "n", ctrlKey: true, shiftKey: true }), keybindings, {
        platform: "Win32",
        context: { terminalOpen: true, terminalFocus: false },
      }),
    );
  });
});

describe("thread navigation helpers", () => {
  it("keeps default thread jumps off the web so the browser can switch tabs", () => {
    const input = event({ key: "1", metaKey: true });
    assert.isNull(
      resolveShortcutCommand(input, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        context: { isDesktop: false },
      }),
    );
    assert.strictEqual(
      resolveShortcutCommand(input, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        context: { isDesktop: true },
      }),
      "thread.jump.1",
    );
    assert.isFalse(
      shouldShowThreadJumpHintsForModifiers(
        event({ metaKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        {
          platform: "MacIntel",
          context: { isDesktop: false },
        },
      ),
    );
    assert.isTrue(
      shouldShowThreadJumpHintsForModifiers(
        event({ metaKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        {
          platform: "MacIntel",
          context: { isDesktop: true },
        },
      ),
    );
  });
});

describe("model picker navigation helpers", () => {
  it("keeps default model jumps off the web even while the picker is open", () => {
    const input = event({ key: "3", metaKey: true });
    assert.isNull(
      resolveShortcutCommand(input, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        context: { isDesktop: false, modelPickerOpen: true },
      }),
    );
    assert.strictEqual(
      resolveShortcutCommand(input, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        context: { isDesktop: true, modelPickerOpen: true },
      }),
      "modelPicker.jump.3",
    );
    assert.strictEqual(
      resolveShortcutCommand(input, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        context: { isDesktop: true, modelPickerOpen: false },
      }),
      "thread.jump.3",
    );
  });
});

describe("chat/editor shortcuts", () => {
  it("preserves a user-configured thread panel shortcut instead of its default", () => {
    const bindings = mergeWithDefaultKeybindings(
      compile([
        {
          shortcut: modShortcut("b", { altKey: true, shiftKey: true }),
          command: "threadPanel.toggle",
        },
      ]),
    );

    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "b", metaKey: true, altKey: true, shiftKey: true }),
        bindings,
        { platform: "MacIntel" },
      ),
      "threadPanel.toggle",
    );
    assert.isNull(
      resolveShortcutCommand(event({ key: "b", metaKey: true, shiftKey: true }), bindings, {
        platform: "MacIntel",
      }),
    );
  });
});

describe("cross-command precedence", () => {
  it("uses when + order so a later focused rule overrides a global rule", () => {
    const keybindings = compile([
      { shortcut: modShortcut("n"), command: "chat.new" },
      {
        shortcut: modShortcut("n"),
        command: "terminal.new",
        whenAst: whenIdentifier("terminalFocus"),
      },
    ]);

    assert.isTrue(
      isTerminalNewShortcut(event({ key: "n", metaKey: true }), keybindings, {
        platform: "MacIntel",
        context: { terminalFocus: true },
      }),
    );
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "n", metaKey: true }), keybindings, {
        platform: "MacIntel",
        context: { terminalFocus: true },
      }),
      "terminal.new",
    );
    assert.isFalse(
      isTerminalNewShortcut(event({ key: "n", metaKey: true }), keybindings, {
        platform: "MacIntel",
        context: { terminalFocus: false },
      }),
    );
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "n", metaKey: true }), keybindings, {
        platform: "MacIntel",
        context: { terminalFocus: false },
      }),
      "chat.new",
    );
  });
});

describe("resolveChatShortcutCommand", () => {
  it("runs the active environment's script shortcut instead of the primary environment's", () => {
    const primary = compile([{ shortcut: modShortcut("r"), command: "script.setup.run" }]);
    const active = compile([{ shortcut: modShortcut("t"), command: "script.setup.run" }]);

    assert.strictEqual(
      resolveChatShortcutCommand(event({ key: "t", ctrlKey: true }), primary, active, {
        platform: "Linux",
      }),
      "script.setup.run",
    );
    assert.isNull(
      resolveChatShortcutCommand(event({ key: "r", ctrlKey: true }), primary, active, {
        platform: "Linux",
      }),
    );
  });

  it("keeps app shortcuts on the primary environment when the active environment remaps them", () => {
    const primary = compile([{ shortcut: modShortcut("j"), command: "terminal.toggle" }]);
    const active = compile([{ shortcut: modShortcut("t"), command: "terminal.toggle" }]);

    assert.strictEqual(
      resolveChatShortcutCommand(event({ key: "j", ctrlKey: true }), primary, active, {
        platform: "Linux",
      }),
      "terminal.toggle",
    );
    assert.isNull(
      resolveChatShortcutCommand(event({ key: "t", ctrlKey: true }), primary, active, {
        platform: "Linux",
      }),
    );
  });
});

describe("resolveShortcutCommand", () => {
  it("matches punctuation shortcuts by physical key across keyboard layouts", () => {
    const keybindings = compile([
      { shortcut: modShortcut("'", { shiftKey: true }), command: "diff.toggle" },
    ]);

    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "@", code: "Quote", metaKey: true, shiftKey: true }),
        keybindings,
        { platform: "MacIntel" },
      ),
      "diff.toggle",
    );
    assert.isNull(
      resolveShortcutCommand(
        event({ key: '"', code: "Digit2", metaKey: true, shiftKey: true }),
        keybindings,
        { platform: "MacIntel" },
      ),
    );
  });

  it("matches Option-modified letters using the physical key code on macOS", () => {
    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "∫", code: "KeyB", metaKey: true, altKey: true }),
        DEFAULT_BINDINGS,
        { platform: "MacIntel" },
      ),
      "rightPanel.toggle",
    );
  });

  it("matches non-Latin layout letters using the physical key code", () => {
    const keybindings = compile([{ shortcut: modShortcut("d"), command: "diff.toggle" }]);

    assert.strictEqual(
      resolveShortcutCommand(event({ key: "в", code: "KeyD", metaKey: true }), keybindings, {
        platform: "MacIntel",
      }),
      "diff.toggle",
    );
  });

  it("ignores the physical key code when the layout types a different Latin letter", () => {
    const keybindings = compile([{ shortcut: modShortcut("d"), command: "diff.toggle" }]);

    assert.isNull(
      resolveShortcutCommand(event({ key: "a", code: "KeyD", metaKey: true }), keybindings, {
        platform: "MacIntel",
      }),
    );
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "d", code: "KeyL", metaKey: true }), keybindings, {
        platform: "MacIntel",
      }),
      "diff.toggle",
    );
  });
});

describe("isRichTextBoldShortcut", () => {
  it("leaves the chord to the sidebar toggle when no text is selected", () => {
    const modB = event({ key: "b", metaKey: true });
    assert.isFalse(isRichTextBoldShortcut(modB, { isCollapsed: true }));
    assert.isFalse(isRichTextBoldShortcut(modB, null));
  });
});

describe("isSidebarToggleShortcut", () => {
  it("leaves Ctrl+B to a focused terminal, where it is the tmux prefix", () => {
    const ctrlB = event({ key: "b", ctrlKey: true });
    assert.isFalse(
      isSidebarToggleShortcut(ctrlB, DEFAULT_BINDINGS, {
        platform: "Linux",
        context: { terminalFocus: true },
      }),
    );
    assert.isTrue(
      isSidebarToggleShortcut(ctrlB, DEFAULT_BINDINGS, {
        platform: "Linux",
        context: { terminalFocus: false },
      }),
    );
  });

  it("keeps Cmd+B toggling the sidebar from a focused terminal on macOS", () => {
    assert.isTrue(
      isSidebarToggleShortcut(event({ key: "b", metaKey: true }), DEFAULT_BINDINGS, {
        platform: "MacIntel",
        context: { terminalFocus: true },
      }),
    );
  });
});

describe("composer and pull request shortcuts", () => {
  it.each(["MacIntel"])(
    "reserves the alternate send chord for the focused composer on %s",
    (platform) => {
      const modifier = {
        metaKey: platform === "MacIntel",
        ctrlKey: platform !== "MacIntel",
      };
      const shiftedEnter = event({ key: "Enter", shiftKey: true, ...modifier });
      for (const composerRequiresModifier of [false, true]) {
        const context = {
          composerFocus: true,
          turnRunning: true,
          composerRequiresModifier,
        };
        assert.strictEqual(
          resolveShortcutCommand(shiftedEnter, DEFAULT_RESOLVED_KEYBINDINGS, {
            platform,
            context,
          }),
          composerRequiresModifier ? "composer.sendAlternate" : "thread.steerQueuedMessage",
        );
        assert.strictEqual(
          shortcutLabelForCommand(DEFAULT_RESOLVED_KEYBINDINGS, "composer.sendAlternate", {
            platform,
            context,
          }),
          formatShortcutLabel(
            modShortcut("enter", { shiftKey: composerRequiresModifier }),
            platform,
          ),
        );
        assert.strictEqual(
          resolveShortcutCommand(shiftedEnter, DEFAULT_RESOLVED_KEYBINDINGS, {
            platform,
            context: { ...context, composerFocus: false },
          }),
          "thread.steerQueuedMessage",
        );
        assert.strictEqual(
          resolveShortcutCommand(shiftedEnter, DEFAULT_RESOLVED_KEYBINDINGS, {
            platform,
            context: { ...context, turnRunning: false },
          }),
          composerRequiresModifier ? "composer.sendAndNextThread" : "thread.steerQueuedMessage",
        );
      }
    },
  );

  it("binds Ctrl+Enter to send the first queued message without hijacking other inputs", () => {
    const ctrlEnter = event({ key: "Enter", ctrlKey: true });
    const resolve = (platform: string, context: Record<string, boolean>) =>
      resolveShortcutCommand(ctrlEnter, DEFAULT_RESOLVED_KEYBINDINGS, { platform, context });

    assert.strictEqual(
      resolve("MacIntel", { composerFocus: true, editableFocus: true, composerEmpty: false }),
      "thread.steerQueuedMessage",
    );
    assert.isNull(resolve("MacIntel", { terminalFocus: true, composerEmpty: true }));
    for (const platform of ["MacIntel", "Win32", "Linux"]) {
      assert.isNull(resolve(platform, { editableFocus: true, composerFocus: false }));
    }
    for (const platform of ["Win32", "Linux"]) {
      assert.strictEqual(resolve(platform, { turnRunning: true }), "thread.steerQueuedMessage");
      assert.strictEqual(
        resolve(platform, {
          composerFocus: true,
          editableFocus: true,
          composerEmpty: true,
          turnRunning: true,
        }),
        "thread.steerQueuedMessage",
      );
      assert.strictEqual(
        resolve(platform, {
          composerFocus: true,
          editableFocus: true,
          composerEmpty: false,
          turnRunning: true,
        }),
        "composer.sendAlternate",
      );
      assert.strictEqual(
        resolve(platform, {
          composerFocus: true,
          editableFocus: true,
          composerEmpty: true,
          turnRunning: false,
        }),
        "thread.steerQueuedMessage",
      );
      assert.strictEqual(
        resolve(platform, {
          composerFocus: true,
          editableFocus: true,
          composerEmpty: false,
          turnRunning: false,
        }),
        "composer.sendAndNextThread",
      );
    }
  });

  const altEffortBindings = compileResolvedKeybindingsConfig([
    { key: "mod+alt+e", command: "composer.effort", when: "!terminalFocus" },
  ]);

  it("leaves AltGr text entry alone with a custom Alt binding", () => {
    for (const platform of ["Win32", "Linux"]) {
      const input = event({
        key: "€",
        code: "KeyE",
        ctrlKey: true,
        altKey: true,
        getModifierState: (key) => key === "AltGraph",
      });
      assert.isNull(resolveShortcutCommand(input, altEffortBindings, { platform }));
      assert.strictEqual(
        resolveShortcutCommand({ ...input, getModifierState: () => false }, altEffortBindings, {
          platform,
        }),
        "composer.effort",
      );
    }
  });
});

describe("right panel tab switching shortcuts", () => {
  it("matches normal browser tab shortcuts while previewFocus is active", () => {
    for (const platform of ["MacIntel", "Win32", "Linux"]) {
      const mac = platform === "MacIntel";
      const previewCtx = {
        previewFocus: true,
        terminalFocus: false,
        isDesktop: true,
        isWeb: false,
      };

      assert.strictEqual(
        resolveShortcutCommand(
          event({ key: "Tab", code: "Tab", ctrlKey: true }),
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform, context: previewCtx },
        ),
        "rightPanel.next",
      );
      assert.strictEqual(
        resolveShortcutCommand(
          event({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true }),
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform, context: previewCtx },
        ),
        "rightPanel.previous",
      );
      assert.strictEqual(
        resolveShortcutCommand(
          event({ key: "PageDown", code: "PageDown", ctrlKey: true }),
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform, context: previewCtx },
        ),
        "rightPanel.next",
      );
      assert.strictEqual(
        resolveShortcutCommand(
          event({ key: "PageUp", code: "PageUp", ctrlKey: true }),
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform, context: previewCtx },
        ),
        "rightPanel.previous",
      );
      assert.isNull(
        resolveShortcutCommand(
          event({ key: "Tab", code: "Tab", ctrlKey: true }),
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform, context: { ...previewCtx, previewFocus: false } },
        ),
      );
      assert.isNull(
        resolveShortcutCommand(
          event({ key: "Tab", code: "Tab", ctrlKey: true }),
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform, context: { ...previewCtx, terminalFocus: true } },
        ),
      );

      const jump2 = event({ key: "2", code: "Digit2", metaKey: mac, ctrlKey: !mac });
      assert.strictEqual(
        resolveShortcutCommand(jump2, DEFAULT_RESOLVED_KEYBINDINGS, {
          platform,
          context: previewCtx,
        }),
        "rightPanel.jump.2",
      );
      assert.strictEqual(
        resolveShortcutCommand(jump2, DEFAULT_RESOLVED_KEYBINDINGS, {
          platform,
          context: { ...previewCtx, previewFocus: false },
        }),
        "thread.jump.2",
      );
      assert.strictEqual(
        resolveShortcutCommand(jump2, DEFAULT_RESOLVED_KEYBINDINGS, {
          platform,
          context: { ...previewCtx, modelPickerOpen: true },
        }),
        "modelPicker.jump.2",
      );
      assert.isNull(
        resolveShortcutCommand(jump2, DEFAULT_RESOLVED_KEYBINDINGS, {
          platform,
          context: { ...previewCtx, isDesktop: false, isWeb: true },
        }),
      );
    }

    const macPreview = { previewFocus: true, terminalFocus: false, isDesktop: true, isWeb: false };
    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "}", code: "BracketRight", metaKey: true, shiftKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "MacIntel", context: macPreview },
      ),
      "rightPanel.next",
    );
    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "{", code: "BracketLeft", metaKey: true, shiftKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "MacIntel", context: macPreview },
      ),
      "rightPanel.previous",
    );
    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "ArrowRight", code: "ArrowRight", metaKey: true, altKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "MacIntel", context: macPreview },
      ),
      "rightPanel.next",
    );
    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "ArrowLeft", code: "ArrowLeft", metaKey: true, altKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "MacIntel", context: macPreview },
      ),
      "rightPanel.previous",
    );
    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "}", code: "BracketRight", metaKey: true, shiftKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "MacIntel", context: { ...macPreview, terminalFocus: true } },
      ),
      "terminal.next",
    );
    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "}", code: "BracketRight", metaKey: true, shiftKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "MacIntel", context: { ...macPreview, previewFocus: false } },
      ),
      "thread.next",
    );
  });

  it("keeps panel tab shortcuts active in side chats while preserving terminal exclusion", () => {
    for (const platform of ["MacIntel", "Win32", "Linux"]) {
      const mac = platform === "MacIntel";
      const sideChatInPanel = {
        previewFocus: false,
        rightPanelFocus: true,
        terminalFocus: false,
        isDesktop: true,
        isWeb: false,
      };
      assert.strictEqual(
        resolveShortcutCommand(
          event({ key: "Tab", code: "Tab", ctrlKey: true }),
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform, context: sideChatInPanel },
        ),
        "rightPanel.next",
      );
      assert.strictEqual(
        resolveShortcutCommand(
          event({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true }),
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform, context: sideChatInPanel },
        ),
        "rightPanel.previous",
      );
      assert.strictEqual(
        resolveShortcutCommand(
          event({ key: "2", code: "Digit2", metaKey: mac, ctrlKey: !mac }),
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform, context: sideChatInPanel },
        ),
        "rightPanel.jump.2",
      );
      assert.strictEqual(
        resolveShortcutCommand(
          event({ key: "f", code: "KeyF", metaKey: mac, ctrlKey: !mac }),
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform, context: sideChatInPanel },
        ),
        "chat.find",
      );
      assert.isNull(
        resolveShortcutCommand(
          event({ key: "Tab", code: "Tab", ctrlKey: true }),
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform, context: { ...sideChatInPanel, terminalFocus: true } },
        ),
      );
    }

    const macSideChat = {
      previewFocus: false,
      rightPanelFocus: true,
      terminalFocus: false,
      isDesktop: true,
      isWeb: false,
    };
    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "}", code: "BracketRight", metaKey: true, shiftKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "MacIntel", context: macSideChat },
      ),
      "rightPanel.next",
    );
    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "{", code: "BracketLeft", metaKey: true, shiftKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "MacIntel", context: macSideChat },
      ),
      "rightPanel.previous",
    );
    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "}", code: "BracketRight", metaKey: true, shiftKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "MacIntel", context: { ...macSideChat, terminalFocus: true } },
      ),
      "terminal.next",
    );
  });

  it("cycles with wraparound and jumps 1-8 or 9 for last tab", () => {
    const tabs = [{ id: "browser:a" }, { id: "browser:b" }, { id: "browser:c" }];
    assert.strictEqual(
      resolveRightPanelTabTarget(tabs, "browser:a", "rightPanel.next")?.id,
      "browser:b",
    );
    assert.strictEqual(
      resolveRightPanelTabTarget(tabs, "browser:c", "rightPanel.next")?.id,
      "browser:a",
    );
    assert.strictEqual(
      resolveRightPanelTabTarget(tabs, "browser:a", "rightPanel.previous")?.id,
      "browser:c",
    );
    assert.strictEqual(
      resolveRightPanelTabTarget(tabs, "browser:a", "rightPanel.jump.2")?.id,
      "browser:b",
    );
    assert.strictEqual(
      resolveRightPanelTabTarget(tabs, "browser:a", "rightPanel.jump.9")?.id,
      "browser:c",
    );
    assert.isNull(resolveRightPanelTabTarget(tabs, "browser:a", "rightPanel.jump.1"));
    assert.isNull(resolveRightPanelTabTarget(tabs, "browser:a", "rightPanel.jump.5"));
    assert.isNull(resolveRightPanelTabTarget([tabs[0]!], "browser:a", "rightPanel.next"));
  });
});
