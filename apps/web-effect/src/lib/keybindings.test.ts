import { compileResolvedKeybindingsConfig, DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { assert, it } from "@effect/vitest";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import {
  commentSendShortcut,
  findStepFromShortcut,
  DEFAULT_RESOLVED_KEYBINDINGS,
  keybindingsOf,
  resolveHandledCommand,
  richTextFormattingChord,
  shortcutContextForCommand,
  shortcutLabelForCommand,
  terminalYieldsKey,
} from "./keybindings.ts";

const press = (key: string, mods: { meta?: boolean; ctrl?: boolean; shift?: boolean } = {}) => ({
  key,
  meta: mods.meta ?? false,
  ctrl: mods.ctrl ?? false,
  shift: mods.shift ?? false,
  alt: false,
});

it("resolves keys against the server's keymap once it loads, the defaults until then", () => {
  const custom = compileResolvedKeybindingsConfig([
    ...DEFAULT_KEYBINDINGS,
    { key: "ctrl+shift+y", command: "sidebar.toggle" },
  ]);
  const handled = new Set(["sidebar.toggle"]);
  const loading = keybindingsOf(AsyncResult.initial());
  assert.strictEqual(loading, DEFAULT_RESOLVED_KEYBINDINGS);
  assert.isNull(
    resolveHandledCommand(press("y", { ctrl: true, shift: true }), handled, {
      keybindings: loading,
      platform: "Linux",
    }),
  );

  const keybindings = keybindingsOf(AsyncResult.success({ keybindings: custom }));
  assert.strictEqual(
    resolveHandledCommand(press("y", { ctrl: true, shift: true }), handled, {
      keybindings,
      platform: "Linux",
    }),
    "sidebar.toggle",
  );
  assert.match(
    shortcutLabelForCommand("sidebar.toggle", { keybindings, platform: "Linux" }) ?? "",
    /Y/,
  );
});

it("keeps a Shift+İ binding ahead of the dotted-I fallback to Shift+i", () => {
  const input = press("İ", { shift: true });
  const competing = { key: "shift+İ", command: "rightPanel.toggle" } as const;
  const fallback = { key: "shift+i", command: "sidebar.toggle" } as const;
  const handled = new Set(["rightPanel.toggle", "sidebar.toggle"]);
  assert.strictEqual(
    resolveHandledCommand(input, handled, {
      keybindings: compileResolvedKeybindingsConfig([competing, fallback]),
      platform: "Linux",
    }),
    "rightPanel.toggle",
  );
  assert.strictEqual(
    resolveHandledCommand(input, handled, {
      keybindings: compileResolvedKeybindingsConfig([fallback]),
      platform: "Linux",
    }),
    "sidebar.toggle",
  );
});

it("names the platform's own shortcut for sending an inline comment, as apps/web", () => {
  assert.strictEqual(commentSendShortcut("MacIntel"), "⌘ + Enter");
  assert.strictEqual(commentSendShortcut("Win32"), "Ctrl + Enter");
});

it("runs a US Mac Option+letter binding from the physical key, dead keys included", () => {
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+alt+e", command: "sidebar.toggle" },
    { key: "alt+p", command: "rightPanel.toggle" },
  ]);
  const handled = new Set(["sidebar.toggle", "rightPanel.toggle"]);
  const options = { keybindings, platform: "MacIntel" };
  const optionPress = (key: string, code: string, meta = false) => ({
    key,
    code,
    meta,
    ctrl: false,
    shift: false,
    alt: true,
  });
  assert.strictEqual(
    resolveHandledCommand(optionPress("Dead", "KeyE", true), handled, options),
    "sidebar.toggle",
  );
  assert.strictEqual(
    resolveHandledCommand(optionPress("´", "KeyE", true), handled, options),
    "sidebar.toggle",
  );
  assert.strictEqual(
    resolveHandledCommand(optionPress("π", "KeyP"), handled, options),
    "rightPanel.toggle",
  );
});

it("leaves AltGr text to the page instead of running a shortcut off macOS, as apps/web", () => {
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "l", command: "sidebar.toggle" },
    { key: "mod+alt+q", command: "rightPanel.toggle" },
  ]);
  const handled = new Set(["sidebar.toggle", "rightPanel.toggle"]);
  const altGr = { meta: false, shift: false, altGraph: true };
  assert.isNull(
    resolveHandledCommand({ ...altGr, key: "l", code: "KeyL", ctrl: false, alt: false }, handled, {
      keybindings,
      platform: "Linux",
    }),
  );
  assert.isNull(
    resolveHandledCommand({ ...altGr, key: "@", code: "KeyQ", ctrl: true, alt: true }, handled, {
      keybindings,
      platform: "Win32",
    }),
  );
  assert.strictEqual(
    resolveHandledCommand(
      { ...altGr, altGraph: false, key: "q", code: "KeyQ", ctrl: true, alt: true },
      handled,
      { keybindings, platform: "Win32" },
    ),
    "rightPanel.toggle",
  );
});

