import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  applyTerminalAttachStreamEvent,
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  INITIAL_TERMINAL_OUTPUT_CURSOR,
  nextTerminalAttachSeedState,
  readTerminalOutputUpdate,
  terminalOutputText,
  type TerminalBufferState,
} from "@t3tools/client-runtime/state/terminal";

import {
  terminalPromptNavigationData,
  writeTerminalOutputUpdate,
} from "../../components/ThreadTerminalDrawer";
import { GHOSTTY_CELL_WIDE, GhosttyTerminalCore, ghosttyCellText } from "./core";
import { GhosttyRuntime } from "./runtime";
import { terminalNavigationShortcutData } from "../../keybindings";
import { trackKeyboardLayout } from "../../keyboardLayout";

vi.mock("./vendor/ghostty-vt.wasm?url", async () => ({
  default: (await import("./vendor/ghostty-vt.wasm?inline")).default,
}));
vi.mock("./vendor/ghostty-write-pty.wasm?url&no-inline", async () => ({
  default: (await import("./vendor/ghostty-write-pty.wasm?inline")).default,
}));

function codepointView(codepoints: ReadonlyArray<number>): DataView {
  const view = new DataView(new ArrayBuffer(codepoints.length * 4));
  codepoints.forEach((codepoint, index) => view.setUint32(index * 4, codepoint, true));
  return view;
}

describe("ghosttyCellText", () => {
  it("converts oversized grapheme clusters without hitting engine spread limits", () => {
    const graphemeLength = 130_000;
    const view = new DataView(new ArrayBuffer(graphemeLength * 4));
    for (let index = 0; index < graphemeLength; index += 1) {
      view.setUint32(index * 4, index === 0 ? "a".codePointAt(0)! : 0x301, true);
    }
    const text = ghosttyCellText(view, graphemeLength);
    expect(text.length).toBe(graphemeLength);
    expect(text.codePointAt(0)).toBe("a".codePointAt(0));
    expect(text.codePointAt(1)).toBe(0x301);
    expect(text.codePointAt(graphemeLength - 1)).toBe(0x301);
  });

  // regression: #7809 oversized terminal graphemes crashed rendering
  it("converts small clusters including astral codepoints", () => {
    const text = ghosttyCellText(codepointView([0x1f642, 0x20e3]), 2);
    expect([...text]).toEqual(["\u{1F642}", "\u{20E3}"]);
  });
});

