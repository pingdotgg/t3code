import type * as Electron from "electron";
import { describe, expect, it, vi } from "vite-plus/test";

import { makeWaylandPasteGate } from "./WaylandPasteGate.ts";

const key = (name: string, control = false): Electron.Input => ({
  type: "keyDown",
  key: name,
  code: "",
  isAutoRepeat: false,
  isComposing: false,
  shift: false,
  control,
  alt: false,
  meta: false,
  location: 0,
  modifiers: [],
});

function pasteInto() {
  let settle: (answers: boolean) => void = () => {};
  const sent: string[] = [];
  const seenAgain: boolean[] = [];
  const contents = {
    isDestroyed: () => false,
    sendInputEvent: (input: Electron.KeyboardInputEvent) => {
      sent.push(`${input.type}:${input.modifiers?.join("+") ?? ""}:${input.keyCode}`);
      // Electron reports a sent key to `before-input-event` like a typed one.
      if (input.type === "rawKeyDown") seenAgain.push(press(key(input.keyCode)));
    },
  } as unknown as Electron.WebContents;
  const gate = makeWaylandPasteGate(
    contents,
    () => new Promise<boolean>((resolve) => (settle = resolve)),
  );
  const press = (input: Electron.Input) => {
    const event = { preventDefault: vi.fn() };
    const held = gate(event as unknown as Electron.Event, input);
    expect(event.preventDefault).toHaveBeenCalledTimes(held ? 1 : 0);
    return held;
  };
  return { press, sent, seenAgain, settle: (answers: boolean) => settle(answers) };
}

describe("makeWaylandPasteGate", () => {
  it("pastes and then types what followed, once the clipboard owner answers", async () => {
    const { press, sent, seenAgain, settle } = pasteInto();
    expect(press(key("a"))).toBe(false);
    expect(press(key("v", true))).toBe(true);
    expect(press(key("Shift"))).toBe(false);
    expect(press(key("s"))).toBe(true);
    expect(press(key("Enter"))).toBe(true);
    expect(sent).toEqual([]);

    settle(true);
    await Promise.resolve();
    expect(sent).toEqual([
      "rawKeyDown:control:v",
      "rawKeyDown::s",
      "char::s",
      "rawKeyDown::Enter",
      "char::\r",
    ]);
    expect(seenAgain).toEqual([false, false, false]);
    expect(press(key("b"))).toBe(false);
  });

  it("drops only the paste when the owner stays silent", async () => {
    const { press, sent, settle } = pasteInto();
    press(key("v", true));
    press(key("ArrowLeft"));
    press(key("s"));

    settle(false);
    await Promise.resolve();
    expect(sent).toEqual(["rawKeyDown::Left", "rawKeyDown::s", "char::s"]);
  });
});