it("steps a find bar on Mod+G and back on Mod+Shift+G, as apps/web", () => {
  const press = (key: string, mods: { meta?: boolean; ctrl?: boolean; shift?: boolean }) => ({
    key,
    meta: mods.meta ?? false,
    ctrl: mods.ctrl ?? false,
    shift: mods.shift ?? false,
    alt: false,
  });
  assert.strictEqual(findStepFromShortcut(press("g", { meta: true }), "MacIntel"), 1);
  assert.strictEqual(findStepFromShortcut(press("G", { meta: true, shift: true }), "MacIntel"), -1);
  assert.strictEqual(findStepFromShortcut(press("g", { ctrl: true }), "MacIntel"), null);
  assert.strictEqual(findStepFromShortcut(press("g", { ctrl: true }), "Linux x86_64"), 1);
  assert.strictEqual(findStepFromShortcut(press("g", {}), "Linux x86_64"), null);
});

it("labels a context-only binding in the context its own rule requires, as apps/web (#57933)", () => {
  const keybindings = DEFAULT_RESOLVED_KEYBINDINGS;
  const label = (
    command: Parameters<typeof shortcutLabelForCommand>[0],
    platform: string,
    composerRequiresModifier = false,
  ) =>
    shortcutLabelForCommand(command, {
      keybindings,
      platform,
      context: shortcutContextForCommand(command, {
        keybindings,
        platform,
        context: { composerRequiresModifier },
      }),
    });
  assert.isNull(shortcutLabelForCommand("terminal.split", { keybindings, platform: "Linux" }));
  assert.strictEqual(label("terminal.split", "Linux"), "Ctrl+D");
  assert.strictEqual(label("diff.toggle", "Linux"), "Ctrl+D");
  assert.strictEqual(label("terminal.previous", "Linux"), "Ctrl+Alt+[");
  assert.strictEqual(label("terminal.previous", "MacIntel"), "\u21e7\u2318[");
  assert.strictEqual(label("usage.period.month", "MacIntel"), "\u2325\u23183");
  assert.strictEqual(label("composer.sendAlternate", "Linux", true), "Ctrl+Shift+↵");
  // Platform identifiers keep their real values: web never gets the desktop-only jumps.
  assert.isNull(label("thread.jump.1", "Linux"));
});

it("names the composer's mark chords, including Tiptap's uppercase Mod-B and Mod-I, as apps/web (#57880)", () => {
  const press = (key: string, extra: { shift?: boolean; alt?: boolean; code?: string } = {}) =>
    richTextFormattingChord({
      key,
      code: extra.code,
      meta: false,
      ctrl: true,
      alt: extra.alt === true,
      shift: extra.shift === true,
    });
  assert.strictEqual(press("e"), "e");
  assert.strictEqual(press("S", { shift: true }), "shift+s");
  assert.strictEqual(press("B", { shift: true }), "shift+b");
  assert.strictEqual(press("I", { shift: true }), "shift+i");
  assert.strictEqual(press("E", { shift: true }), null);
  assert.strictEqual(press("b", { alt: true }), null);
  // A non-Latin layout still names the key by its physical code.
  assert.strictEqual(press("и", { code: "KeyB" }), "b");
});

it("a focused terminal hands the app only the keys of commands that run there", () => {
  const keybindings = compileResolvedKeybindingsConfig([
    ...DEFAULT_KEYBINDINGS,
    { key: "ctrl+shift+y", command: "usage.open", when: "terminalFocus && !previewFocus" },
  ]);
  const options = {
    keybindings,
    platform: "Linux x86_64",
    context: { terminalFocus: true, terminalOpen: true, previewOpen: true, rightPanelOpen: true },
  };
  const yields = (key: string, shift: boolean) =>
    terminalYieldsKey(press(key, { ctrl: true, shift }), options);
  assert.deepStrictEqual([yields("j", true), yields("y", true)], [true, true]);
  // `!terminalFocus` and `previewFocus` defaults stay with the shell.
  assert.deepStrictEqual([yields("k", false), yields("r", false)], [false, false]);
});