describe("GhosttyTerminalCore snapshots", () => {
  const cores = new Set<GhosttyTerminalCore>();

  async function createCore(onData: (data: string) => void = () => {}) {
    const core = await GhosttyTerminalCore.create(
      12,
      3,
      8,
      16,
      {
        foreground: { r: 255, g: 255, b: 255 },
        background: { r: 0, g: 0, b: 0 },
        cursor: { r: 255, g: 255, b: 255 },
      },
      onData,
    );
    cores.add(core);
    return core;
  }

  function createSession(history: string) {
    return applyTerminalAttachStreamEvent(nextTerminalAttachSeedState(), {
      type: "snapshot",
      snapshot: {
        threadId: "terminal-stream-test",
        terminalId: "term-1",
        cwd: "/repo",
        worktreePath: null,
        status: "running",
        pid: 123,
        history,
        exitCode: null,
        exitSignal: null,
        label: "Terminal",
        updatedAt: "2026-09-04T00:00:00.000Z",
      },
    });
  }

  function append(state: TerminalBufferState, data: string) {
    return applyTerminalAttachStreamEvent(state, {
      type: "output",
      threadId: "terminal-stream-test",
      terminalId: "term-1",
      data,
    });
  }

  afterEach(() => {
    for (const core of cores) core.dispose();
    cores.clear();
    vi.restoreAllMocks();
  });

  it.each([
    { key: "ArrowLeft", expected: "\x1b[1;5D" },
    { key: "ArrowRight", expected: "\x1b[1;5C" },
  ])("sends Ctrl+$key as a modified arrow instead of Alt+B/F", async ({ key, expected }) => {
    const core = await createCore();
    const event = {
      code: key,
      key,
      repeat: false,
      shiftKey: false,
      ctrlKey: true,
      altKey: false,
      metaKey: false,
      isComposing: false,
      getModifierState: () => false,
    } as unknown as KeyboardEvent;

    expect(terminalNavigationShortcutData(event, "Win32") ?? core.encodeKey(event)).toBe(expected);
  });

  it("keeps a leading U+FEFF in an unbracketed paste", async () => {
    const core = await createCore();
    core.write("\x1b[?2004l");

    expect(core.encodePaste("\ufeffsample")).toBe("\ufeffsample");
  });

  it.each([
    { name: "Option+Left", key: "ArrowLeft", altKey: true, prompt: "\x1bb", app: "\x1b[1;3D" },
    { name: "Cmd+Right", key: "ArrowRight", metaKey: true, prompt: "\x05", app: "\x1b[1;9C" },
  ])(
    "moves the shell prompt on $name but leaves it to full-screen apps",
    async ({ key, altKey = false, metaKey = false, prompt, app }) => {
      const core = await createCore();
      const event = {
        code: key,
        key,
        repeat: false,
        shiftKey: false,
        ctrlKey: false,
        altKey,
        metaKey,
        isComposing: false,
        getModifierState: () => false,
      } as unknown as KeyboardEvent;
      const send = () =>
        terminalPromptNavigationData(core, event, "MacIntel") ?? core.encodeKey(event);

      expect(send()).toBe(prompt);
      core.write("\x1b[?1049h");
      expect(send()).toBe(app);
      core.write("\x1b[?1049l");
      expect(send()).toBe(prompt);
    },
  );

  it.each([
    { code: "Numpad1", key: "End", expected: "\x1b[F" },
    { code: "Numpad5", key: "Clear", expected: "\x1b[E" },
    { code: "Numpad8", key: "ArrowUp", expected: "\x1b[A" },
    { code: "NumpadDecimal", key: "Delete", expected: "\x1b[3~" },
    { mode: "\x1b[?1h", code: "Numpad8", key: "ArrowUp", expected: "\x1bOA" },
    { mode: "\x1b[>1u", code: "Numpad8", key: "ArrowUp", expected: "\x1b[57419u" },
    { mode: "\x1b=\x1b[?1035l", code: "Numpad8", key: "8", numLock: true, expected: "\x1bOx" },
    { mode: "\x1b[>1u", code: "Numpad8", key: "8", numLock: true, expected: "8" },
    { code: "", key: "Backspace", expected: "\x7f" },
    { code: "Unidentified", key: "Backspace", expected: "\x7f" },
    { code: "Backspace", key: "Backspace", expected: "\x7f" },
    { code: "CapsLock", key: "Escape", expected: "\x1b" },
    { code: "Escape", key: "CapsLock", expected: "" },
    { code: "", key: "a", expected: "a" },
    { code: "Backquote", key: "`", ctrlKey: true, expected: "\x00" },
    { mode: "\x1b[>1u", code: "Backquote", key: "`", ctrlKey: true, expected: "\x1b[96;5u" },
    { mode: "\x1b[>4;2m", code: "Backquote", key: "`", ctrlKey: true, expected: "\x1b[27;5;96~" },
    { code: "KeyI", key: "i", ctrlKey: true, expected: "\t" },
    { code: "BracketLeft", key: "[", ctrlKey: true, expected: "\x1b" },
    { code: "Digit2", key: "@", ctrlKey: true, shiftKey: true, expected: "\x00" },
    { code: "KeyM", key: "M", ctrlKey: true, capsLock: true, expected: "\r" },
    {
      code: "KeyM",
      key: "m",
      ctrlKey: true,
      shiftKey: true,
      capsLock: true,
      expected: "\x1b[109;5u",
    },
    { code: "KeyM", key: "m", ctrlKey: true, metaKey: true, expected: "\x1b[109;5u" },
    { code: "KeyA", key: "𐐀", expected: "𐐀" },
    { code: "", key: "Unidentified", expected: "" },
  ])(
    "encodes key $key with physical code '$code'",
    async ({
      mode = "",
      code,
      key,
      ctrlKey = false,
      shiftKey = false,
      metaKey = false,
      capsLock = false,
      numLock = false,
      expected,
    }) => {
      const core = await createCore();
      core.write(mode);
      const event = {
        code,
        key,
        repeat: false,
        shiftKey,
        ctrlKey,
        altKey: false,
        metaKey,
        isComposing: false,
        getModifierState: (modifier: string) =>
          (modifier === "NumLock" && numLock) || (modifier === "CapsLock" && capsLock),
      } as unknown as KeyboardEvent;

      expect(core.encodeKey(event)).toBe(expected);
    },
  );

  // smkx is what ncurses keypad(True) sends; a raw-mode parser such as Crossterm never does.
  it.each([
    { mode: "", ctrlKey: true, expected: "\x1b[13;5~" },
    { mode: "\x1b[?1h\x1b=", ctrlKey: true, expected: "\x1b[1;5R" },
    { mode: "\x1b[?1h\x1b=", shiftKey: true, expected: "\x1b[1;2R" },
    { mode: "\x1b[?1h\x1b=\x1b[?1l\x1b>", ctrlKey: true, expected: "\x1b[13;5~" },
    { mode: "\x1b[?1h\x1b=\x1b[>1u", ctrlKey: true, expected: "\x1b[13;5~" },
  ])(
    "encodes modified F3 as $expected after $mode",
    async ({ mode, ctrlKey = false, shiftKey = false, expected }) => {
      const core = await createCore();
      core.write(mode);
      const event = {
        code: "F3",
        key: "F3",
        repeat: false,
        shiftKey,
        ctrlKey,
        altKey: false,
        metaKey: false,
        isComposing: false,
        getModifierState: () => false,
      } as unknown as KeyboardEvent;

      expect(core.encodeKey(event)).toBe(expected);
    },
  );

  it.each(["", "\x1b[>1u"])("encodes macOS Option text with keyboard mode %j", async (mode) => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const core = await createCore();
    core.write(mode);
    const option = {
      code: "KeyL",
      key: "@",
      repeat: false,
      shiftKey: false,
      ctrlKey: false,
      altKey: true,
      metaKey: false,
      isComposing: false,
      getModifierState: () => false,
    } as unknown as KeyboardEvent;

    expect(core.encodeKey(option)).toBe("@");
    expect(core.encodeKey({ ...option, code: "KeyA", key: "Å", shiftKey: true })).toBe("Å");
  });

  it("formats wrapped Unicode selections without a sizing pass", async () => {
    const core = await createCore();
    core.write("abcdefghijkl日本\r\nlast");
    core.selectAll();
    const runtime = core["runtime"];
    using call = vi.spyOn(runtime, "call");
    expect(core.selectionText()).toBe("abcdefghijkl日本\nlast");
    expect(core.selectionText({ unwrap: false })).toBe("abcdefghijkl\n日本\nlast");
    expect(
      call.mock.calls.filter(([name]) => name.startsWith("ghostty_formatter_format")),
    ).toHaveLength(2);
    core.clearSelection();
    expect(core.selectionText()).toBe("");
  });

  it("formats scrollback across buffer growth and release", async () => {
    const core = await createCore();
    const log = "日本 👋\r\n".repeat(1_200) + "end";
    core.write(log);
    const runtime = core["runtime"];
    core.selectAll();
    expect(core.selectionText()).toBe(log.replaceAll("\r\n", "\n"));
    runtime.memory.grow(1);
    expect(core.selectionText()).toBe(log.replaceAll("\r\n", "\n"));
    core.clearSelection();
    core.setSelection({ x: 0, y: 2 }, { x: 2, y: 2 });
    expect(core.selectionText()).toBe("end");
  });

  it("reports the current selection range across repeated queries", async () => {
    const core = await createCore();
    core.write("abc\r\ndef");
    core.setSelection({ x: 0, y: 0 }, { x: 2, y: 0 });
    expect(core.selectionRange()).toMatchObject({ start: { x: 0, y: 0 }, end: { x: 2, y: 0 } });
    core.setSelection({ x: 1, y: 1 }, { x: 2, y: 1 });
    expect(core.selectionRange()).toMatchObject({ start: { x: 1, y: 1 }, end: { x: 2, y: 1 } });
    core.clearSelection();
    expect(core.selectionRange()).toBeNull();
  });

  it("maps points between viewport and screen across repeated conversions", async () => {
    const core = await createCore();
    core.write("a\r\nb\r\nc\r\nd\r\ne");
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(core.viewportPointToScreen(1, 0)).toEqual({ x: 1, y: 2 });
      expect(core.screenPointToViewport(3, 4)).toEqual({ x: 3, y: 2 });
    }
  });

  it("encodes Kitty keys with the keyboard layout active at keypress time", async () => {
    let layout = new Map([["KeyQ", "q"]]);
    const keyboard = Object.assign(new EventTarget(), {
      getLayoutMap: () => Promise.resolve(layout),
    });
    using _tracking = { [Symbol.dispose]: trackKeyboardLayout(keyboard, new EventTarget()) };
    await keyboard.getLayoutMap();
    const core = await createCore();
    core.write("\x1b[>1u");
    const event = {
      code: "KeyQ",
      key: "й",
      repeat: false,
      shiftKey: false,
      ctrlKey: true,
      altKey: false,
      metaKey: false,
      isComposing: false,
      getModifierState: () => false,
    } as unknown as KeyboardEvent;

    expect(core.encodeKey(event)).toBe("\x1b[113;5u");
    layout = new Map([["KeyQ", "й"]]);
    keyboard.dispatchEvent(new Event("layoutchange"));
    await keyboard.getLayoutMap();
    expect(core.encodeKey(event)).toBe("\x1b[1081;5u");
  });

  it("keeps the last keyboard layout when a focus refresh fails", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    let layout: Promise<Map<string, string>> = Promise.resolve(new Map([["KeyZ", "z"]]));
    const keyboard = { getLayoutMap: () => layout };
    const focusTarget = new EventTarget();
    using _tracking = { [Symbol.dispose]: trackKeyboardLayout(keyboard, focusTarget) };
    await layout;
    const core = await createCore();
    core.write("\x1b[>8u");
    layout = Promise.reject(new Error("Permission denied"));
    focusTarget.dispatchEvent(new Event("focus"));
    await layout.catch(() => undefined);
    const optionZ = {
      code: "KeyZ",
      key: "Ω",
      repeat: false,
      shiftKey: false,
      ctrlKey: false,
      altKey: true,
      metaKey: false,
      isComposing: false,
      getModifierState: () => false,
    } as unknown as KeyboardEvent;

    expect(core.encodeKey(optionZ)).toBe("\x1b[122;3u");
  });

  it("encodes key releases only while Kitty report-event-types is on", async () => {
    const core = await createCore();
    const keyA = {
      code: "KeyA",
      key: "a",
      repeat: false,
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      isComposing: false,
      getModifierState: () => false,
    } as unknown as KeyboardEvent;

    core.write("\x1b[>1u");
    expect(core.encodeKey(keyA, "release")).toBe("");
    core.write("\x1b[=3;1u");
    expect(core.encodeKey(keyA, "release")).toBe("\x1b[97;1:3u");
  });

  it("preserves styles, wide cells, and selection after WebAssembly memory grows", async () => {
    const core = await createCore();
    const runtime = core["runtime"];
    const grapheme = `e${"\u0301".repeat(64)}`;
    core.write(`\x1b[1;3;4;8;9;53;38;2;123;45;67;48;2;9;8;7m${grapheme}\x1b[0m界🙂`);
    const cells = core.snapshot().rowData[0]!.cells;
    expect(cells[0]).toEqual({
      text: grapheme,
      wide: 0,
      foreground: { r: 123, g: 45, b: 67 },
      background: { r: 9, g: 8, b: 7 },
      bold: true,
      italic: true,
      invisible: true,
      strikethrough: true,
      overline: true,
      underline: true,
      selected: false,
    });
    expect(cells.slice(1, 5).map(({ text, wide }) => ({ text, wide }))).toEqual([
      { text: "界", wide: 0 },
      { text: "", wide: GHOSTTY_CELL_WIDE.spacerTail },
      { text: "🙂", wide: 0 },
      { text: "", wide: GHOSTTY_CELL_WIDE.spacerTail },
    ]);

    runtime.memory.grow(1);
    core.setSelection({ x: 0, y: 0 }, { x: 2, y: 0 });
    expect(core.snapshot().rowData[0]!.cells[0]).toEqual({ ...cells[0], selected: true });
    core.clearSelection();
    expect(core.snapshot().rowData[0]!.cells[0]).toEqual(cells[0]);

    core.resetAndWrite("\x1b[2;7;38;2;40;100;200;48;2;12;34;56mC\x1b[0m");
    expect(core.snapshot().rowData[0]!.cells[0]).toMatchObject({
      text: "C",
      foreground: { r: 22, g: 59, b: 112 },
      background: { r: 40, g: 100, b: 200 },
      bold: false,
      underline: false,
      selected: false,
    });
  });

  it("reads unstyled cells in bulk and decodes only styled, wide, erased and selected cells", async () => {
    const { fn } = GhosttyRuntime.prototype;
    let decodedCells = 0;
    using _fn = vi.spyOn(GhosttyRuntime.prototype, "fn").mockImplementation(function (
      this: GhosttyRuntime,
      name,
    ) {
      const call = fn.call(this, name);
      if (name !== "ghostty_render_state_row_cells_get_multi") return call;
      return (...args) => {
        decodedCells += 1;
        return call(...args);
      };
    });
    const core = await createCore();
    core.write("a b\r\n\x1b[31mR\x1b[0m界x\r\n\x1b[44m\x1b[K");

    const [plain, mixed, erased] = core.snapshot().rowData;
    // R, 界 and its spacer tail, plus one decode for the 12 erased blue cells.
    expect(decodedCells).toBe(4);
    expect(plain!.text).toBe("a b");
    expect(plain!.cells.slice(0, 4).map(({ text }) => text)).toEqual(["a", " ", "b", ""]);
    expect(plain!.cells[3]).toEqual({
      text: "",
      wide: 0,
      foreground: { r: 255, g: 255, b: 255 },
      background: { r: 0, g: 0, b: 0 },
      bold: false,
      italic: false,
      invisible: false,
      strikethrough: false,
      overline: false,
      underline: false,
      selected: false,
    });
    expect(mixed!.cells.slice(0, 4).map(({ text, wide }) => ({ text, wide }))).toEqual([
      { text: "R", wide: 0 },
      { text: "界", wide: 0 },
      { text: "", wide: GHOSTTY_CELL_WIDE.spacerTail },
      { text: "x", wide: 0 },
    ]);
    expect(mixed!.cells[0]!.foreground).not.toEqual(mixed!.cells[3]!.foreground);
    expect(new Set(erased!.cells.map(({ background }) => JSON.stringify(background))).size).toBe(1);
    expect(erased!.cells[0]!.background).not.toEqual({ r: 0, g: 0, b: 0 });

    decodedCells = 0;
    core.setSelection({ x: 0, y: 0 }, { x: 1, y: 0 });
    const selected = core.snapshot().rowData[0]!;
    // The selection redraws every row; only the selected one goes through the iterator.
    expect(decodedCells).toBe(12 + 4);
    expect(selected.cells.slice(0, 3).map((cell) => cell.selected)).toEqual([true, true, false]);
  });

  it("decodes each styled ASCII run once and matches the per-cell iterator", async () => {
    const { fn } = GhosttyRuntime.prototype;
    let decodedCells = 0;
    using _fn = vi.spyOn(GhosttyRuntime.prototype, "fn").mockImplementation(function (
      this: GhosttyRuntime,
      name,
    ) {
      const call = fn.call(this, name);
      if (name !== "ghostty_render_state_row_cells_get_multi") return call;
      return (...args) => {
        decodedCells += 1;
        return call(...args);
      };
    });
    const core = await createCore();
    core.write(
      "\x1b[1;38;5;196mabcd\x1b[4;58;2;1;2;3;38;2;9;8;7mefgh\x1b[0;44m\x1b[K\x1b[0m\r\n" +
        "\x1b[2;3;7;48;5;4mxy界z\x1b[0m e\u0301\x1b[2;3;7;48;5;4mw\r\n" +
        "\x1b[9;53;8mst\x1b[0mu\x1b[9;53;8mvw\x1b[44m\x1b[K\x1b[0m",
    );

    const fast = core.snapshot().rowData.map((row) => ({ ...row, cells: [...row.cells] }));
    // abcd/efgh/erased: 3. xy, 界 + tail, z, é, w: 6. st, vw, erased: 3. Plain cells stay in bulk.
    expect(decodedCells, "decodes once per style run").toBe(12);
    expect(fast.map((row) => row.text)).toEqual(["abcdefgh", "xy界 z e\u0301w", "stuvw"]);

    core.selectAll();
    const iterated = core.snapshot().rowData;
    expect(fast).toEqual(
      iterated.map((row) => ({
        ...row,
        cells: row.cells.map((cell) => ({ ...cell, selected: false })),
      })),
    );
  });

  it("rebuilds the grid to the new shape when the terminal grows and shrinks", async () => {
    const core = await createCore();
    core.write("ab\r\ncd");
    const shape = () => {
      const { rowData } = core.snapshot();
      return { rows: rowData.length, cols: [...new Set(rowData.map((row) => row.cells.length))] };
    };
    expect(shape()).toEqual({ rows: 3, cols: [12] });
    core.resize(20, 6, 8, 16);
    expect(shape()).toEqual({ rows: 6, cols: [20] });
    core.resize(5, 2, 8, 16);
    expect(shape()).toEqual({ rows: 2, cols: [5] });
    expect(core.snapshot().rowData.map((row) => row.text)).toEqual(["ab", "cd"]);
  });

  it("reads SGR 58 underline colors from RGB and palette indexes", async () => {
    const core = await createCore();
    core.write("\x1b[4;58;2;1;2;3mA\x1b[58;5;196mB\x1b[59mC\x1b[24;58;2;9;9;9mD\x1b[0m");
    expect(
      core
        .snapshot()
        .rowData[0]!.cells.slice(0, 4)
        .map(({ text, underline, underlineColor }) => ({ text, underline, underlineColor })),
    ).toEqual([
      { text: "A", underline: true, underlineColor: { r: 1, g: 2, b: 3 } },
      { text: "B", underline: true, underlineColor: { r: 255, g: 0, b: 0 } },
      { text: "C", underline: true, underlineColor: undefined },
      { text: "D", underline: false, underlineColor: undefined },
    ]);
  });

  it("resolves foreground and background independently without retaining prior cell colors", async () => {
    const core = await createCore();
    core.write(
      "\x1b[38;2;123;45;67mF\x1b[39;48;2;9;8;7mB\x1b[0mD\x1b[38;2;12;34;56;48;2;78;90;123mC\x1b[0mE",
    );
    expect(
      core
        .snapshot()
        .rowData[0]!.cells.slice(0, 6)
        .map(({ text, foreground, background }) => ({ text, foreground, background })),
    ).toEqual([
      { text: "F", foreground: { r: 123, g: 45, b: 67 }, background: { r: 0, g: 0, b: 0 } },
      { text: "B", foreground: { r: 255, g: 255, b: 255 }, background: { r: 9, g: 8, b: 7 } },
      { text: "D", foreground: { r: 255, g: 255, b: 255 }, background: { r: 0, g: 0, b: 0 } },
      { text: "C", foreground: { r: 12, g: 34, b: 56 }, background: { r: 78, g: 90, b: 123 } },
      { text: "E", foreground: { r: 255, g: 255, b: 255 }, background: { r: 0, g: 0, b: 0 } },
      { text: "", foreground: { r: 255, g: 255, b: 255 }, background: { r: 0, g: 0, b: 0 } },
    ]);
  });

  it("paints ANSI colors from the theme palette and repaints them when the theme or a program changes colors", async () => {
    const core = await createCore();
    const theme = {
      foreground: { r: 255, g: 255, b: 255 },
      background: { r: 0, g: 0, b: 0 },
      cursor: { r: 255, g: 255, b: 255 },
    };
    const palette = Array.from({ length: 16 }, (_, index) => ({ r: index, g: 1, b: 2 }));
    core.write("\x1b[31mR\x1b[38;5;196mX\x1b[0m");
    core.setTheme({ ...theme, palette });
    let cells = core.snapshot().rowData[0]!.cells;
    expect(cells[0]!.foreground).toEqual({ r: 1, g: 1, b: 2 });
    expect(cells[1]!.foreground).toEqual({ r: 255, g: 0, b: 0 });

    core.setTheme({ ...theme, palette: palette.map((color) => ({ ...color, g: 9 })) });
    cells = core.snapshot().rowData[0]!.cells;
    expect(cells[0]!.foreground).toEqual({ r: 1, g: 9, b: 2 });
    expect(cells[1]!.foreground).toEqual({ r: 255, g: 0, b: 0 });

    // Inverse, default and explicit-background cells, cached before a program sets OSC 10/11.
    core.resetAndWrite("\x1b[7mI\x1b[0mD\x1b[48;2;9;8;7mB\x1b[0m\r\n");
    core.snapshot();
    const colors = () => {
      const { background, rowData } = core.snapshot();
      return {
        background,
        cells: rowData[0]!.cells
          .slice(0, 3)
          .map(({ foreground, background }) => ({ foreground, background })),
      };
    };
    const programForeground = { r: 17, g: 34, b: 51 };
    const programBackground = { r: 68, g: 85, b: 102 };
    const explicitBackground = { r: 9, g: 8, b: 7 };
    core.write("\x1b]10;rgb:11/22/33\x07\x1b]11;rgb:44/55/66\x07");
    expect(colors()).toEqual({
      background: programBackground,
      cells: [
        { foreground: programBackground, background: programForeground },
        { foreground: programForeground, background: programBackground },
        { foreground: programForeground, background: explicitBackground },
      ],
    });

    core.write("\x1b]110\x07\x1b]111\x07");
    expect(colors()).toEqual({
      background: theme.background,
      cells: [
        { foreground: theme.background, background: theme.foreground },
        { foreground: theme.foreground, background: theme.background },
        { foreground: theme.foreground, background: explicitBackground },
      ],
    });
  });

  it("preserves Unicode and split ANSI parser state across batched renderer reads", async () => {
    const [core, reference] = await Promise.all([createCore(), createCore()]);
    let state = createSession("");
    const first = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    writeTerminalOutputUpdate(core, first);
    let cursor = first.cursor;
    const reset = vi.spyOn(core, "resetAndWrite");
    const inputs = [
      `${"a".repeat(16_383)}🙂`,
      "\x1b[3",
      "1m",
      "e",
      "\u0301界🙂",
      "\x1b[0",
      "m\r\n",
      "\x1b]8;;https://t3.codes\x1b",
      "\\link",
      "\x1b]8;;\x1b",
      "\\\x1b[?1049h",
      "alternate",
      "\x1b[?1049l",
      "\r\nend",
    ];
    let received = "";
    for (const [index, data] of inputs.entries()) {
      state = append(state, data);
      if (index % 3 !== 0 && index !== inputs.length - 1) continue;
      const update = readTerminalOutputUpdate(state.output, cursor);
      if (update.type !== "append") throw new Error(`Expected append, received ${update.type}`);
      received += update.data;
      writeTerminalOutputUpdate(core, update);
      cursor = update.cursor;
    }

    reference.write(inputs.join(""));
    expect(received).toBe(inputs.join(""));
    expect(reset).not.toHaveBeenCalled();
    expect(core.snapshot()).toEqual(reference.snapshot());
  });

  it("batches drawing inside a synchronized frame without extending its deadline across a reopen", async () => {
    const core = await createCore();
    const reference = await createCore();
    const open = "\x1b[?2026h";
    const draw = "\x1b[1;1H\x1b[2K\x1b[32mhello\x1b[0m";
    const ended = vi.fn();
    core.write(open);
    const mode = vi.spyOn(core, "isSynchronizedOutput");
    core.write(draw.repeat(10) + "\x1b[?202", ended);
    expect(mode.mock.calls.length).toBeLessThanOrEqual(3);
    expect(ended).not.toHaveBeenCalled();
    core.write("6l" + draw + open, ended);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(core.isSynchronizedOutput()).toBe(true);
    reference.write(open + draw.repeat(10) + "\x1b[?2026l" + draw + open);
    expect(core.snapshot()).toEqual(reference.snapshot());
  });

  it("answers an OSC 11 background query with the theme background", async () => {
    const replies: string[] = [];
    const core = await createCore((data) => replies.push(data));
    core.setTheme({
      foreground: { r: 0, g: 0, b: 0 },
      background: { r: 255, g: 255, b: 255 },
      cursor: { r: 0, g: 0, b: 0 },
    });
    core.write("\x1b]11;?\x1b\\");
    expect(replies.join("")).toMatch(/^\x1b\]11;rgb:ffff\/ffff\/ffff(\x07|\x1b\\)$/);
  });

  it("answers a live VT query when batched reads cross a chunk compaction", async () => {
    const replies: string[] = [];
    const core = await createCore((data) => replies.push(data));
    core.write("\x1b[5n");
    expect(replies).toEqual(["\x1b[0n"]);
    replies.length = 0;

    let state = createSession("");
    const initial = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    writeTerminalOutputUpdate(core, initial);
    let cursor = initial.cursor;
    for (let index = 0; index < 1000; index += 1) {
      state = append(state, "x");
      const update = readTerminalOutputUpdate(state.output, cursor);
      writeTerminalOutputUpdate(core, update);
      cursor = update.cursor;
    }
    for (let index = 0; index < 24; index += 1) state = append(state, "x");
    state = append(state, "\x1b[5n");
    const update = readTerminalOutputUpdate(state.output, cursor);
    writeTerminalOutputUpdate(core, update);

    expect({ type: update.type, replies }).toEqual({ type: "append", replies: ["\x1b[0n"] });
  });

  it("pastes Windows CRLF clipboard text as one Enter per line", async () => {
    const core = await createCore();
    expect(core.encodePaste("echo one \\\r\n  two\r\n")).toBe("echo one \\\r  two\r");
  });

  it("bracket-pastes Windows CRLF clipboard text with one line break per line", async () => {
    const core = await createCore();
    core.write("\x1b[?2004h");
    expect(core.encodePaste("echo one \\\r\n  two")).toBe("\x1b[200~echo one \\\n  two\x1b[201~");
  });

  it("recovers a lagging renderer once from bounded output and resumes appending", async () => {
    const [core, reference] = await Promise.all([createCore(), createCore()]);
    let state = createSession("\x1b[31mold");
    const initial = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    writeTerminalOutputUpdate(core, initial);
    const reset = vi.spyOn(core, "resetAndWrite");
    const data = "line\r\n".repeat(8192);
    for (let index = 0; index < 16; index += 1) state = append(state, data);

    const recovery = readTerminalOutputUpdate(state.output, initial.cursor);
    if (recovery.type !== "reset") throw new Error(`Expected reset, received ${recovery.type}`);
    expect(new TextEncoder().encode(recovery.data).byteLength).toBe(
      DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
    );
    writeTerminalOutputUpdate(core, recovery);
    reference.resetAndWrite(recovery.data);
    expect(core.snapshot()).toEqual(reference.snapshot());

    state = append(state, "\r\nlatest");
    const next = readTerminalOutputUpdate(state.output, recovery.cursor);
    expect(next.type).toBe("append");
    writeTerminalOutputUpdate(core, next);
    reference.write("\r\nlatest");
    expect(reset).toHaveBeenCalledTimes(1);
    expect(core.snapshot()).toEqual(reference.snapshot());
  });

  it("replays the latest retained output when WASM arrives after several events", async () => {
    const pendingCore = createCore();
    let state = createSession("before");
    state = append(state, "\r\nduring ");
    state = append(state, "🙂 load");
    const core = await pendingCore;
    const first = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    writeTerminalOutputUpdate(core, first);
    const reference = await createCore();
    reference.resetAndWrite(terminalOutputText(state.output));
    const reset = vi.spyOn(core, "resetAndWrite");

    state = append(state, "\r\nafter");
    const next = readTerminalOutputUpdate(state.output, first.cursor);
    expect(next).toMatchObject({ type: "append", data: "\r\nafter" });
    writeTerminalOutputUpdate(core, next);
    reference.write("\r\nafter");
    expect(reset).not.toHaveBeenCalled();
    expect(core.snapshot()).toEqual(reference.snapshot());
  });

  it.each([
    {
      sequence: "title",
      beforeClear: "",
      pending: "\u001b]0;Build ",
      afterClear: "progress\u0007",
    },
    { sequence: "CSI", beforeClear: "\u001b[\n", pending: "\u001b[", afterClear: "m" },
  ])("resumes a split $sequence after clearing an attached terminal", async (row) => {
    const [core, reference] = await Promise.all([createCore(), createCore()]);
    let state = createSession(`old output\r\n${row.beforeClear}`);
    const initial = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    writeTerminalOutputUpdate(core, initial);

    const cleared = {
      type: "cleared",
      threadId: "terminal-stream-test",
      terminalId: "term-1",
      pendingControlSequence: row.pending,
    } as const;
    state = applyTerminalAttachStreamEvent(state, cleared);
    state = append(state, `${row.afterClear}ready\r\n`);
    writeTerminalOutputUpdate(core, readTerminalOutputUpdate(state.output, initial.cursor));

    reference.write("ready\r\n");
    expect(core.snapshot()).toEqual(reference.snapshot());
  });

  it("drops stale text in real Ghostty for a repeated snapshot, clear, restart, and a fresh attach", async () => {
    const [core, reference] = await Promise.all([createCore(), createCore()]);
    let state = createSession("hello");
    const initial = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    writeTerminalOutputUpdate(core, initial);
    let cursor = initial.cursor;

    const snapshot = {
      threadId: "terminal-stream-test",
      terminalId: "term-1",
      cwd: "/repo",
      worktreePath: null,
      status: "running" as const,
      pid: 456,
      history: "hello",
      exitCode: null,
      exitSignal: null,
      label: "Terminal",
      updatedAt: "2026-09-04T00:00:01.000Z",
    };
    const events = [
      { type: "snapshot", snapshot },
      { type: "cleared", threadId: snapshot.threadId, terminalId: snapshot.terminalId },
      { type: "restarted", threadId: snapshot.threadId, terminalId: snapshot.terminalId, snapshot },
    ] as const;
    for (const event of events) {
      core.write("\r\nstale local text");
      state = applyTerminalAttachStreamEvent(state, event);
      const update = readTerminalOutputUpdate(state.output, cursor);
      expect(update.type).toBe(event.type === "cleared" ? "append" : "reset");
      writeTerminalOutputUpdate(core, update);
      cursor = update.cursor;
      reference.resetAndWrite(event.type === "cleared" ? "" : "hello");
      expect(core.snapshot()).toEqual(reference.snapshot());
    }

    core.write("\r\nstale local text");
    state = createSession("hello");
    const reattached = readTerminalOutputUpdate(state.output, cursor);
    expect(reattached.type).toBe("reset");
    writeTerminalOutputUpdate(core, reattached);
    reference.resetAndWrite("hello");
    expect(core.snapshot()).toEqual(reference.snapshot());
  });

  it("keeps a running program's screen and input modes when its history is cleared", async () => {
    const replies: string[] = [];
    const core = await createCore((data) => replies.push(data));
    const modes = () => {
      replies.length = 0;
      core.write("\x1b[?u");
      return {
        alternateScreen: core.isAlternateScreen(),
        applicationCursorKeys: core.isApplicationCursorKeys(),
        mouseTracking: core.isMouseTracking(),
        kittyFlags: replies.join(""),
      };
    };
    let state = createSession("\x1b[?1049h\x1b[>7u\x1b[?1;1000;1006h");
    const initial = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    writeTerminalOutputUpdate(core, initial);
    const live = modes();
    expect(live).toEqual({
      alternateScreen: true,
      applicationCursorKeys: true,
      mouseTracking: true,
      kittyFlags: "\x1b[?7u",
    });

    state = applyTerminalAttachStreamEvent(state, {
      type: "cleared",
      threadId: "terminal-stream-test",
      terminalId: "term-1",
    });
    writeTerminalOutputUpdate(core, readTerminalOutputUpdate(state.output, initial.cursor));

    expect(modes()).toEqual(live);
  });
});

