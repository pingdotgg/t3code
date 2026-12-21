import { afterEach, assert, it } from "vite-plus/test";
import { getKeyboardLayoutMap, trackKeyboardLayout } from "@t3tools/shared/keyboardLayout";
import { keybindingFromKeyboardEvent } from "./components/settings/KeybindingsSettings.logic";

let stop: (() => void) | undefined;
afterEach(() => stop?.());

function pendingLayout() {
  let resolve!: (layout: Map<string, string>) => void;
  const promise = new Promise<Map<string, string>>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each([false])(
  "records Option symbols and refreshes the current layout (keyboard events: %s)",
  async (supportsEvents) => {
    let layout = Promise.resolve(new Map([["KeyQ", "a"]]));
    const keyboard = Object.assign(supportsEvents ? new EventTarget() : {}, {
      getLayoutMap: () => layout,
    });
    const focusTarget = new EventTarget();
    stop = trackKeyboardLayout(keyboard, focusTarget);
    await keyboard.getLayoutMap();
    const event = {
      key: "Æ",
      code: "KeyQ",
      metaKey: true,
      ctrlKey: false,
      altKey: true,
      shiftKey: true,
    };
    assert.strictEqual(keybindingFromKeyboardEvent(event, "MacIntel"), "mod+alt+shift+a");
    assert.strictEqual(
      keybindingFromKeyboardEvent(event, "MacIntel", { layoutCharacter: true }),
      "mod+alt+shift+a",
    );
    const pending = pendingLayout();
    layout = pending.promise;
    focusTarget.dispatchEvent(new Event("focus"));
    assert.strictEqual(keybindingFromKeyboardEvent(event, "MacIntel"), "mod+alt+shift+a");
    pending.resolve(new Map([["KeyQ", "q"]]));
    await layout;
    assert.strictEqual(keybindingFromKeyboardEvent(event, "MacIntel"), "mod+alt+shift+q");
    layout = Promise.reject(new Error("Permission denied"));
    focusTarget.dispatchEvent(new Event("focus"));
    assert.strictEqual(getKeyboardLayoutMap()?.get("KeyQ"), "q");
    await layout.catch(() => undefined);
    assert.strictEqual(getKeyboardLayoutMap()?.get("KeyQ"), "q");
    layout = Promise.resolve(new Map([["KeyQ", "a"]]));
    stop();
    focusTarget.dispatchEvent(new Event("focus"));
    await keyboard.getLayoutMap();
    assert.strictEqual(getKeyboardLayoutMap(), undefined);
  },
);

it("reports each layout it learns, for the desktop preview's main process", async () => {
  const layouts: Array<Readonly<Record<string, string>>> = [];
  const layout = Promise.resolve(
    new Map([
      ["KeyW", ","],
      ["Comma", "w"],
      ["IntlBackslash", "<"],
    ]),
  );
  stop = trackKeyboardLayout({ getLayoutMap: () => layout }, new EventTarget(), (reported) =>
    layouts.push(reported),
  );
  await layout;
  await Promise.resolve();
  assert.deepStrictEqual(layouts, [{}, { KeyW: ",", Comma: "w" }]);
});
