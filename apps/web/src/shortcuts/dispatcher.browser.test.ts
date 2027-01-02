import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { registerChildWindow } from "../lib/ownerWindow";
import {
  dispatchMenuAction,
  hasCommandForKeyDown,
  registerCommands,
  registerMenuAction,
} from "./dispatcher";

function bindings(entries: ReadonlyArray<[string, KeybindingCommand]>): ResolvedKeybindingsConfig {
  return entries.map(([key, command]) => ({
    command,
    shortcut: {
      key,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      modKey: false,
    },
  }));
}

const keybindings = () =>
  bindings([
    ["k", "chat.new"],
    ["j", "chat.newLocal"],
  ]);

function press(key: string): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, cancelable: true, bubbles: true });
  window.dispatchEvent(event);
  return event;
}

describe("command dispatcher", () => {
  it("runs the newest scope's handler and nothing below it", () => {
    const global = vi.fn();
    const outer = vi.fn();
    const inner = vi.fn();
    using stack = new DisposableStack();
    stack.defer(registerCommands({ "chat.new": global }, { keybindings }));
    stack.defer(registerCommands({ "chat.new": outer }, { keybindings }));
    stack.defer(registerCommands({ "chat.new": inner }, { keybindings }));

    press("k");

    expect(inner).toHaveBeenCalledOnce();
    expect(outer).not.toHaveBeenCalled();
    expect(global).not.toHaveBeenCalled();
  });

  it("falls through scopes that return false, skip the command, or fail their guard", () => {
    const global = vi.fn();
    const declined = vi.fn(() => false);
    const guarded = vi.fn();
    using stack = new DisposableStack();
    stack.defer(registerCommands({ "chat.new": global }, { keybindings }));
    stack.defer(registerCommands({ "chat.new": declined }, { keybindings }));
    stack.defer(registerCommands({ "chat.newLocal": vi.fn() }, { keybindings }));
    stack.defer(registerCommands({ "chat.new": guarded }, { keybindings, when: () => false }));

    press("k");

    expect(guarded).not.toHaveBeenCalled();
    expect(declined).toHaveBeenCalledOnce();
    expect(global).toHaveBeenCalledOnce();
  });

  it("stops once a handler prevents default, and unregisters on cleanup", () => {
    const lower = vi.fn();
    const upper = vi.fn((event: KeyboardEvent) => {
      event.preventDefault();
      return false;
    });
    using stack = new DisposableStack();
    stack.defer(registerCommands({ "chat.new": lower }, { keybindings }));
    const unregisterUpper = registerCommands({ "chat.new": upper }, { keybindings });

    press("k");
    expect(lower).not.toHaveBeenCalled();

    unregisterUpper();
    press("k");
    expect(upper).toHaveBeenCalledOnce();
    expect(lower).toHaveBeenCalledOnce();
  });

  it("lets a scope claim raw keys before command lookup", () => {
    const onEscape = vi.fn((event: KeyboardEvent) => (event.key === "Escape" ? undefined : false));
    const command = vi.fn();
    using stack = new DisposableStack();
    stack.defer(registerCommands({ "chat.new": command }, { keybindings, onKeyDown: onEscape }));

    press("Escape");
    press("k");

    expect(onEscape).toHaveBeenCalledTimes(2);
    expect(command).toHaveBeenCalledOnce();
  });

  it("tells observers whether a scope consumed the key, after the scopes ran", () => {
    const calls: Array<string> = [];
    using stack = new DisposableStack();
    stack.defer(
      registerCommands({}, { observe: (_event, consumed) => calls.push(`observe:${consumed}`) }),
    );
    stack.defer(
      registerCommands({ "chat.new": () => void calls.push("command") }, { keybindings }),
    );

    press("k");
    press("x");

    expect(calls).toEqual(["command", "observe:true", "observe:false"]);
  });

  it.each([
    { key: "k", isComposing: true, keyCode: 75 },
    { key: "Process", code: "KeyK", isComposing: false, keyCode: 229 },
  ])("leaves a composing keydown to the IME: %o", (composition) => {
    const command = vi.fn();
    using stack = new DisposableStack();
    stack.defer(registerCommands({ "chat.new": command }, { keybindings }));

    const event = new KeyboardEvent("keydown", { ...composition, cancelable: true, bubbles: true });
    window.dispatchEvent(event);

    expect(command).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    expect(hasCommandForKeyDown(event)).toBe(false);
  });

  it("consumes a command chord pressed inside a confirmation without running its handler", () => {
    const command = vi.fn();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "alertdialog");
    const cancel = document.createElement("button");
    dialog.append(cancel);
    document.body.append(dialog);
    using stack = new DisposableStack();
    stack.defer(() => dialog.remove());
    stack.defer(registerCommands({ "chat.new": command }, { keybindings }));
    cancel.focus();

    const event = new KeyboardEvent("keydown", { key: "k", cancelable: true, bubbles: true });
    cancel.dispatchEvent(event);

    expect(command).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });

  it("skips capture scopes for keydowns inside a keybinding recorder", () => {
    const command = vi.fn((event: KeyboardEvent) => {
      event.preventDefault();
    });
    const recorder = document.createElement("div");
    recorder.setAttribute("data-keybinding-capture", "");
    const target = document.createElement("button");
    recorder.append(target);
    document.body.append(recorder);
    using stack = new DisposableStack();
    stack.defer(() => recorder.remove());
    stack.defer(registerCommands({ "chat.new": command }, { keybindings, capture: true }));

    const event = new KeyboardEvent("keydown", { key: "k", cancelable: true, bubbles: true });
    target.dispatchEvent(event);

    expect(command).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);

    press("k");
    expect(command).toHaveBeenCalledOnce();
  });

  it("routes a menu action to its newest handler", () => {
    const older = vi.fn();
    const newer = vi.fn();
    using stack = new DisposableStack();
    stack.defer(registerMenuAction("test-action", older));
    const unregisterNewer = registerMenuAction("test-action", newer);

    dispatchMenuAction("test-action");
    unregisterNewer();
    dispatchMenuAction("test-action");

    expect(newer).toHaveBeenCalledOnce();
    expect(older).toHaveBeenCalledOnce();
  });

  it("isolates main-window scopes from child windows while dispatching targetWindow='all' and child scopes (F5)", () => {
    const iframe = document.createElement("iframe");
    document.body.append(iframe);
    const childWin = iframe.contentWindow! as Window & typeof globalThis;
    const childDoc = iframe.contentDocument!;
    const button = childDoc.createElement("button");
    childDoc.body.append(button);

    const mainOnly = vi.fn();
    const allWindows = vi.fn();
    const childOnly = vi.fn();
    using stack = new DisposableStack();
    stack.defer(() => iframe.remove());
    stack.defer(registerChildWindow(childWin));
    stack.defer(registerCommands({ "chat.new": mainOnly }, { keybindings }));
    stack.defer(
      registerCommands({ "chat.newLocal": allWindows }, { keybindings, targetWindow: "all" }),
    );
    stack.defer(
      registerCommands({ "chat.new": childOnly }, { keybindings, targetWindow: childWin }),
    );

    button.dispatchEvent(
      new childWin.KeyboardEvent("keydown", {
        key: "k",
        view: childWin,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(mainOnly).not.toHaveBeenCalled();
    expect(childOnly).toHaveBeenCalledOnce();

    button.dispatchEvent(
      new childWin.KeyboardEvent("keydown", {
        key: "j",
        view: childWin,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(allWindows).toHaveBeenCalledOnce();

    press("k");
    expect(mainOnly).toHaveBeenCalledOnce();
    expect(childOnly).toHaveBeenCalledOnce();
  });
});
