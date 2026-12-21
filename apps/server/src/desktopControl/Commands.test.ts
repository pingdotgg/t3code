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

  it("parses the drawing and input commands Skydive gives its agent", () => {
    const result = parseCommands(
      [
        "middle-click 5 6",
        "move 10 20 400",
        "hold mouse",
        "hold cmd+shift",
        "hold ctrl+a",
        "release",
        "hotkey spotlight",
        "hotkey Mission-Control",
        'confirm 1.5 100 200 "Send"',
        "confirm 2 100 200",
        "sleep 250",
        "line 1 2 3 4 red width 6",
        "polyline 10 10 50 40 90 10 teal id path",
        "arc 100 100 40 0 180",
        "rect 10 20 300 40 width 2",
        "platter 10 20 300 120 tint #101116 radius 20 id card",
        'label 30 40 "Lunch is\\nat noon" white size 28 font "Avenir Next" bold outline wrap 260 id answer',
        'label 30 40 "Hi" on yellow',
        'callout 300 120 80 20 "Waiting on review" style title3 id answer',
        'callout 5 6 "Here"',
        "clear answer",
        "clear all",
      ].join("\n"),
      bounds,
    );
    expect(result.ok && result.lines.map((line) => line.command)).toEqual([
      { kind: "click", at: { x: 5, y: 6 }, button: "middle", count: 1 },
      { kind: "move", at: { x: 10, y: 20 }, ms: 400 },
      { kind: "hold", button: "left", flags: 0 },
      { kind: "hold", flags: 0x100000 | 0x20000 },
      { kind: "hold", keyCode: 0, flags: 0x40000 },
      { kind: "release" },
      { kind: "hotkey", name: "spotlight", id: 64 },
      { kind: "hotkey", name: "mission_control", id: 32 },
      { kind: "confirm", seconds: 1.5, at: { x: 100, y: 200 }, label: "Send" },
      { kind: "confirm", seconds: 2, at: { x: 100, y: 200 }, label: "Continue" },
      { kind: "wait", seconds: 0.25 },
      {
        kind: "ink",
        ink: {
          shape: "line",
          from: { x: 1, y: 2 },
          to: { x: 3, y: 4 },
          color: "#ff3b30",
          stroke: 6,
        },
      },
      {
        kind: "ink",
        ink: {
          shape: "polyline",
          points: [
            { x: 10, y: 10 },
            { x: 50, y: 40 },
            { x: 90, y: 10 },
          ],
          color: "#30b0c7",
          name: "path",
        },
      },
      {
        kind: "ink",
        ink: { shape: "arc", at: { x: 100, y: 100 }, radius: 40, start: 0, end: 180 },
      },
      {
        kind: "ink",
        ink: { shape: "rect", at: { x: 10, y: 20 }, width: 300, height: 40, stroke: 2 },
      },
      {
        kind: "ink",
        ink: {
          shape: "platter",
          at: { x: 10, y: 20 },
          width: 300,
          height: 120,
          background: "#101116",
          corner: 20,
          name: "card",
        },
      },
      {
        kind: "ink",
        ink: {
          shape: "label",
          at: { x: 30, y: 40 },
          text: "Lunch is\nat noon",
          color: "#ffffff",
          size: 28,
          font: "Avenir Next",
          bold: true,
          outline: true,
          wrap: 260,
          name: "answer",
        },
      },
      {
        kind: "ink",
        ink: { shape: "label", at: { x: 30, y: 40 }, text: "Hi", background: "#ffcc00" },
      },
      {
        kind: "ink",
        ink: {
          shape: "callout",
          at: { x: 300, y: 120 },
          width: 80,
          height: 20,
          text: "Waiting on review",
          textStyle: "title3",
          name: "answer",
        },
      },
      {
        kind: "ink",
        ink: { shape: "callout", at: { x: 5, y: 6 }, width: 0, height: 0, text: "Here" },
      },
      { kind: "clear", id: undefined, name: "answer" },
      { kind: "clear", id: undefined },
    ]);
    for (const bad of [
      "callout 5 6",
      'callout 5 6 "Here" wobble',
      "hold",
      "hold banana",
      "release now",
      "hotkey open_everything",
      "confirm 0 1 1",
      'confirm 1 1 1 ""',
      "sleep -5",
      "move 1 1 -3",
      "press cmd",
      "polyline 1 1",
      "polyline 1 1 2",
      "arc 1 1 5 90 90",
      "line 1 1 2 2 tint red",
      "platter 1 1 5 5 on red",
      'label 1 1 "a" size 0',
      'label 1 1 "a" font',
      "circle 1 1 5 id 9lives",
      "clear #x",
    ]) {
      expect(parseCommands(bad, bounds).ok, bad).toBe(false);
    }
  });

  it("parses Skydive parity commands: in-place clicks, relative/preset moves, pixel scroll, raster ink, semantic/alpha colours", () => {
    const result = parseCommands(
      [
        "click",
        "right-click",
        "move +20 -15 fast",
        "move 100 200 @2600",
        "speed deliberate",
        "angle -15",
        "confirm cancel",
        "scroll down 120px 40 50",
        "press right-shift+a",
        "box 10 20 80 40 primary fill #4655e880",
        "platter 10 20 200 100 tint none radius 16",
        'label 10 20 "[[sf:checkmark.circle]] Done" accent style title1 emphasized',
        "pen red size 6 @1800 10 20 60 80 +",
        "pen up 90 100",
        "marker yellow 10 20 80 20",
        "eraser size 24 10 20 80 20",
      ].join("\n"),
      bounds,
    );
    expect(result.ok && result.lines.map((line) => line.command)).toEqual([
      { kind: "click", at: undefined, button: "left", count: 1 },
      { kind: "click", at: undefined, button: "right", count: 1 },
      { kind: "move", at: { x: 20, y: -15 }, preset: "fast", relativeX: true, relativeY: true },
      { kind: "move", at: { x: 100, y: 200 }, speed: 2600 },
      { kind: "speed", preset: "deliberate" },
      { kind: "angle", degrees: -15 },
      { kind: "confirm", cancel: true, seconds: 0, at: { x: 0, y: 0 }, label: "" },
      { kind: "scroll", direction: "down", amount: 120, at: { x: 40, y: 50 }, pixels: true },
      { kind: "press", keyCode: 0, flags: 0x20000 },
      {
        kind: "ink",
        ink: {
          shape: "rect",
          at: { x: 10, y: 20 },
          width: 80,
          height: 40,
          color: "primary",
          fill: "#4655e880",
        },
      },
      {
        kind: "ink",
        ink: {
          shape: "platter",
          at: { x: 10, y: 20 },
          width: 200,
          height: 100,
          background: "none",
          corner: 16,
        },
      },
      {
        kind: "ink",
        ink: {
          shape: "label",
          at: { x: 10, y: 20 },
          text: "[[sf:checkmark.circle]] Done",
          color: "accent",
          textStyle: "title1",
          bold: true,
        },
      },
      {
        kind: "raster",
        tool: "pen",
        phase: "continue",
        points: [
          { x: 10, y: 20 },
          { x: 60, y: 80 },
        ],
        color: "#ff3b30",
        size: 6,
        speed: 1800,
      },
      { kind: "raster", tool: "pen", phase: "up", points: [{ x: 90, y: 100 }] },
      {
        kind: "raster",
        tool: "marker",
        phase: "stroke",
        points: [
          { x: 10, y: 20 },
          { x: 80, y: 20 },
        ],
        color: "#ffcc00",
      },
      {
        kind: "raster",
        tool: "eraser",
        phase: "stroke",
        points: [
          { x: 10, y: 20 },
          { x: 80, y: 20 },
        ],
        size: 24,
      },
    ]);
    for (const bad of [
      "speed turbo",
      "angle 400",
      "eraser red 10 20",
      "pen @0 10 20",
      'label 10 20 "hi" style bogus',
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
      'open ""',
      "launch Safari",
      "",
    ]) {
      expect(parseCommands(bad, bounds).ok, bad).toBe(false);
    }
  });
});
