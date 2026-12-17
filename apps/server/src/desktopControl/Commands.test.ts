import { describe, expect, it } from "@effect/vitest";

import { parseCommands } from "./Commands.ts";

const bounds = { width: 1000, height: 800 };

describe("parseCommands", () => {
  it("parses every verb", () => {
    const result = parseCommands(
      [
        "click 10 20",
        "double-click 1 2",
        "right-click 3 4",
        "move 5 6",
        "drag 1 2 3 4",
        "scroll down",
        "scroll up 3 100 200",
        "scroll left 10 20",
        'type "héllo\\n"',
        "press cmd+shift+t",
        "press Enter",
        'open "Safari"',
        "wait 0.5",
        'point 10 20 "Save"',
        "point 10 20",
        'text 5 6 "Click here"',
        "circle 100 100 40",
        "arrow 1 2 3 4",
        "highlight 10 20 300 40",
        "clear",
        "clear #3",
        "pill 40 50",
        "pill home",
      ].join("\n"),
      bounds,
    );
    expect(result.ok && result.lines.map((line) => line.command)).toEqual([
      { kind: "click", at: { x: 10, y: 20 }, button: "left", count: 1 },
      { kind: "click", at: { x: 1, y: 2 }, button: "left", count: 2 },
      { kind: "click", at: { x: 3, y: 4 }, button: "right", count: 1 },
      { kind: "move", at: { x: 5, y: 6 } },
      { kind: "drag", from: { x: 1, y: 2 }, to: { x: 3, y: 4 } },
      { kind: "scroll", direction: "down", amount: 5, at: undefined },
      { kind: "scroll", direction: "up", amount: 3, at: { x: 100, y: 200 } },
      { kind: "scroll", direction: "left", amount: 5, at: { x: 10, y: 20 } },
      { kind: "type", text: "héllo\n" },
      { kind: "press", keyCode: 17, flags: 0x100000 | 0x20000 },
      { kind: "press", keyCode: 36, flags: 0 },
      { kind: "open", app: "Safari" },
      { kind: "wait", seconds: 0.5 },
      { kind: "ink", ink: { shape: "point", at: { x: 10, y: 20 }, text: "Save" } },
      { kind: "ink", ink: { shape: "point", at: { x: 10, y: 20 }, text: undefined } },
      { kind: "ink", ink: { shape: "text", at: { x: 5, y: 6 }, text: "Click here" } },
      { kind: "ink", ink: { shape: "circle", at: { x: 100, y: 100 }, radius: 40 } },
      { kind: "ink", ink: { shape: "arrow", from: { x: 1, y: 2 }, to: { x: 3, y: 4 } } },
      { kind: "ink", ink: { shape: "highlight", at: { x: 10, y: 20 }, width: 300, height: 40 } },
      { kind: "clear", id: undefined },
      { kind: "clear", id: 3 },
      { kind: "pill", at: { x: 40, y: 50 } },
      { kind: "pill", at: undefined },
    ]);
  });

  it("takes a description in place of X Y for clicks and moves", () => {
    const result = parseCommands(
      'click "the Send button"\nright-click "Bryant in the sidebar"\nmove " the \\"OK\\" button "',
      bounds,
    );
    expect(result.ok && result.lines.map((line) => line.command)).toEqual([
      { kind: "click", at: { description: "the Send button" }, button: "left", count: 1 },
      { kind: "click", at: { description: "Bryant in the sidebar" }, button: "right", count: 1 },
      { kind: "move", at: { description: 'the "OK" button' } },
    ]);
    for (const bad of ['click ""', 'click "Send" 10', 'click "Send', 'drag "a" "b"']) {
      expect(parseCommands(bad, bounds).ok, bad).toBe(false);
    }
  });

  it("takes a colour on any mark, by name or hex, and a box colour for words", () => {
    const result = parseCommands(
      [
        "circle 100 100 40 red",
        "arrow 1 2 3 4 #0F0",
        "highlight 10 20 300 40 #ff8800",
        "point 10 20 Indigo",
        'point 10 20 "Save" pink on white',
        'text 5 6 "Hi" on yellow',
        'text 5 6 "say \\"hi\\"" navy on #FFFFFF',
      ].join("\n"),
      bounds,
    );
    expect(result.ok && result.lines.map((line) => line.command)).toEqual([
      {
        kind: "ink",
        ink: { shape: "circle", at: { x: 100, y: 100 }, radius: 40, color: "#ff3b30" },
      },
      {
        kind: "ink",
        ink: { shape: "arrow", from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, color: "#00ff00" },
      },
      {
        kind: "ink",
        ink: { shape: "highlight", at: { x: 10, y: 20 }, width: 300, height: 40, color: "#ff8800" },
      },
      {
        kind: "ink",
        ink: { shape: "point", at: { x: 10, y: 20 }, text: undefined, color: "#4655e8" },
      },
      {
        kind: "ink",
        ink: {
          shape: "point",
          at: { x: 10, y: 20 },
          text: "Save",
          color: "#ff6fae",
          background: "#ffffff",
        },
      },
      {
        kind: "ink",
        ink: { shape: "text", at: { x: 5, y: 6 }, text: "Hi", background: "#ffcc00" },
      },
      {
        kind: "ink",
        ink: {
          shape: "text",
          at: { x: 5, y: 6 },
          text: 'say "hi"',
          color: "#1f3a93",
          background: "#ffffff",
        },
      },
    ]);
    for (const bad of [
      "circle 1 1 5 chartreuse-ish",
      "circle 1 1 5 #12345",
      "circle 1 1 5 red on white",
      "arrow 1 2 3 4 red blue",
      'text 5 6 "Hi" on',
      'text 5 6 "Hi"red',
      "point 10 20 on red",
    ]) {
      expect(parseCommands(bad, bounds).ok, bad).toBe(false);
    }
  });

  it("rejects the whole batch at the first bad line, by its line number", () => {
    expect(parseCommands("click 1 1\n\nclick 1000 5\nclick 2 2", bounds)).toEqual({
      ok: false,
      line: 3,
      reason: "x 1000 is outside the screenshot (width or height 1000).",
    });
    for (const bad of [
      "click -1 5",
      "click 1.5 2",
      "type hello",
      'type ""',
      "press hyper+a",
      "press cmd+nope",
      "scroll sideways",
      "wait -1",
      "point 10 20 Save",
      "text 5 6",
      "circle 1 1 0",
      "clear all",
      'open ""',
      "launch Safari",
      "",
    ]) {
      expect(parseCommands(bad, bounds).ok, bad).toBe(false);
    }
  });
});
