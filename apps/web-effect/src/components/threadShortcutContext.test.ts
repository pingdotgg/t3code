import { afterEach, assert, describe, it, vi } from "@effect/vitest";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import { resolveShortcutCommand, type ShortcutContext } from "../lib/keybindings.ts";
import {
  chatShortcutContext,
  PAGE_SHORTCUT_CONTEXT,
  threadPanelsContext,
  ThreadShortcutContext,
} from "./threadShortcutContext.ts";

// A user's rule gated on one value of apps/web's getShortcutContext.
const gatedOn = (when: string) =>
  compileResolvedKeybindingsConfig([{ key: "mod+alt+y", command: "threadPanel.toggle", when }]);

const press = (editable = false) => ({
  key: "y",
  meta: true,
  ctrl: false,
  shift: false,
  alt: true,
  editable,
});

const runs = (when: string, context: ShortcutContext, editable = false) =>
  resolveShortcutCommand(press(editable), {
    keybindings: gatedOn(when),
    context,
    platform: "MacIntel",
  }) === "threadPanel.toggle";

/** A document whose focused element sits inside `selectors` (as `closest` finds them). */
const focusInside = (attributes: Readonly<Record<string, string>>) => {
  class FakeElement {
    closest(selector: string) {
      const name = /^\[([a-z-]+)/.exec(selector)?.[1];
      return name !== undefined && name in attributes ? this : null;
    }
    getAttribute(name: string) {
      return attributes[name] ?? null;
    }
  }
  vi.stubGlobal("Element", FakeElement);
  vi.stubGlobal("document", { activeElement: new FakeElement() });
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("apps/web's getShortcutContext, value by value", () => {
  // Each published value gates a rule exactly while the chat says it holds.
  it.each([
    "terminalOpen",
    "previewOpen",
    "rightPanelOpen",
    "modelPickerOpen",
    "composerEmpty",
    "composerRequiresModifier",
    "turnRunning",
    "draftThreadRoute",
  ])("%s comes from what the chat publishes", (value) => {
    assert.isTrue(runs(value, chatShortcutContext({ [value]: true }, null, {})));
    assert.isFalse(runs(value, chatShortcutContext({ [value]: false }, null, {})));
    assert.isFalse(runs(value, chatShortcutContext({}, null, {})));
  });

  it("composerFocus is focus in the pane's own composer", () => {
    focusInside({ "data-composer-key": "thread-1" });
    assert.isTrue(runs("composerFocus", chatShortcutContext({}, null, {})));
    // A side chat's composer is not the main chat's.
    focusInside({ "data-composer-key": "side", "data-side-chat-pane": "side-1" });
    assert.isFalse(runs("composerFocus", chatShortcutContext({}, null, {})));
    assert.isTrue(runs("composerFocus", chatShortcutContext({}, "side-1", {})));
  });

  it("terminalFocus and previewFocus are where focus sits", () => {
    focusInside({ "data-terminal-owner": "t1" });
    assert.isTrue(runs("terminalFocus", chatShortcutContext({}, null, {})));
    assert.isFalse(runs("previewFocus", chatShortcutContext({}, null, {})));
    focusInside({ "data-preview-tab": "p1" });
    assert.isTrue(runs("previewFocus", chatShortcutContext({}, null, {})));
    assert.isFalse(runs("terminalFocus", chatShortcutContext({}, null, {})));
  });

  it("editableFocus is a press in a field", () => {
    assert.isTrue(runs("editableFocus", chatShortcutContext({}, null, {}), true));
    assert.isFalse(runs("editableFocus", chatShortcutContext({}, null, {}), false));
  });

  it("isWeb, isDesktop and isMac describe where the app runs", () => {
    assert.isTrue(runs("isWeb", chatShortcutContext({}, null, {})));
    assert.isFalse(runs("isDesktop", chatShortcutContext({}, null, {})));
    assert.isTrue(runs("isMac", chatShortcutContext({}, null, {})));
  });

  it("the sidebar and terminal read the thread's panels, and pages read none", () => {
    const panels = threadPanelsContext({
      terminalOpen: true,
      previewOpen: true,
      rightPanelOpen: true,
      modelPickerOpen: true,
      composerEmpty: true,
    });
    for (const value of ["terminalOpen", "previewOpen", "rightPanelOpen", "modelPickerOpen"]) {
      assert.isTrue(runs(value, panels));
      assert.isFalse(runs(value, PAGE_SHORTCUT_CONTEXT));
    }
    // apps/web's threadShortcutContext has no composer values.
    assert.isFalse(runs("composerEmpty", panels));
    focusInside({ "data-preview-tab": "p1" });
    assert.isFalse(runs("previewFocus", PAGE_SHORTCUT_CONTEXT));
  });
});

// Lets the watcher's fiber take what the store offered it.
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 10 }));

describe("ThreadShortcutContext", () => {
  it.effect("merges each part's newest publication, and drops a part when it stops", () =>
    Effect.gen(function* () {
      const store = yield* ThreadShortcutContext;
      const seen: Array<Record<string, boolean>> = [];
      const watching = yield* store.watch("thread-merge").pipe(
        Stream.runForEach((values) => Effect.sync(() => seen.push(values))),
        Effect.forkChild,
      );
      yield* settle;
      const thread = yield* store
        .publish("thread-merge", "thread", { terminalOpen: true, rightPanelOpen: false })
        .pipe(Stream.runDrain, Effect.forkChild);
      yield* settle;
      const composer = yield* store
        .publish("thread-merge", "composer", { composerEmpty: true })
        .pipe(Stream.runDrain, Effect.forkChild);
      yield* settle;
      assert.deepStrictEqual(seen.at(-1), {
        terminalOpen: true,
        rightPanelOpen: false,
        composerEmpty: true,
      });
      yield* Fiber.interrupt(composer);
      yield* settle;
      assert.deepStrictEqual(seen.at(-1), { terminalOpen: true, rightPanelOpen: false });
      yield* Fiber.interrupt(thread);
      yield* settle;
      assert.deepStrictEqual(seen.at(-1), {});
      yield* Fiber.interrupt(watching);
    }),
  );
});
