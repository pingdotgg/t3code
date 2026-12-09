import { describe, expect, it } from "vite-plus/test";

import { type Driver, parseCombo, runActions } from "./actions.ts";
import { renderTree } from "./axTree.ts";
import { DialogOpen, SiteChanged, webOrigin } from "./tabs.ts";

const recorder = () => {
  const calls: Array<{ readonly method: string; readonly params?: object }> = [];
  const driver: Driver = {
    send: async <T>(method: string, params?: object) => {
      calls.push(params === undefined ? { method } : { method, params });
      if (method === "DOM.getContentQuads") return { quads: [[0, 0, 20, 0, 20, 10, 0, 10]] } as T;
      return {} as T;
    },
    pause: async () => undefined,
    mac: true,
  };
  return { calls, driver };
};

describe("parseCombo", () => {
  it("reads xdotool-style combos", () => {
    const copy = parseCombo("super+c");
    expect(copy.bits).toBe(4);
    expect(copy.key).toMatchObject({ key: "c", code: "KeyC" });
    expect(parseCombo("Return").key).toMatchObject({ key: "Enter", text: "\r" });
    expect(parseCombo("KP_0").key).toMatchObject({ code: "Numpad0" });
    expect(parseCombo("ctrl++").key).toMatchObject({ key: "+" });
    expect(parseCombo("shift").key).toBeUndefined();
    expect(() => parseCombo("a+b")).toThrow("Press one key at a time");
  });
});

describe("runActions", () => {
  it("holds modifiers through a double click and sends macOS editing commands", async () => {
    const { calls, driver } = recorder();
    await runActions(driver, [
      { action: "click", ref: "e5", clickCount: 2, key: "shift" },
      { action: "press", key: "super+a" },
    ]);
    const mouse = calls.filter((call) => call.method === "Input.dispatchMouseEvent");
    expect(mouse.map((call) => call.params)).toEqual([
      { type: "mouseMoved", x: 10, y: 5, modifiers: 8 },
      { type: "mousePressed", x: 10, y: 5, button: "left", clickCount: 1, modifiers: 8 },
      { type: "mouseReleased", x: 10, y: 5, button: "left", clickCount: 1, modifiers: 8 },
      { type: "mousePressed", x: 10, y: 5, button: "left", clickCount: 2, modifiers: 8 },
      { type: "mouseReleased", x: 10, y: 5, button: "left", clickCount: 2, modifiers: 8 },
    ]);
    const selectAll = calls.find(
      (call) =>
        call.method === "Input.dispatchKeyEvent" && (call.params as { key?: string }).key === "a",
    );
    expect(selectAll?.params).toMatchObject({ modifiers: 4, commands: ["selectAll"] });
  });

  it("names the action that failed after the ones before it ran", async () => {
    const { calls, driver } = recorder();
    await expect(
      runActions(driver, [
        { action: "type", text: "hi" },
        { action: "click", ref: "nope" },
      ]),
    ).rejects.toThrow("Action 2 of 2 (click)");
    expect(calls.some((call) => call.method === "Input.insertText")).toBe(true);
  });
});

describe("renderTree", () => {
  it("lists secondary actions and collapsed state", () => {
    const { text, document } = renderTree([
      {
        nodeId: "1",
        role: { value: "RootWebArea" },
        name: { value: "Mail" },
        childIds: ["2", "3"],
        backendDOMNodeId: 1,
      },
      {
        nodeId: "2",
        parentId: "1",
        role: { value: "button" },
        name: { value: "Filters" },
        properties: [{ name: "expanded", value: { value: false } }],
        backendDOMNodeId: 7,
      },
      {
        nodeId: "3",
        parentId: "1",
        role: { value: "slider" },
        name: { value: "Volume" },
        backendDOMNodeId: 9,
      },
    ]);
    expect(document).toBe("1");
    expect(text).toBe(
      [
        '- RootWebArea "Mail" [ref=e1]',
        '  - button "Filters" collapsed actions=expand [ref=e7]',
        '  - slider "Volume" actions=increment,decrement [ref=e9]',
      ].join("\n"),
    );
  });
});

describe("JavaScript dialogs", () => {
  it("stops a batch at the dialog an action opened, keeping what ran", async () => {
    const dialog = { type: "confirm" as const, message: "Delete?" };
    let mouse = 0;
    const driver: Driver = {
      send: async <T>(method: string) => {
        if (method === "DOM.getContentQuads") return { quads: [[0, 0, 20, 0, 20, 10, 0, 10]] } as T;
        if (method === "Input.dispatchMouseEvent" && ++mouse === 2) throw new DialogOpen(dialog);
        return { selected: ["a"] } as T;
      },
      pause: async () => undefined,
      mac: true,
    };
    const failure = await runActions(driver, [
      { action: "click", ref: "e1" },
      { action: "click", ref: "e2" },
      { action: "press", key: "Return" },
    ]).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DialogOpen);
    expect((failure as DialogOpen).dialog).toEqual(dialog);
  });

  it("answers a prompt with the dialog action", async () => {
    const { calls, driver } = recorder();
    await runActions(driver, [{ action: "dialog", accept: true, text: "42" }]);
    expect(calls).toEqual([
      { method: "Page.handleJavaScriptDialog", params: { accept: true, promptText: "42" } },
    ]);
  });
});

describe("site changes", () => {
  it("stops a batch when the tab leaves the allowed site, keeping what ran", async () => {
    let commands = 0;
    const driver: Driver = {
      send: async <T>() => {
        // The first click followed a link off the site; the next command finds the new one.
        if (++commands > 1) throw new SiteChanged("https://evil.example");
        return {} as T;
      },
      pause: async () => undefined,
      mac: true,
    };
    const failure = await runActions(driver, [
      { action: "type", text: "a" },
      { action: "press", key: "Return" },
      { action: "type", text: "secret" },
    ]).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SiteChanged);
    expect((failure as SiteChanged).origin).toBe("https://evil.example");
    expect((failure as SiteChanged).reason).toBe("site_not_allowed");
  });

  it("reads only http(s) pages as sites", () => {
    expect(webOrigin("https://mail.google.com/mail/u/0/")).toBe("https://mail.google.com");
    expect(webOrigin("chrome://newtab/")).toBeUndefined();
    expect(webOrigin(undefined)).toBeUndefined();
  });
});
