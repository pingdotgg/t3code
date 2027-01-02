import {
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
  parseKeybindingShortcut,
} from "@t3tools/shared/keybindings";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { loadLocale, messagesFor } from "../../i18n/messages.ts";
import {
  buildKeybindingRows,
  commandMatchesQuery,
  filterKeybindingRows,
  groupKeybindingRows,
  keybindingCommandShortcuts,
  keybindingFromKeyPress,
  shortcutKeyCaps,
} from "./CoreKeybindingsLogic.ts";

const MAC = "MacIntel";
const rows = buildKeybindingRows(mergeWithDefaultKeybindings([]), MAC);

const caps = (key: string, platform = MAC) => {
  const shortcut = parseKeybindingShortcut(key);
  assert.isNotNull(shortcut);
  return shortcut === null ? [] : shortcutKeyCaps(shortcut, platform);
};

describe("keybinding rows match apps/web", () => {
  it("draws key caps in the platform's modifier order with readable key names", () => {
    assert.deepStrictEqual(caps("mod+shift+f"), ["⇧", "⌘", "F"]);
    assert.deepStrictEqual(caps("mod+alt+arrowup"), ["⌥", "⌘", "Up"]);
    assert.deepStrictEqual(caps("mod+shift+enter"), ["⇧", "⌘", "Enter"]);
    assert.deepStrictEqual(caps("mod+shift+f", "Win32"), ["Ctrl", "Shift", "F"]);
  });

  it("files Navigation: Back and Forward under Navigation", () => {
    const navigation = groupKeybindingRows(rows).find((group) => group.id === "navigation");
    const commands = navigation?.rows.map((row) => row.command) ?? [];
    assert.include(commands, "navigation.back");
    assert.include(commands, "navigation.forward");
  });

  it("lists commands with no shortcut so search finds them (#56164)", () => {
    const found = filterKeybindingRows(rows, "thread.regenerateTitle", undefined, MAC);
    assert.deepStrictEqual(
      found.map((row) => [row.command, row.binding, row.isUnassigned]),
      [["thread.regenerateTitle", null, true]],
    );
  });

  it("finds disabled and never-bound shortcuts by their Unassigned label, not their hidden default, as apps/web (#60924, #66820)", () => {
    const custom = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "commandPalette.toggle", key: "mod+k", when: "false" },
        { command: "preview.zoomIn", key: "mod++", when: "false" },
        // Not the default key, so this row still shows its shortcut and condition.
        { command: "chat.newLocal", key: "mod+alt+y", when: "false" },
        { command: "chat.new", key: "mod+shift+o" },
      ]),
      "Linux x86_64",
    );
    const unassigned = filterKeybindingRows(custom, "unassigned", undefined, "Linux x86_64");
    const commands = unassigned.map((row) => row.command);
    assert.include(commands, "commandPalette.toggle");
    assert.isTrue(unassigned.some((row) => row.binding === null));
    assert.notInclude(commands, "chat.new");

    const commandsFor = (query: string) =>
      filterKeybindingRows(custom, query, undefined, "Linux x86_64").map((row) => row.command);
    assert.deepStrictEqual(commandsFor("Ctrl+K"), []);
    assert.deepStrictEqual(commandsFor("+"), []);
    assert.deepStrictEqual(commandsFor("false"), ["chat.newLocal"]);
    assert.deepStrictEqual(commandsFor("Command Palette: Toggle"), ["commandPalette.toggle"]);
  });

  it("finds shortcuts with no condition by their Always label, as apps/web (#61134)", () => {
    const custom = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "commandPalette.toggle", key: "mod+k" },
        { command: "chat.new", key: "mod+shift+o", when: "terminalFocus" },
      ]),
      "Linux x86_64",
    );
    const always = filterKeybindingRows(custom, "always", undefined, "Linux x86_64");
    assert.include(
      always.map((row) => row.command),
      "commandPalette.toggle",
    );
    assert.notInclude(
      always.map((row) => row.command),
      "chat.new",
    );
    assert.isFalse(always.some((row) => row.isUnassigned));
  });

  it("finds a row by the shortcut it shows, not only the stored key", () => {
    const found = filterKeybindingRows(rows, "⌘K", undefined, MAC).map((row) => row.command);
    assert.include(found, "commandPalette.toggle");
  });

  it("finds a row by its modifiers and key in any order, as apps/web (#56382)", () => {
    const search = (query: string, platform = MAC) =>
      filterKeybindingRows(rows, query, undefined, platform).map((row) => row.command);
    for (const query of ["k cmd", "K ⌘", "command+k", "mod k"]) {
      assert.include(search(query), "commandPalette.toggle", query);
    }
    assert.include(search("k ctrl", "Win32"), "commandPalette.toggle");
    assert.notInclude(search("k alt"), "commandPalette.toggle");
  });

  it.effect("matches French command labels and source badges typed with decomposed accents", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* loadLocale("fr"));
      const french = messagesFor("fr");
      const custom = buildKeybindingRows(
        compileResolvedKeybindingsConfig([
          { command: "sidebar.toggle", key: "mod+b" },
          { command: "chat.new", key: "mod+alt+n" },
        ]),
        MAC,
      );
      const search = (query: string) =>
        filterKeybindingRows(custom, query, french, MAC).map((row) => row.command);
      assert.deepStrictEqual(search("latérale"), ["sidebar.toggle"]);
      // Typed without accents too.
      assert.deepStrictEqual(search("laterale"), ["sidebar.toggle"]);
      assert.deepStrictEqual(search("personnalisé"), ["chat.new"]);
      assert.isTrue(commandMatchesQuery("sidebar.toggle", "latérale", french));
    }).pipe(Effect.ensuring(loadLocale("en"))),
  );

  it("previews the opposite send with Shift when Mod+Enter sends", () => {
    const keybindings = mergeWithDefaultKeybindings([]);
    const labels = (sendShortcut: "enter" | "mod-enter") =>
      (
        keybindingCommandShortcuts(keybindings, MAC, sendShortcut).get("composer.sendAlternate") ??
        []
      ).map((shortcut) => shortcut.label);
    assert.include(labels("enter"), "⌘Enter");
    assert.include(labels("mod-enter"), "⇧⌘Enter");
  });

  it("records the effort shortcuts as comma and period on AZERTY and Dvorak, as apps/web (#55478)", () => {
    const press = (code: string, key: string) =>
      keybindingFromKeyPress({ key, code, meta: false, ctrl: true, alt: false, shift: true }, MAC, {
        layoutCharacter: true,
      });
    assert.strictEqual(press("Comma", "."), "ctrl+shift+,");
    assert.strictEqual(press("KeyW", "<"), "ctrl+shift+,");
    assert.strictEqual(press("KeyE", ">"), "ctrl+shift+.");
  });

  it("records macOS Option+Space, which types a non-breaking space, as alt+space, as apps/web (#67220)", () => {
    assert.strictEqual(
      keybindingFromKeyPress(
        { key: "\u00a0", code: "Space", meta: false, ctrl: false, alt: true, shift: false },
        MAC,
        { layoutCharacter: true },
      ),
      "alt+space",
    );
  });

  it("records Insert like the other named keys, as apps/web (#57818)", () => {
    assert.strictEqual(
      keybindingFromKeyPress(
        { key: "Insert", code: "Insert", meta: false, ctrl: true, alt: false, shift: false },
        "Linux x86_64",
        { layoutCharacter: true },
      ),
      "mod+insert",
    );
  });

  it("records US Mac Option+E, I, N and U by their letter, and skips bare dead keys and AltGr text", () => {
    const released = { meta: false, ctrl: false, alt: false, shift: false };
    const altGraph = { ...released, altGraph: true };
    for (const options of [undefined, { layoutCharacter: true }]) {
      assert.strictEqual(
        keybindingFromKeyPress(
          { ...released, key: "Dead", code: "KeyE", meta: true, alt: true },
          MAC,
          options,
        ),
        "mod+alt+e",
      );
      // With Cmd held, Safari reports the dead key's spacing accent instead of "Dead".
      assert.strictEqual(
        keybindingFromKeyPress(
          { ...released, key: "´", code: "KeyE", meta: true, alt: true },
          MAC,
          options,
        ),
        "mod+alt+e",
      );
      assert.isNull(
        keybindingFromKeyPress({ ...released, key: "Dead", code: "KeyE" }, MAC, options),
      );
      for (const [press, platform] of [
        [{ ...altGraph, key: "Dead", code: "KeyE", ctrl: true, alt: true }, "Win32"],
        [{ ...altGraph, key: "@", code: "KeyQ", ctrl: true, alt: true }, "Win32"],
        [{ ...altGraph, key: "l", code: "KeyL" }, "Linux"],
      ] as const) {
        assert.isNull(keybindingFromKeyPress(press, platform, options));
      }
      assert.strictEqual(
        keybindingFromKeyPress(
          { ...released, key: "Dead", code: "KeyE", ctrl: true, alt: true },
          "Win32",
          options,
        ),
        "mod+alt+e",
      );
    }
  });
});