describe("GhosttyTerminalCore scrollback", () => {
  it("retains thousands of rows of scrollback", async () => {
    const core = await GhosttyTerminalCore.create(
      80,
      10,
      8,
      16,
      {
        foreground: { r: 255, g: 255, b: 255 },
        background: { r: 0, g: 0, b: 0 },
        cursor: { r: 255, g: 255, b: 255 },
      },
      () => {},
    );
    try {
      core.write(Array.from({ length: 1_200 }, (_, index) => `${index}\r\n`).join(""));
      const scrollbar = core.scrollbarState();
      // max_scrollback is a byte budget in the pinned ABI, not a row count.
      expect(scrollbar!.total - scrollbar!.len).toBeGreaterThan(1_000);
    } finally {
      core.dispose();
    }
  });

  it("scrolls by each delta and back to the bottom with one reused request", async () => {
    const core = await GhosttyTerminalCore.create(
      80,
      10,
      8,
      16,
      {
        foreground: { r: 255, g: 255, b: 255 },
        background: { r: 0, g: 0, b: 0 },
        cursor: { r: 255, g: 255, b: 255 },
      },
      () => {},
    );
    try {
      core.write(Array.from({ length: 100 }, (_, index) => `${index}\r\n`).join(""));
      const bottom = core.scrollbarState()!.offset;
      core.scroll(-5);
      expect(core.scrollbarState()!.offset).toBe(bottom - 5);
      core.scroll(-3);
      expect(core.scrollbarState()!.offset).toBe(bottom - 8);
      core.scrollToBottom();
      expect(core.scrollbarState()!.offset).toBe(bottom);
      core.scroll(-2);
      expect(core.scrollbarState()!.offset).toBe(bottom - 2);
    } finally {
      core.dispose();
    }
  });
});

