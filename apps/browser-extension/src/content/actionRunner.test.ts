// oxlint-disable-next-line t3code/no-dom-test-environment -- This package has no browser test project; jsdom exercises the runner in-process.
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { clickElement, pressKey } from "./actionRunner.ts";

// jsdom's PointerEvent rejects the global `window` proxy as its `view`; the pointer events
// themselves are irrelevant to the focus assertion, so dispatch a plain Event instead.
class StubPointerEvent extends Event {
  constructor(type: string, init: EventInit = {}) {
    super(type, init);
  }
}

const rect = (width: number, height: number) =>
  ({
    x: 0,
    y: 0,
    width,
    height,
    top: 0,
    left: 0,
    right: width,
    bottom: height,
    toJSON: () => ({}),
  }) as DOMRect;

beforeEach(() => {
  vi.stubGlobal("PointerEvent", StubPointerEvent);
  document.body.innerHTML = "";
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("clickElement", () => {
  it("focuses the target before a primary-button click so a follow-up key press reaches it", () => {
    document.body.innerHTML = `<button id="save">Save</button>`;
    const button = document.getElementById("save") as HTMLButtonElement;
    button.getBoundingClientRect = () => rect(40, 20);

    clickElement({ selector: "#save" });

    expect(document.activeElement).toBe(button);
  });

  it("does not take focus for a non-primary button", () => {
    document.body.innerHTML = `<button id="menu">Menu</button>`;
    const button = document.getElementById("menu") as HTMLButtonElement;
    button.getBoundingClientRect = () => rect(40, 20);

    clickElement({ selector: "#menu", button: "right" });

    expect(document.activeElement).not.toBe(button);
  });
});

describe("pressKey", () => {
  it("inserts uppercase letter keys such as F into the focused field", () => {
    document.body.innerHTML = `<input id="field" />`;
    const field = document.getElementById("field") as HTMLInputElement;
    field.focus();

    pressKey({ key: "F" });

    expect(field.value).toBe("F");
  });
});