describe("GhosttyTerminalCore mouse encoding", () => {
  it("clamps clicks past a narrower shared grid on a non-integer cell width", async () => {
    const cols = 10;
    const cellWidth = 8.4;
    const screenWidth = 520.5;
    const core = await GhosttyTerminalCore.create(
      cols,
      4,
      cellWidth,
      18,
      {
        foreground: { r: 255, g: 255, b: 255 },
        background: { r: 0, g: 0, b: 0 },
        cursor: { r: 255, g: 255, b: 255 },
      },
      () => {},
    );
    const press = (x: number) =>
      core.encodeMouse({
        action: "press",
        button: 1,
        mods: 0,
        x,
        y: 10,
        screenWidth,
        screenHeight: 80,
        cellWidth,
        cellHeight: 18,
        cols,
        rows: 4,
        paddingLeft: 4,
        paddingRight: 4,
        paddingTop: 4,
        paddingBottom: 4,
        anyButtonPressed: true,
      }).data;
    try {
      core.write("\x1b[?1000h\x1b[?1006h");
      expect(press(4 + (cols - 0.5) * cellWidth)).toBe(`\x1b[<0;${cols};1M`);
      expect(press(screenWidth - 1)).toBe(`\x1b[<0;${cols};1M`);
    } finally {
      core.dispose();
    }
  });

  it("reports the cell drawn under the pointer on a fractional grid", async () => {
    // The default 13px font measures a fractional 7.82666015625px cell; rows are 18px.
    const cellWidth = 7.82666015625;
    const cellHeight = 18;
    const core = await GhosttyTerminalCore.create(
      54,
      15,
      cellWidth,
      cellHeight,
      {
        foreground: { r: 255, g: 255, b: 255 },
        background: { r: 0, g: 0, b: 0 },
        cursor: { r: 255, g: 255, b: 255 },
      },
      () => {},
    );
    let cols = 54;
    const report = (
      x: number,
      y: number,
      paddingTop: number,
      screenWidth = 437,
      action: "press" | "release" = "press",
    ) =>
      core.encodeMouse({
        action,
        button: 1,
        mods: 0,
        x,
        y,
        screenWidth,
        screenHeight: 279,
        cellWidth,
        cellHeight,
        cols,
        rows: 15,
        paddingLeft: 4,
        paddingRight: 4,
        paddingTop,
        paddingBottom: 279 - paddingTop - 15 * cellHeight,
        anyButtonPressed: true,
      });
    const mouse = (...args: Parameters<typeof report>) => report(...args).data;
    try {
      core.write("\x1b[?1002h\x1b[?1006h");
      expect(mouse(218.5, 140, 4)).toBe("\x1b[<0;28;8M");
      expect(mouse(4 + 53.5 * cellWidth, 140, 4)).toBe("\x1b[<0;54;8M");
      expect(mouse(10, 4.5 + cellHeight + 0.2, 4.5)).toBe("\x1b[<0;1;2M");
      expect(mouse(304, 140, 4, 305)).toBe("\x1b[<0;37;8M");
      expect(mouse(500, 140, 4, 305, "release")).toBe("\x1b[<0;37;8m");
      core.write("\x1b[?1016h");
      expect(mouse(218.5, 22, 4.5)).toBe("\x1b[<0;215;17M");
      cols = 160;
      core.resize(cols, 15, cellWidth, cellHeight);
      core.write("\x1b[?1002;1006;1016l\x1b[?1000h");
      expect(report(4 + 99.5 * cellWidth, 140, 4, 1261)).toEqual({
        data: "\x1b[M \x84(",
        binary: true,
      });
    } finally {
      core.dispose();
    }
  });
});
