import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  applyTerminalAttachStreamEvent,
  INITIAL_TERMINAL_OUTPUT_CURSOR,
  nextTerminalAttachSeedState,
} from "@t3tools/client-runtime/state/terminal";
import { synchronizeTerminalSession } from "../../components/ThreadTerminalDrawer";
import { webGhosttyHost } from "./host";

import {
  GhosttyTerminalCore,
  type GhosttyCell,
  type GhosttyRow,
} from "@t3tools/terminal-ghostty/core";
import { extractTerminalLinks } from "@t3tools/terminal-ghostty/links";
import {
  advanceTerminalSelectionClickSequence,
  applyTerminalCopyEvent,
  isTerminalCopyShortcut,
  resolveTerminalMouseData,
  terminalLinkAtPositionWithRange,
  terminalWheelDeltaRows,
  GhosttyTerminalSurface,
  type GhosttyTerminalSurfaceOptions,
} from "@t3tools/terminal-ghostty/surface";

vi.mock("@t3tools/terminal-ghostty/vendor/ghostty-vt.wasm?url", async () => ({
  default: (await import("@t3tools/terminal-ghostty/vendor/ghostty-vt.wasm?inline")).default,
}));
vi.mock("@t3tools/terminal-ghostty/vendor/ghostty-write-pty.wasm?url&no-inline", async () => ({
  default: (await import("@t3tools/terminal-ghostty/vendor/ghostty-write-pty.wasm?inline")).default,
}));
vi.mock("@t3tools/terminal-ghostty/links", async (importOriginal) => {
  const links = await importOriginal<typeof import("@t3tools/terminal-ghostty/links")>();
  return { ...links, extractTerminalLinks: vi.fn(links.extractTerminalLinks) };
});

describe("GhosttyTerminalSurface visibility", () => {
  const surfaces = new Set<GhosttyTerminalSurface>();

  function key(
    surface: GhosttyTerminalSurface,
    key: string,
    code: string,
    modifiers: Partial<
      Pick<
        KeyboardEvent,
        | "altKey"
        | "ctrlKey"
        | "metaKey"
        | "shiftKey"
        | "isComposing"
        | "repeat"
        | "keyCode"
        | "getModifierState"
      >
    > = {},
    type = "keydown",
    target: EventTarget = surface.input,
  ) {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      key,
      code,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      repeat: false,
      keyCode: 0,
      getModifierState: () => false,
      ...modifiers,
    });
    target.dispatchEvent(event);
    return event;
  }

  function createHarness() {
    vi.useFakeTimers();
    const frames = new Map<number, FrameRequestCallback>();
    const resizeTargets = new Map<(entries: { target: Element }[]) => void, Set<Element>>();
    const paint = vi.fn((_operation: string, _args: ReadonlyArray<unknown>) => {});
    const setTransform = vi.fn((..._args: number[]) => {});
    let frameId = 0;
    // A layout read after a DOM write in the same task forces a synchronous browser layout.
    const layout = { dirty: false, forced: 0 };
    const readLayout = <T>(value: T) => {
      if (layout.dirty) layout.forced += 1;
      layout.dirty = false;
      return value;
    };
    const requestFrame = vi.fn((callback: FrameRequestCallback) => {
      frames.set(++frameId, callback);
      return frameId;
    });

    class TerminalTestElement extends EventTarget {
      style = new Proxy<Record<string, string>>(
        {},
        {
          set(target, property: string, value: string) {
            layout.dirty = true;
            target[property] = value;
            return true;
          },
        },
      );
      parentElement: TerminalTestElement | null = null;
      width = 300;
      height = 150;
      value = "";
      selectionStart = 0;
      selectionEnd = 0;
      className = "";
      id = "";
      children: TerminalTestElement[] = [];
      readonly attributes = new Map<string, string>();
      private readonly captures = new Set<number>();
      private text = "";
      private isHidden = false;

      get clientWidth() {
        return readLayout(168);
      }
      get clientHeight() {
        return readLayout(104);
      }
      get textContent() {
        return this.text;
      }
      set textContent(text: string) {
        layout.dirty = true;
        this.text = text;
      }
      get hidden() {
        return this.isHidden;
      }
      set hidden(hidden: boolean) {
        layout.dirty = true;
        this.isHidden = hidden;
      }
      setAttribute(name: string, value: string) {
        layout.dirty = true;
        this.attributes.set(name, value);
      }
      setSelectionRange(start: number, end: number) {
        this.selectionStart = start;
        this.selectionEnd = end;
      }
      append(...children: TerminalTestElement[]) {
        for (const child of children) child.parentElement = this;
      }
      replaceChildren(...children: TerminalTestElement[]) {
        this.children = children;
        this.append(...children);
      }
      remove() {
        this.parentElement = null;
      }
      getContext() {
        return context;
      }
      get ownerDocument() {
        return fakeDocument;
      }
      focus() {
        fakeDocument.activeElement = this;
        this.dispatchEvent(new Event("focus"));
      }
      setPointerCapture(pointerId: number) {
        this.captures.add(pointerId);
      }
      hasPointerCapture(pointerId: number) {
        return this.captures.has(pointerId);
      }
      releasePointerCapture(pointerId: number) {
        this.captures.delete(pointerId);
      }
      getBoundingClientRect() {
        return readLayout({ left: 0, top: 0, right: 168, bottom: 104, width: 168, height: 104 });
      }
    }

    const elements: TerminalTestElement[] = [];
    const canvas = new TerminalTestElement();
    const mount = new TerminalTestElement();
    const context = {
      canvas,
      beginPath() {},
      clip() {},
      getTransform: () => ({ a: 1, d: 1 }),
      rect() {},
      resetTransform() {},
      restore() {},
      save() {},
      setTransform,
      fillRect: (...args: number[]) => paint("fillRect", args),
      strokeRect: (...args: number[]) => paint("strokeRect", args),
      fillText: (...args: [string, number, number, number?]) => paint("fillText", args),
      measureText: (text: string) => ({
        width: text.length * 8,
        actualBoundingBoxAscent: 9,
        actualBoundingBoxDescent: 3,
      }),
    };
    const fakeDocument = {
      activeElement: null as TerminalTestElement | null,
      createElement: (tag: string) => {
        if (tag === "canvas") return canvas;
        const element = new TerminalTestElement();
        elements.push(element);
        return element;
      },
      fonts: Object.assign(new EventTarget(), { load: async () => [], add() {} }),
      get defaultView() {
        return window;
      },
    };
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal(
      "window",
      // Tests stub `navigator` after the harness is made, so the window reads it when asked.
      Object.defineProperty(
        Object.assign(new EventTarget(), {
          devicePixelRatio: 1,
          innerHeight: 104,
          requestAnimationFrame: requestFrame,
          cancelAnimationFrame: (id: number) => frames.delete(id),
          setTimeout,
          clearTimeout,
          setInterval,
          clearInterval,
          matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
        }),
        "navigator",
        { get: () => navigator },
      ),
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly callback: (entries: { target: Element }[]) => void) {
          resizeTargets.set(callback, new Set());
        }
        observe(target: Element) {
          resizeTargets.get(this.callback)?.add(target);
        }
        unobserve(target: Element) {
          resizeTargets.get(this.callback)?.delete(target);
        }
        disconnect() {
          resizeTargets.delete(this.callback);
        }
      },
    );
    Object.assign(window, { ResizeObserver });
    const snapshot = vi.spyOn(GhosttyTerminalCore.prototype, "snapshot");
    const onData = vi.fn<(data: string) => void>();

    return {
      canvas,
      mount,
      frames,
      paint,
      setTransform,
      requestFrame,
      snapshot,
      onData,
      layout,
      elements,
      get renderedSnapshot() {
        const result = snapshot.mock.results.at(-1);
        if (result?.type !== "return") throw new Error("No terminal snapshot was rendered");
        return result.value;
      },
      flushFrame() {
        const queued = [...frames.values()];
        frames.clear();
        // The browser lays out between frames, so a frame starts clean.
        layout.dirty = false;
        for (const callback of queued) callback(0);
      },
      resize() {
        for (const [callback, targets] of resizeTargets) {
          callback([...targets].map((target) => ({ target })));
        }
      },
      pointer(
        type: string,
        clientX: number,
        buttons: number,
        modifiers: boolean | Partial<Pick<MouseEvent, "ctrlKey" | "metaKey" | "shiftKey">> = {},
        button = 0,
        clientY = 5,
      ) {
        canvas.dispatchEvent(
          Object.assign(
            Object.defineProperty(new Event(type, { cancelable: true }), "timeStamp", {
              value: 0,
            }),
            {
              clientX,
              clientY,
              pointerId: 1,
              button,
              buttons,
              ...(typeof modifiers === "boolean" ? { shiftKey: modifiers } : modifiers),
            },
          ),
        );
      },
      touch(type: string, clientY: number, pointerId = 2) {
        canvas.dispatchEvent(
          Object.assign(new Event(type, { cancelable: true }), {
            clientX: 40,
            clientY,
            pointerId,
            pointerType: "touch",
            isPrimary: pointerId === 2,
            button: 0,
            buttons: type === "pointerup" ? 0 : 1,
            shiftKey: false,
          }),
        );
      },
      async create(options: Partial<GhosttyTerminalSurfaceOptions> = {}) {
        const surface = await GhosttyTerminalSurface.create(mount as unknown as HTMLElement, {
          host: webGhosttyHost,
          theme: {
            foreground: { r: 255, g: 255, b: 255 },
            background: { r: 0, g: 0, b: 0 },
            cursor: { r: 255, g: 255, b: 255 },
          },
          onData,
          onBinary() {},
          onReply: onData,
          onResize() {},
          onSelectionChange() {},
          beforeKey: () => false,
          onLinkActivate() {},
          ...options,
          get visible() {
            return options.visible ?? true;
          },
        });
        surfaces.add(surface);
        return surface;
      },
    };
  }

  afterEach(() => {
    for (const surface of surfaces) surface.dispose();
    surfaces.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("exposes rendered text for browse mode without leaking concealed cells", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("界ok\r\n\x1b[8msecret\x1b[28m!");
    harness.flushFrame();
    const output = harness.mount.children.find((child) => child.className === "sr-only");
    expect(output?.textContent).toBe("界ok\n      !");
    const wrapped = "x".repeat(harness.renderedSnapshot.cols + 1);
    surface.resetAndWrite(wrapped);
    harness.flushFrame();
    expect(output?.textContent).toBe(wrapped);
  });

  it("releases the canvas backing while hidden and repaints everything on show", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("visible");
    harness.flushFrame();
    expect([harness.canvas.width, harness.canvas.height]).toEqual([168, 104]);

    surface.setVisible(false);
    harness.paint.mockClear();
    expect([harness.canvas.width, harness.canvas.height]).toEqual([0, 0]);

    // Output, layout reads, font/theme changes and resize observers while hidden must not
    // reallocate the backing store.
    expect(surface.fit()).toBe(false);
    surface.write("hidden");
    surface.setTheme({
      foreground: { r: 255, g: 255, b: 255 },
      background: { r: 0, g: 0, b: 0 },
      cursor: { r: 255, g: 255, b: 255 },
    });
    await surface.setFont({ size: 14 });
    harness.flushFrame();
    harness.resize();
    expect([harness.canvas.width, harness.canvas.height]).toEqual([0, 0]);
    expect(harness.paint).not.toHaveBeenCalled();

    // Showing again restores the backing store and paints the output written while hidden.
    surface.setVisible(true);
    expect([harness.canvas.width, harness.canvas.height]).toEqual([168, 104]);
    const paintedText = harness.paint.mock.calls
      .filter(([operation]) => operation === "fillText")
      .map(([, args]) => String(args[0]))
      .join("");
    expect(paintedText).toContain("hidden");
  });

  it("keeps the last painted frame through an animated hide and releases it on demand", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("visible");
    harness.flushFrame();
    expect([harness.canvas.width, harness.canvas.height]).toEqual([168, 104]);

    surface.setVisible(false, { preserveCanvas: true });
    expect([harness.canvas.width, harness.canvas.height]).toEqual([168, 104]);
    harness.paint.mockClear();

    // Output and layout changes while hidden neither paint nor reallocate the preserved frame.
    surface.write("hidden");
    surface.setTheme({
      foreground: { r: 255, g: 255, b: 255 },
      background: { r: 0, g: 0, b: 0 },
      cursor: { r: 255, g: 255, b: 255 },
    });
    harness.flushFrame();
    expect(surface.fit()).toBe(false);
    expect(harness.paint).not.toHaveBeenCalled();
    expect([harness.canvas.width, harness.canvas.height]).toEqual([168, 104]);

    // The close transition ended: release the backing store.
    surface.releaseCanvasBacking();
    expect([harness.canvas.width, harness.canvas.height]).toEqual([0, 0]);

    // A rapid hide -> show reversal repaints the frame without reallocating or blanking.
    surface.setVisible(true);
    surface.setVisible(false, { preserveCanvas: true });
    surface.setVisible(true);
    expect([harness.canvas.width, harness.canvas.height]).toEqual([168, 104]);
    const paintedText = harness.paint.mock.calls
      .filter(([operation]) => operation === "fillText")
      .map(([, args]) => String(args[0]))
      .join("");
    expect(paintedText).toContain("hidden");

    // A late release after the panel reopened must not clear the visible canvas.
    surface.releaseCanvasBacking();
    expect([harness.canvas.width, harness.canvas.height]).toEqual([168, 104]);
  });

  it("repaints the committed frame at the new DPR when synchronized output is still open", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("committed");
    harness.flushFrame();
    expect([harness.canvas.width, harness.canvas.height]).toEqual([168, 104]);

    surface.setVisible(false);
    expect([harness.canvas.width, harness.canvas.height]).toEqual([0, 0]);
    surface.write("\x1b[?2026h\r\x1b[2Kpartial");
    // Find reads the partial group, but it must not replace the committed frame.
    const matches = surface.findMatches("partial");
    expect(matches).toHaveLength(1);
    surface.revealMatch(matches[0]!, "partial");
    Object.assign(window, { devicePixelRatio: 2 });
    harness.paint.mockClear();
    harness.setTransform.mockClear();

    surface.setVisible(true);
    expect([harness.canvas.width, harness.canvas.height]).toEqual([336, 208]);
    expect(harness.setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);
    const paintedText = () =>
      harness.paint.mock.calls
        .filter(([operation]) => operation === "fillText")
        .map(([, args]) => String(args[0]))
        .join("");
    expect(paintedText()).toContain("committed");
    expect(paintedText()).not.toContain("partial");

    // Closing the synchronized group reveals the rows it buffered.
    harness.paint.mockClear();
    surface.write("\x1b[?2026l");
    harness.flushFrame();
    expect(paintedText()).toContain("partial");
    expect(paintedText()).not.toContain("committed");
  });

  it("does not paint partial synchronized output before any frame has been committed", async () => {
    const harness = createHarness();
    const surface = await harness.create({ visible: false });
    expect([harness.canvas.width, harness.canvas.height]).toEqual([0, 0]);
    surface.write("\x1b[?2026hpartial");
    harness.paint.mockClear();

    surface.setVisible(true);
    expect([harness.canvas.width, harness.canvas.height]).toEqual([0, 0]);
    expect(harness.paint).not.toHaveBeenCalled();

    surface.write("\x1b[?2026l");
    harness.flushFrame();
    expect([harness.canvas.width, harness.canvas.height]).toEqual([168, 104]);
    const paintedText = harness.paint.mock.calls
      .filter(([operation]) => operation === "fillText")
      .map(([, args]) => String(args[0]))
      .join("");
    expect(paintedText).toContain("partial");
  });

  it("keeps the committed prompt position when an open synchronized group adds scrollback", async () => {
    const harness = createHarness();
    Object.defineProperty(harness.mount, "clientHeight", { get: () => 300 });
    const surface = await harness.create();
    surface.setSharedGrid({ cols: 20, rows: 4 });
    harness.paint.mockClear();
    surface.write("prompt");
    harness.flushFrame();
    const promptY = () =>
      harness.paint.mock.calls.find(
        ([operation, args]) => operation === "fillText" && String(args[0]).includes("prompt"),
      )?.[1]?.[2];
    const committedY = promptY();
    const committedInputTop = surface.input.style.top;
    expect(committedY).toBeTypeOf("number");

    surface.setVisible(false);
    // An unfinished synchronized update that overflows into scrollback must not shift the
    // committed frame's origin relative to the input element on show.
    surface.write(`\x1b[?2026h${"line\r\n".repeat(40)}tail`);
    harness.paint.mockClear();

    surface.setVisible(true);
    expect(promptY()).toBe(committedY);
    expect(surface.input.style.top).toBe(committedInputTop);

    harness.paint.mockClear();
    surface.write("\x1b[?2026l");
    harness.flushFrame();
    const tailY = harness.paint.mock.calls.find(
      ([operation, args]) => operation === "fillText" && String(args[0]).includes("tail"),
    )?.[1]?.[2];
    expect(tailY).toBeTypeOf("number");
    // Once committed, scrollback anchors the 4-row shared grid to the bottom of the 300px mount.
    expect(Number.parseFloat(surface.input.style.top)).toBeGreaterThan(
      Number.parseFloat(committedInputTop) + 150,
    );
  });

  it("repositions the input after a hidden font change during an open synchronized group", async () => {
    const harness = createHarness();
    Object.defineProperty(harness.mount, "clientHeight", { get: () => 400 });
    const surface = await harness.create();
    surface.setSharedGrid({ cols: 20, rows: 12 });
    surface.write("\r\n".repeat(4) + "prompt");
    harness.flushFrame();
    const beforeTop = Number.parseFloat(surface.input.style.top);

    surface.setVisible(false);
    await surface.setFont({ size: 24 });
    surface.write("\x1b[?2026hpartial");

    surface.setVisible(true);
    const afterTop = Number.parseFloat(surface.input.style.top);
    expect(afterTop).toBeGreaterThan(beforeTop);
  });

  it("ignores unfinished OSC 8 hyperlinks while displaying a committed synchronized frame", async () => {
    const harness = createHarness();
    const onLinkActivate = vi.fn();
    const surface = await harness.create({
      canActivateLink: () => true,
      onLinkActivate,
    });
    surface.write("plain");
    harness.flushFrame();

    surface.setVisible(false);
    surface.write(
      "\x1b[?2026h\x1b[2J\x1b[H\x1b]8;;https://unfinished.example\x1b\\linked\x1b]8;;\x1b\\",
    );
    surface.setVisible(true);

    harness.pointer("pointermove", 12, 0, { metaKey: true, ctrlKey: true });
    harness.pointer("pointerdown", 12, 1, { metaKey: true, ctrlKey: true });
    harness.pointer("pointerup", 12, 0, { metaKey: true, ctrlKey: true });
    expect(onLinkActivate).not.toHaveBeenCalled();

    surface.write("\x1b[?2026l");
    harness.flushFrame();
    harness.pointer("pointerdown", 24, 1);
    harness.pointer("pointerup", 24, 0);
    expect(onLinkActivate).toHaveBeenCalledWith("https://unfinished.example", expect.anything());
  });

  it("holds the cursor's line and caret in the focused input, but never while text arrives in it", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    const input = surface.input as unknown as {
      value: string;
      selectionStart: number;
      selectionEnd: number;
    };
    const description = harness.mount.children.find((child) => child.id.length > 0);
    const announcement = harness.mount.children.filter((child) => child.className === "sr-only")[1];
    surface.focus();
    surface.write("$ echo hi");
    harness.flushFrame();
    // Nothing says a hardware keyboard is in use yet, so the line is the input's description.
    expect([input.value, description?.textContent]).toEqual(["", "$ echo hi"]);

    key(surface, "ArrowLeft", "ArrowLeft");
    surface.write("\b");
    harness.flushFrame();
    expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(["$ echo hi", 8, 8]);
    expect(description?.textContent).toBe("");
    expect(announcement?.textContent).toBe("");

    // History recall redraws the line; a trailing space before the cursor is part of it.
    key(surface, "ArrowUp", "ArrowUp");
    surface.write("\r\x1b[K$ echo 界 ");
    harness.flushFrame();
    expect([input.value, input.selectionStart]).toEqual(["$ echo 界 ", 9]);
    // The redraw comes after the key, so the recalled line is announced; later output is not.
    expect(announcement?.textContent).toBe("$ echo 界 ");
    surface.write("x");
    harness.flushFrame();
    expect(announcement?.textContent).toBe("$ echo 界 ");
    key(surface, "x", "KeyX");
    expect(announcement?.textContent).toBe("");

    // A soft-wrapped command is one line.
    const wrapped = "x".repeat(harness.renderedSnapshot.cols + 2);
    surface.resetAndWrite(wrapped);
    harness.flushFrame();
    expect([input.value, input.selectionStart]).toEqual([wrapped, wrapped.length]);

    // Text typed through the textarea (AltGr, dictation, emoji) lands in an empty buffer.
    surface.input.dispatchEvent(new Event("beforeinput"));
    expect(input.value).toBe("");
    input.value = "@";
    surface.input.dispatchEvent(new Event("input"));
    expect(harness.onData.mock.calls.at(-1)).toEqual(["@"]);
    surface.write("@");
    harness.flushFrame();
    expect(input.value).toBe(`${wrapped}@`);

    // An on-screen keyboard or IME gets the empty buffer back and keeps it.
    key(surface, "Unidentified", "", { keyCode: 229 });
    expect(input.value).toBe("");
    surface.write("y");
    harness.flushFrame();
    expect([input.value, description?.textContent]).toEqual(["", `${wrapped}@y`]);

    key(surface, "ArrowLeft", "ArrowLeft");
    harness.flushFrame();
    expect(input.value).toBe(`${wrapped}@y`);
    surface.input.dispatchEvent(new Event("blur"));
    harness.flushFrame();
    expect([input.value, description?.textContent]).toEqual(["", ""]);
  });

  it("announces a recalled line redrawn over several frames, but not a full-screen program", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    const announcement = harness.mount.children.filter((child) => child.className === "sr-only")[1];
    surface.focus();
    surface.write("> ");
    harness.flushFrame();

    // Cursor-home and erase can each land in their own frame before the redraw.
    key(surface, "ArrowUp", "ArrowUp");
    surface.write("\x1b[1G");
    harness.flushFrame();
    surface.write("\x1b[0J");
    harness.flushFrame();
    expect(announcement?.textContent).toBe("");
    surface.write("> echo hi\x1b[10G");
    harness.flushFrame();
    expect(announcement?.textContent).toBe("> echo hi");

    key(surface, "ArrowUp", "ArrowUp");
    surface.write("\x1b[?1049hvim");
    harness.flushFrame();
    expect(announcement?.textContent).toBe("");
  });

  it("preserves shell Ctrl+A and ordinary application navigation", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    key(surface, "a", "KeyA", { ctrlKey: true });
    key(surface, "PageUp", "PageUp");
    key(surface, "PageDown", "PageDown");
    key(surface, "Home", "Home");
    key(surface, "End", "End");
    expect(harness.onData.mock.calls.map(([data]) => data)).toEqual([
      "\x01",
      "\x1b[5~",
      "\x1b[6~",
      "\x1b[H",
      "\x1b[F",
    ]);
    expect(surface.hasSelection()).toBe(false);
  });

  it("shows IME preedit at the cursor and sends only the committed text", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create();
    surface.focus();
    surface.write("ab");
    harness.flushFrame();
    const input = surface.input as unknown as { value: string; style: Record<string, string> };

    surface.input.dispatchEvent(new Event("compositionstart"));
    input.value = "にほ";
    surface.input.dispatchEvent(new Event("input"));
    harness.flushFrame();
    expect(input.style.opacity).toBe("1");
    expect(input.style.left).toBe(`${4 + 2 * 8}px`);
    expect(input.style.width).toBe("17px");
    expect(harness.onData).not.toHaveBeenCalled();

    input.value = "日本";
    surface.input.dispatchEvent(Object.assign(new Event("compositionend"), { data: "日本" }));
    expect(input.style.opacity).toBe("0");
    expect(harness.onData.mock.calls.map(([data]) => data)).toEqual(["日本"]);
  });

  it("copies on Ctrl+Shift+C when a non-Latin layout reports another letter on KeyC", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    Object.assign(surface.input, { select() {} });
    const execCommand = vi.fn(() => true);
    Object.assign(document, { execCommand });
    surface.write("SELECTED_OUTPUT");
    surface.selectAll();
    const format = vi.spyOn(GhosttyTerminalCore.prototype, "selectionText");
    // Russian layout: Cyrillic Es (U+0421) on the physical C key.
    key(surface, "С", "KeyC", { ctrlKey: true, shiftKey: true });
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(format).toHaveBeenCalledTimes(1);

    format.mockClear();
    const setData = vi.fn();
    surface.input.dispatchEvent(
      Object.assign(new Event("copy", { cancelable: true }), {
        clipboardData: { setData },
      }),
    );
    expect(setData).toHaveBeenCalledWith("text/plain", "SELECTED_OUTPUT");
    expect(format).toHaveBeenCalledTimes(1);
    expect(harness.onData).not.toHaveBeenCalled();
  });

  it("sends Ctrl+Alt+C to the terminal program even with a selection", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    Object.assign(surface.input, { select() {} });
    surface.write("selected");
    surface.selectAll();
    key(surface, "c", "KeyC", { ctrlKey: true, altKey: true });
    expect(harness.onData.mock.calls).toEqual([["\x1b\x03"]]);
    expect(surface.getSelection()).toBe("selected");
  });

  it("sends nothing for Ctrl+Shift+C or Ctrl+Insert without a selection but keeps Ctrl+C", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    key(surface, "C", "KeyC", { ctrlKey: true, shiftKey: true });
    key(surface, "Insert", "Insert", { ctrlKey: true });
    expect(harness.onData).not.toHaveBeenCalled();
    key(surface, "c", "KeyC", { ctrlKey: true });
    key(surface, "Insert", "Insert", { ctrlKey: true, altKey: true });
    expect(harness.onData.mock.calls.map(([data]) => data)).toEqual(["\x03", "\x1b[2;7~"]);
  });

  it("sends nothing for Cmd+C on macOS without a selection", async () => {
    vi.stubGlobal("navigator", { platform: "MacIntel" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    key(surface, "c", "KeyC", { metaKey: true });
    expect(harness.onData).not.toHaveBeenCalled();
  });

  it("reports Kitty releases only for presses encoded by this surface", async () => {
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    surface.write("\x1b[>11u");

    key(surface, "a", "KeyA");
    key(surface, "a", "KeyA", {}, "keyup");
    key(surface, "Control", "ControlLeft", { ctrlKey: true });
    // App capture stops Ctrl+D before it reaches the terminal input.
    key(surface, "d", "KeyD", { ctrlKey: true }, "keydown", window);
    key(surface, "d", "KeyD", { ctrlKey: true }, "keyup");
    key(surface, "Control", "ControlLeft", {}, "keyup");

    expect(harness.onData.mock.calls.map(([data]) => data)).toEqual([
      "\x1b[97u",
      "\x1b[97;1:3u",
      "\x1b[57442;5u",
      "\x1b[57442;1:3u",
    ]);
  });

  it("keeps mouse clicks in the shared grid when the local pane is wider", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.setSharedGrid({ cols: 10, rows: 4 });
    surface.write("\x1b[?1000h\x1b[?1006h");
    harness.flushFrame();
    harness.pointer("pointerdown", 125, 1);
    harness.pointer("pointerup", 125, 0);
    expect(harness.onData.mock.calls).toEqual([["\x1b[<0;10;1M"], ["\x1b[<0;10;1m"]]);
  });

  it("reports focus transitions only while DEC 1004 is enabled", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create();
    const blur = () => surface.input.dispatchEvent(new Event("blur"));
    const reports = () => harness.onData.mock.calls.map(([data]) => data);

    surface.write("\x1b[?1004h");
    surface.focus();
    surface.focus();
    blur();
    blur();
    expect(reports()).toEqual(["\x1b[I", "\x1b[O"]);

    harness.onData.mockClear();
    surface.write("\x1b[?1004l");
    surface.focus();
    blur();
    expect(reports()).toEqual([]);
  });

  function paste(surface: GhosttyTerminalSurface, text: string) {
    surface.input.dispatchEvent(
      Object.assign(new Event("paste", { cancelable: true }), {
        clipboardData: { getData: () => text },
      }),
    );
  }

  it.each([
    { first: "native", platform: "MacIntel", chord: { metaKey: true } },
    { first: "clipboard", platform: "MacIntel", chord: { metaKey: true } },
    { first: "unsupported permission", platform: "MacIntel", chord: { metaKey: true } },
    { first: "native", platform: "Win32", chord: { ctrlKey: true } },
  ])("pastes once when $first arrives first on $platform", async ({ first, platform, chord }) => {
    const harness = createHarness();
    const read = Promise.resolve("echo hi");
    const readText = vi.fn(() => read);
    vi.stubGlobal("navigator", {
      platform,
      clipboard: { readText },
      permissions: {
        query: () =>
          first === "unsupported permission"
            ? Promise.reject(new TypeError("Unsupported permission"))
            : Promise.resolve({ state: "granted" }),
      },
    });
    const surface = await harness.create({ beforeKey: () => true });

    key(surface, "v", "KeyV", chord);
    if (first === "native") paste(surface, "echo hi");
    await vi.advanceTimersByTimeAsync(0);
    await read;
    if (first !== "native") paste(surface, "echo hi");

    expect(harness.onData.mock.calls).toEqual([["echo hi"]]);
    // Firefox and Safari answer a read with a focus-stealing Paste prompt.
    expect(readText).toHaveBeenCalledTimes(first === "clipboard" ? 1 : 0);
  });

  it("does not paste on Alt+Shift+Insert or Ctrl+Alt+Shift+V", async () => {
    const readText = vi.fn(() => Promise.resolve("clipboard text"));
    vi.stubGlobal("navigator", {
      platform: "Linux x86_64",
      clipboard: { readText },
      permissions: { query: async () => ({ state: "granted" }) },
    });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    key(surface, "Insert", "Insert", { altKey: true, shiftKey: true });
    key(surface, "V", "KeyV", { altKey: true, ctrlKey: true, shiftKey: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(readText).not.toHaveBeenCalled();
    key(surface, "Insert", "Insert", { shiftKey: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.onData).toHaveBeenCalledWith("clipboard text");
  });

  it("does not paste on Cmd+Alt+V or Cmd+Ctrl+V on macOS", async () => {
    const readText = vi.fn(() => Promise.resolve("clipboard text"));
    vi.stubGlobal("navigator", {
      platform: "MacIntel",
      clipboard: { readText },
      permissions: { query: async () => ({ state: "granted" }) },
    });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    key(surface, "\u221a", "KeyV", { metaKey: true, altKey: true });
    key(surface, "v", "KeyV", { metaKey: true, ctrlKey: true });
    key(surface, "V", "KeyV", { metaKey: true, ctrlKey: true, shiftKey: true });
    key(surface, "\u221a", "KeyV", { metaKey: true, ctrlKey: true, altKey: true });
    key(surface, "\u25ca", "KeyV", { metaKey: true, ctrlKey: true, altKey: true, shiftKey: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(readText).not.toHaveBeenCalled();
    expect(harness.onData).not.toHaveBeenCalledWith("clipboard text");
    key(surface, "v", "KeyV", { metaKey: true });
    await vi.advanceTimersByTimeAsync(0);
    key(surface, "V", "KeyV", { metaKey: true, shiftKey: true });
    await vi.advanceTimersByTimeAsync(0);
    key(surface, "\u25ca", "KeyV", { metaKey: true, altKey: true, shiftKey: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(readText).toHaveBeenCalledTimes(3);
    expect(harness.onData.mock.calls.filter(([data]) => data === "clipboard text")).toHaveLength(3);
  });

  it("leaves Ctrl+Alt+V on Windows and Ctrl+V on Linux to the terminal program", async () => {
    const harness = createHarness();
    const readText = vi.fn(() => Promise.resolve("echo hi"));
    vi.stubGlobal("navigator", { platform: "Win32", clipboard: { readText } });
    const windows = await harness.create({ beforeKey: () => true });
    // Agent CLIs such as Codex paste clipboard images on Ctrl+Alt+V on Windows.
    key(windows, "v", "KeyV", { ctrlKey: true, altKey: true });

    vi.stubGlobal("navigator", { platform: "Linux x86_64", clipboard: { readText } });
    const linux = await harness.create({ beforeKey: () => true });
    key(linux, "v", "KeyV", { ctrlKey: true });

    expect(harness.onData.mock.calls).toEqual([["\x1b\x16"], ["\x16"]]);
    expect(readText).not.toHaveBeenCalled();
  });

  it.each(["V keyup", "Meta keyup without V keyup"])(
    "accepts a later identical menu paste after %s",
    async (end) => {
      const harness = createHarness();
      const read = Promise.resolve("echo hi");
      vi.stubGlobal("navigator", {
        platform: "MacIntel",
        clipboard: { readText: () => read },
        permissions: { query: () => Promise.resolve({ state: "granted" }) },
      });
      const surface = await harness.create({ beforeKey: () => true });

      key(surface, "v", "KeyV", { metaKey: true });
      await vi.advanceTimersByTimeAsync(0);
      await read;
      expect(harness.onData.mock.calls).toEqual([["echo hi"]]);
      if (end === "blur") surface.input.dispatchEvent(new Event("blur"));
      else if (end === "V keyup") key(surface, "v", "KeyV", { metaKey: true }, "keyup");
      // macOS can omit V keyup while Command is held.
      else key(surface, "Meta", "MetaLeft", {}, "keyup");
      paste(surface, "echo hi");

      expect(harness.onData.mock.calls).toEqual([["echo hi"], ["echo hi"]]);
    },
  );

  it.each([
    { name: "Ctrl+C", key: "c", code: "KeyC", kitty: false, sent: "\x03" },
    { name: "Ctrl+D", key: "d", code: "KeyD", kitty: false, sent: "\x04" },
    // Kitty mode sends CSI u instead of a control byte; Caps Lock makes the key uppercase.
    { name: "Kitty Ctrl+D", key: "D", code: "KeyD", kitty: true, sent: "\x1b[100;5u" },
  ])("does not send a pending paste into the next prompt after $name", async (press) => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    if (press.kitty) surface.write("\x1b[>1u");
    const pending = surface.pasteFromClipboard(() => Promise.resolve("stale"));
    key(surface, press.key, press.code, { ctrlKey: true });
    await pending;
    await surface.pasteFromClipboard(() => Promise.resolve("fresh"));
    expect(harness.onData.mock.calls).toEqual([[press.sent], ["fresh"]]);
  });

  it.each(["hidden", "blurred"])(
    "drops an unfinished paste shortcut when the terminal is %s",
    async (leave) => {
      const harness = createHarness();
      let resolve!: (text: string) => void;
      const clipboard = new Promise<string>((done) => {
        resolve = done;
      });
      vi.stubGlobal("navigator", {
        platform: "MacIntel",
        clipboard: { readText: () => clipboard },
      });
      const surface = await harness.create({ beforeKey: () => true });
      key(surface, "v", "KeyV", { metaKey: true });

      if (leave === "hidden") {
        surface.setVisible(false);
        surface.setVisible(true);
      } else {
        surface.input.dispatchEvent(new Event("blur"));
      }
      resolve("old clipboard");
      await clipboard;
      expect(harness.onData).not.toHaveBeenCalled();

      paste(surface, "new clipboard");
      expect(harness.onData.mock.calls).toEqual([["new clipboard"]]);
    },
  );

  it("keeps the selection drag local after releasing Shift in DEC 1003 mode", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("\x1b[?1003h\x1b[?1006hhello world");
    harness.flushFrame();
    harness.pointer("pointerdown", 5, 1, true);
    harness.pointer("pointermove", 37, 1, false);
    harness.pointer("pointerup", 37, 0, false);
    expect(harness.onData).not.toHaveBeenCalled();
    expect(surface.getSelection()).toBe("hello");
  });

  async function runPointerDrags(move: { pointerId: number; pointerType: string }) {
    const dispatch = (
      target: EventTarget,
      type: string,
      init: {
        clientX: number;
        clientY: number;
        buttons: number;
        pointerId: number;
        pointerType: string;
        button?: number;
      },
    ) => {
      target.dispatchEvent(
        Object.assign(
          Object.defineProperty(new Event(type, { cancelable: true }), "timeStamp", { value: 0 }),
          { button: 0, ...init },
        ),
      );
    };
    const mouse = { pointerId: 1, pointerType: "mouse" };

    const harness = createHarness();
    const onLinkActivate = vi.fn();
    const surface = await harness.create({
      canActivateLink: () => true,
      onLinkActivate,
    });
    surface.write("hello world");
    harness.flushFrame();
    dispatch(harness.canvas, "pointerdown", { ...mouse, clientX: 5, clientY: 5, buttons: 1 });
    dispatch(harness.canvas, "pointermove", { ...move, clientX: 37, clientY: 5, buttons: 1 });
    dispatch(harness.canvas, "pointerup", { ...mouse, clientX: 37, clientY: 5, buttons: 0 });
    expect(surface.getSelection()).toBe("hello");

    // Dragging across a link cancels activation and selects text instead.
    surface.clearSelection();
    surface.write("\r\x1b[2Ksrc/main.ts");
    harness.flushFrame();
    dispatch(harness.canvas, "pointerdown", { ...mouse, clientX: 5, clientY: 5, buttons: 1 });
    dispatch(harness.canvas, "pointermove", { ...move, clientX: 45, clientY: 5, buttons: 1 });
    dispatch(harness.canvas, "pointerup", { ...mouse, clientX: 5, clientY: 5, buttons: 0 });
    expect(onLinkActivate).not.toHaveBeenCalled();
    expect(surface.getSelection()).not.toBe("");

    // Dragging the scrollbar thumb scrolls into scrollback, even once the pointer leaves the track.
    surface.write("\r\n" + Array.from({ length: 40 }, (_, i) => `line-${i}`).join("\r\n"));
    harness.flushFrame();
    const beforeScroll = harness.renderedSnapshot.rowData[0]?.text;
    dispatch(surface.scrollbar, "pointerdown", { ...mouse, clientX: 165, clientY: 96, buttons: 1 });
    dispatch(window, "pointermove", { ...move, clientX: 120, clientY: 2, buttons: 1 });
    dispatch(surface.scrollbar, "pointerup", { ...mouse, clientX: 165, clientY: 2, buttons: 0 });
    harness.flushFrame();
    expect(harness.renderedSnapshot.rowData[0]?.text).not.toBe(beforeScroll);

    // DEC 1002 button-event mouse tracking reports motion during a drag.
    harness.onData.mockClear();
    surface.write("\x1b[?1002h\x1b[?1006h");
    harness.flushFrame();
    dispatch(harness.canvas, "pointerdown", { ...mouse, clientX: 5, clientY: 5, buttons: 1 });
    dispatch(harness.canvas, "pointermove", { ...move, clientX: 37, clientY: 5, buttons: 1 });
    dispatch(harness.canvas, "pointerup", { ...mouse, clientX: 37, clientY: 5, buttons: 0 });
    expect(harness.onData.mock.calls.map(([data]) => data)).toContain("\x1b[<32;5;1M");
  }

  it.each([
    ["a steady mouse pointer", { pointerId: 1, pointerType: "mouse" }],
    ["WSLg's pen moves", { pointerId: 2, pointerType: "pen" }],
  ])("drags terminal selection, links, scrollbar, and mouse tracking with %s", async (_, move) => {
    await runPointerDrags(move);
  });

  it("keeps a selection through redraws until the selected text changes", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    const seed = nextTerminalAttachSeedState();
    let state = applyTerminalAttachStreamEvent(seed, {
      type: "snapshot",
      snapshot: {
        threadId: "thread",
        terminalId: "term-1",
        cwd: "/repo",
        worktreePath: null,
        status: "running",
        pid: 123,
        history: "* Working |",
        exitCode: null,
        exitSignal: null,
        label: "Terminal",
        updatedAt: "2026-10-20T00:00:00.000Z",
      },
    });
    let cursor = synchronizeTerminalSession(surface, seed, state, INITIAL_TERMINAL_OUTPUT_CURSOR);
    harness.flushFrame();
    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointermove", 85, 1);
    harness.pointer("pointerup", 85, 0);
    expect(surface.getSelection()).toBe("* Working |");

    // A TUI repaints its spinner line in place, the way Claude Code redraws.
    const redraw = (data: string) => {
      const previous = state;
      state = applyTerminalAttachStreamEvent(state, {
        type: "output",
        threadId: "thread",
        terminalId: "term-1",
        data,
      });
      cursor = synchronizeTerminalSession(surface, previous, state, cursor);
    };
    redraw("\r\x1b[2K* Working |");
    expect(surface.getSelection()).toBe("* Working |");

    redraw("\r\x1b[2K* Working /");
    expect(surface.getSelection()).toBe("");
    expect(surface.getSelectionPosition()).toBeNull();
  });

  it("reuses terminal search across selections but refreshes it after output and reflow", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    const scan = vi.spyOn(GhosttyTerminalCore.prototype, "selectAll");
    surface.write("build error\r\nerror");
    const matches = surface.findMatches("error");
    expect(matches).toHaveLength(2);
    surface.revealMatch(matches[0]!, "error");
    expect(surface.findMatches("error")).toEqual(matches);
    expect(surface.findMatches("build error")).toEqual([{ row: 0, index: 0 }]);
    expect(surface.getSelection()).toBe("error");
    expect(surface.findMatches("not present")).toHaveLength(0);
    expect(scan).toHaveBeenCalledTimes(1);
    surface.clearFindCache();
    expect(surface.findMatches("build")).toHaveLength(1);
    expect(scan).toHaveBeenCalledTimes(2);
    surface.write("\r\nerror");
    expect(surface.findMatches("error")).toHaveLength(3);
    surface.resetAndWrite("12345678error");
    expect(surface.findMatches("error")).toHaveLength(1);
    surface.setSharedGrid({ cols: 10, rows: 4 });
    expect(surface.findMatches("error")).toHaveLength(0);
  });

  it("does not treat a click at the start of a previous drag as a double-click", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("hello world");
    harness.flushFrame();
    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointermove", 37, 1);
    harness.pointer("pointerup", 37, 0);
    expect(surface.getSelection()).toBe("hello");
    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointerup", 5, 0);
    expect(surface.hasSelection()).toBe(false);
    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointermove", 6, 1);
    harness.pointer("pointerup", 5, 0);
    expect(surface.getSelection()).toBe("hello");
    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointerup", 5, 0);
    expect(surface.getSelection().trimEnd()).toBe("hello world");

    // A drag ending on the selected word's last cell leaves the selection as it was.
    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointerup", 5, 0);
    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointermove", 37, 1);
    harness.pointer("pointerup", 37, 0);
    expect(surface.getSelection()).toBe("hello");
    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointerup", 5, 0);
    expect(surface.hasSelection()).toBe(false);
  });

  it("does not treat a click after autoscrolling from the pressed cell as a double-click", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write(Array.from({ length: 30 }, (_, index) => `row ${index}`).join("\r\n"));
    harness.flushFrame();
    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointermove", 5, 1, {}, 0, -10);
    await vi.advanceTimersByTimeAsync(80);
    harness.pointer("pointerup", 5, 0, {}, 0, -10);
    expect(surface.hasSelection()).toBe(true);
    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointerup", 5, 0);
    expect(surface.hasSelection()).toBe(false);
  });

  it("keeps a drag anchored to its text when output scrolls it mid-drag", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    const rows = Array.from({ length: 10 }, (_, index) => `row ${index}`);
    surface.write(`\x1b[?1049h\x1b[H${rows.join("\r\n")}`);
    harness.flushFrame();
    harness.pointer("pointerdown", 5, 1, {}, 0, 50);
    harness.pointer("pointermove", 45, 1, {}, 0, 50);
    expect(surface.getSelection()).toBe("row 6");

    // The pointer stays over the row that output scrolls "row 8" into.
    surface.write("\r\nrow 10\r\nrow 11");
    harness.pointer("pointermove", 53, 1, {}, 0, 50);
    expect(surface.getSelection()).toBe("row 6\nrow 7\nrow 8");
  });

  it("reuses an OSC 8 hover range until output changes the viewport", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    const link = (label: string) => `\x1b]8;;https://t3.codes\x1b\\${label}\x1b]8;;\x1b\\`;
    surface.write(link("terminal link"));
    harness.flushFrame();
    const lookup = vi.spyOn(GhosttyTerminalCore.prototype, "hyperlinkAt");
    harness.pointer("pointermove", 5, 0);
    lookup.mockClear();
    harness.pointer("pointermove", 21, 0);
    expect(lookup).toHaveBeenCalledTimes(1);

    // Still the same URI and pointer cell, but the output shortened its range.
    surface.write("\r\x1b[2K" + link("short"));
    lookup.mockClear();
    harness.pointer("pointermove", 21, 0);
    expect(lookup.mock.calls.length).toBeGreaterThan(1);
    harness.flushFrame();
    harness.pointer("pointermove", 85, 0);
    expect(harness.canvas.style.cursor).toBe("");

    harness.pointer("pointermove", 5, 0);
    lookup.mockClear();
    harness.pointer("pointermove", 21, 0);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  // The harness grid is 20 columns of 8px by 6 rows of 16px inside 4px of padding.
  const hoverCell = (harness: ReturnType<typeof createHarness>, column: number, row = 0) =>
    harness.pointer("pointermove", 9 + column * 8, 0, {}, 0, 9 + row * 16);

  it("parses a hovered line's links once across pointer moves and unrelated repaints", async () => {
    const hovers: (string | null)[] = [];
    const harness = createHarness();
    const surface = await harness.create({ onLinkHover: (text) => hovers.push(text) });
    surface.write("see src/main.ts ok\r\nprogress 0");
    harness.flushFrame();
    vi.mocked(extractTerminalLinks).mockClear();
    for (let column = 4; column <= 14; column += 1) hoverCell(harness, column);
    expect(harness.canvas.style.cursor).toBe("pointer");
    for (let tick = 1; tick <= 5; tick += 1) {
      surface.write(`\r\x1b[2Kprogress ${tick}`);
      harness.flushFrame();
    }
    expect(
      vi.mocked(extractTerminalLinks).mock.calls.length,
      "link scans while hovering unchanged text",
    ).toBe(1);

    // A stationary pointer follows a change to the next wrapped row.
    surface.resetAndWrite("x https://example.com/a");
    harness.flushFrame();
    hoverCell(harness, 5);
    vi.advanceTimersByTime(250);
    expect(hovers.at(-1)).toBe("https://example.com/a");
    surface.write("\x1b[2;3Hb");
    harness.flushFrame();
    vi.advanceTimersByTime(250);
    expect(hovers.at(-1)).toBe("https://example.com/b");
  });

  it("paints streamed output under a hovered pointer without forcing layout", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("build output\r\n".repeat(30));
    harness.flushFrame();
    hoverCell(harness, 3, 2);
    harness.flushFrame();
    harness.layout.forced = 0;
    for (let frame = 1; frame <= 10; frame += 1) {
      surface.write(`test ${frame} passed\r\n`);
      harness.flushFrame();
    }
    expect(harness.layout.forced, "forced layouts across 10 streamed frames").toBe(0);
  });

  it("keeps browse text and scrollbar state in step with streamed output", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("build output\r\n".repeat(30));
    harness.flushFrame();
    hoverCell(harness, 3, 2);
    for (let frame = 1; frame <= 3; frame += 1) {
      surface.write(`test ${frame} passed\r\n`);
      harness.flushFrame();
    }
    const output = harness.mount.children.find((child) => child.className === "sr-only");
    expect(output?.textContent).toBe(
      "build output\nbuild output\ntest 1 passed\ntest 2 passed\ntest 3 passed",
    );
    const scrollbar = harness.elements.find((element) => Object.is(element, surface.scrollbar));
    const thumb = harness.elements.find((element) => element.parentElement === scrollbar);
    expect(scrollbar?.hidden).toBe(false);
    expect(Object.fromEntries(scrollbar?.attributes ?? [])).toMatchObject({
      "aria-valuemax": "28",
      "aria-valuenow": "28",
    });
    expect(thumb?.style).toMatchObject({ height: "18px", transform: "translateY(78px)" });
  });

  it("scrolls a visible scrollbar even when the terminal program tracks the mouse", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("build output\r\n".repeat(30) + "\x1b[?1000h\x1b[?1006h");
    harness.flushFrame();
    expect(surface.scrollbar.hidden).toBe(false);
    const scroll = vi.spyOn(GhosttyTerminalCore.prototype, "scroll");
    const wheel = (x: number) =>
      Object.assign(new Event("wheel", { cancelable: true }), {
        deltaY: -48,
        deltaMode: 0,
        clientX: x,
        clientY: 38,
        buttons: 0,
      });

    surface.scrollbar.dispatchEvent(wheel(165));
    expect(scroll).toHaveBeenCalledWith(-3);
    expect(harness.onData).not.toHaveBeenCalled();

    harness.canvas.dispatchEvent(wheel(21));
    expect(harness.onData).toHaveBeenCalledWith(expect.stringContaining("\x1b[<64;"));
  });

  it("scrolls when the wheel turns over the scrollbar", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("\x1b[?1049h");
    const wheel = Object.assign(new Event("wheel", { cancelable: true }), {
      deltaY: 100,
      deltaMode: 0,
      clientX: 165,
      clientY: 50,
      buttons: 0,
    });
    surface.scrollbar.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(true);
    expect(harness.onData).toHaveBeenCalledWith(expect.stringContaining("\x1b[B"));
  });

  it("sends one mouse wheel report per scrolled row in a single write", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("\x1b[?1000h\x1b[?1006h");
    harness.flushFrame();
    harness.canvas.dispatchEvent(
      Object.assign(new Event("wheel", { cancelable: true }), {
        deltaY: -3,
        deltaMode: 1,
        clientX: 5,
        clientY: 5,
        buttons: 0,
      }),
    );
    expect(harness.onData.mock.calls).toEqual([["\x1b[<64;1;1M".repeat(3)]]);
  });

  it.each([
    ["at 100% zoom", 120, {}],
    [
      "in a browser tab at 110% zoom",
      109,
      {
        devicePixelRatio: 1.1,
        outerWidth: 900,
        innerWidth: 818,
        outerHeight: 700,
        innerHeight: 506,
      },
    ],
  ])("sends one mouse wheel report per notch of a mechanical wheel %s", async (_, delta, view) => {
    const harness = createHarness();
    Object.assign(window, view);
    const surface = await harness.create();
    surface.write("\x1b[?1000h\x1b[?1006h");
    harness.flushFrame();
    for (let notch = 0; notch < 3; notch += 1) {
      // Chromium on Linux reports one notch as a single event of 120px over the zoom.
      harness.canvas.dispatchEvent(
        Object.assign(new Event("wheel", { cancelable: true }), {
          deltaY: delta,
          deltaMode: 0,
          wheelDeltaY: -delta,
          clientX: 5,
          clientY: 5,
          buttons: 0,
        }),
      );
    }
    expect(harness.onData.mock.calls).toEqual([
      ["\x1b[<65;1;1M"],
      ["\x1b[<65;1;1M"],
      ["\x1b[<65;1;1M"],
    ]);
  });

  it("reports browser Back and Forward as side buttons rather than scrolls", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("\x1b[?1000h\x1b[?1006h");
    harness.flushFrame();
    harness.pointer("pointerdown", 5, 8, {}, 3);
    harness.pointer("pointerup", 5, 0, {}, 3);
    harness.pointer("pointerdown", 5, 16, {}, 4);
    harness.pointer("pointerup", 5, 0, {}, 4);
    expect(harness.onData.mock.calls).toEqual([
      ["\x1b[<128;1;1M"],
      ["\x1b[<128;1;1m"],
      ["\x1b[<129;1;1M"],
      ["\x1b[<129;1;1m"],
    ]);
  });

  it.each([
    ["/build my dir/a.xyz:3", ["/build my dir/a.xyz:3"]],
    ["dir/a.xyz:3", ["/build my dir/a.xyz:3", "dir/a.xyz:3"]],
  ] as const)("clicks the longest existing diagnostic path %s", async (target, candidates) => {
    const harness = createHarness();
    const opened = Promise.withResolvers<string>();
    const validateLink = vi.fn(async (path: string) => target.endsWith(path));
    const surface = await harness.create({
      canActivateLink: () => false,
      validateLink,
      onLinkActivate: (path) => opened.resolve(path),
    });
    surface.write("  /build my dir/a.xyz:3: error");
    harness.flushFrame();
    harness.pointer("pointerdown", 108, 1);
    harness.pointer("pointerup", 108, 0);
    expect(await opened.promise).toBe(target);
    expect(validateLink.mock.calls.map(([path]) => path)).toEqual(candidates);
  });

  it.each([
    { scenario: "missing", exists: false },
    { scenario: "file", exists: true },
    { scenario: "dragged", exists: true },
  ])(
    "validates a quick click without waiting for hover: $scenario",
    async ({ scenario, exists }) => {
      vi.stubGlobal("navigator", { platform: "Linux x86_64" });
      const harness = createHarness();
      let resolveValidation!: (exists: boolean) => void;
      const validation = new Promise<boolean>((resolve) => {
        resolveValidation = resolve;
      });
      const validateLink = vi.fn(() => validation);
      const onLinkActivate = vi.fn();
      const surface = await harness.create({
        beforeKey: () => true,
        canActivateLink: () => false,
        validateLink,
        onLinkActivate,
      });
      surface.write("src/main.ts");
      harness.flushFrame();
      surface.selectAll();
      expect(surface.getSelection()).toBe("src/main.ts");
      harness.pointer("pointerdown", 5, 1);
      expect(validateLink).toHaveBeenCalledWith("src/main.ts");
      if (scenario === "dragged") harness.pointer("pointermove", 45, 1);
      harness.pointer("pointerup", 5, 0);
      expect(onLinkActivate).not.toHaveBeenCalled();
      if (scenario === "replaced") {
        surface.write("\r\x1b[2Ksrc/other.ts");
        harness.flushFrame();
      }
      if (scenario === "superseded") harness.pointer("pointerdown", 5, 1);
      if (scenario === "hidden") {
        surface.setVisible(false);
        surface.setVisible(true);
      }
      if (scenario === "keyboard-selected")
        key(surface, "a", "KeyA", { ctrlKey: true, shiftKey: true });
      if (scenario === "selection-cleared") surface.clearSelection();
      if (scenario === "output-cleaned") surface.clearSelection({ source: "output" });
      resolveValidation(exists);
      await validation;
      expect(onLinkActivate).toHaveBeenCalledTimes(
        scenario === "file" || scenario === "output-cleaned" ? 1 : 0,
      );
      if (scenario === "missing" || scenario === "selection-cleared")
        expect(surface.getSelection()).toBe("");
      if (
        scenario === "file" ||
        scenario === "hidden" ||
        scenario === "superseded" ||
        scenario === "keyboard-selected"
      ) {
        expect(surface.getSelection()).not.toBe("");
      }
    },
  );
});

const cell = (text: string): GhosttyCell => ({
  text,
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

describe("terminalLinkAtPositionWithRange", () => {
  it("keeps a wrap placeholder before a wide filename outside the link", async () => {
    const core = await GhosttyTerminalCore.create(
      8,
      3,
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
      core.write("       界/a.ts");
      const rows = core.snapshot().rowData;
      expect(terminalLinkAtPositionWithRange(rows, 0, 7)).toBeNull();
      expect(terminalLinkAtPositionWithRange(rows, 1, 0)?.text).toBe("界/a.ts");
      expect(terminalLinkAtPositionWithRange(rows, 1, 1)?.text).toBe("界/a.ts");
    } finally {
      core.dispose();
    }
  });

  it("uses shared path matching and reconstructs soft-wrapped links", () => {
    const row = (text: string, isWrapContinuation: boolean, wrapsToNext = false): GhosttyRow => ({
      cells: Array.from(text.padEnd(16), (character) => cell(character)),
      text: text.trimEnd(),
      isWrapContinuation,
      wrapsToNext,
    });
    const rows = [
      row("https://example.", false),
      row("com/reference", true),
      row("~/project/file", false),
      row("C:\\repo\\file.ts", false),
      row("'Q&A no/f.md'", false),
    ];

    expect(terminalLinkAtPositionWithRange(rows, 0, 8)?.text).toBe("https://example.com/reference");
    expect(terminalLinkAtPositionWithRange(rows, 1, 4)?.text).toBe("https://example.com/reference");
    expect(terminalLinkAtPositionWithRange(rows, 2, 2)?.text).toBe("~/project/file");
    expect(terminalLinkAtPositionWithRange(rows, 3, 4)?.text).toBe("C:\\repo\\file.ts");
    expect(terminalLinkAtPositionWithRange(rows, 4, 8)).toEqual({
      text: "Q&A no/f.md",
      range: { start: { x: 1, y: 4 }, end: { x: 11, y: 4 } },
      fallback: { text: "no/f.md", range: { start: { x: 5, y: 4 }, end: { x: 11, y: 4 } } },
    });
    expect(terminalLinkAtPositionWithRange(rows, 4, 2)?.fallback).toBeUndefined();
    const cut = row("src/a.ts docs/b", false, true);
    expect(terminalLinkAtPositionWithRange([cut], 0, 2)?.text).toBe("src/a.ts");
    expect(terminalLinkAtPositionWithRange([cut], 0, 10)).toBeNull();
    expect(terminalLinkAtPositionWithRange(rows, 1, 4)).toEqual({
      text: "https://example.com/reference",
      range: {
        start: { x: 0, y: 0 },
        end: { x: 12, y: 1 },
      },
    });
  });
});

describe("isTerminalCopyShortcut", () => {
  const event = (overrides: Partial<Parameters<typeof isTerminalCopyShortcut>[0]> = {}) => ({
    altKey: false,
    code: "KeyC",
    ctrlKey: false,
    key: "c",
    metaKey: false,
    shiftKey: false,
    ...overrides,
  });

  it("keeps Ctrl+C available for SIGINT on macOS", () => {
    expect(isTerminalCopyShortcut(event({ ctrlKey: true }), "MacIntel")).toBe(false);
    expect(isTerminalCopyShortcut(event({ metaKey: true }), "MacIntel")).toBe(true);
  });

  it("copies on Ctrl+Insert but leaves Ctrl+Alt+Insert to the terminal program", () => {
    const insert = { code: "Insert", key: "Insert", ctrlKey: true };
    expect(isTerminalCopyShortcut(event(insert), "Win32")).toBe(true);
    expect(isTerminalCopyShortcut(event({ ...insert, altKey: true }), "Win32")).toBe(false);
  });
});

describe("applyTerminalCopyEvent", () => {
  // regression: #7678 copying a terminal selection produced a blank clipboard
  it("leaves the writeText fallback alive when clipboardData is missing", () => {
    // Electron menu Copy often omits clipboardData.
    expect(applyTerminalCopyEvent("ls -la", null)).toEqual({
      preventDefault: false,
      claimWriteFallback: false,
    });
    expect(applyTerminalCopyEvent("", { setData: vi.fn() })).toEqual({
      preventDefault: false,
      claimWriteFallback: false,
    });
  });
});

describe("application mouse reporting", () => {
  it("drops repeated motion reports until another mouse action resets the cell", () => {
    const data = "\u001b[<35;8;4M";
    const report = { data, binary: false };
    const first = resolveTerminalMouseData("motion", report, null);
    expect(first).toEqual({ send: true, nextMotionData: report });

    const duplicate = resolveTerminalMouseData("motion", report, first.nextMotionData);
    expect(duplicate).toEqual({ send: false, nextMotionData: report });

    const press = resolveTerminalMouseData("press", report, duplicate.nextMotionData);
    expect(press).toEqual({ send: true, nextMotionData: null });
    expect(resolveTerminalMouseData("motion", report, press.nextMotionData).send).toBe(true);

    const legacy = { data: "\x1b[M@\x80$", binary: true };
    const utf8 = { ...legacy, binary: false };
    const legacyMotion = resolveTerminalMouseData("motion", legacy, null);
    const utf8Motion = resolveTerminalMouseData("motion", utf8, legacyMotion.nextMotionData);
    expect(utf8Motion.send).toBe(true);
    expect(resolveTerminalMouseData("motion", legacy, utf8Motion.nextMotionData).send).toBe(true);
  });
});

describe("terminalWheelDeltaRows", () => {
  it("accumulates fractional pixel deltas across events", () => {
    let remainder = 0;
    let scrolled = 0;
    for (let index = 0; index < 4; index += 1) {
      const result = terminalWheelDeltaRows({ deltaY: 5, deltaMode: 0 }, 16, 24, remainder);
      remainder = result.remainder;
      scrolled += result.rows;
    }
    expect(scrolled).toBe(1);
    expect(remainder).toBeCloseTo(4 / 16);
  });
});

describe("advanceTerminalSelectionClickSequence", () => {
  it("recognizes stationary double and triple pointer presses without PointerEvent.detail", () => {
    const first = advanceTerminalSelectionClickSequence(null, {
      clientX: 20,
      clientY: 30,
      timeStamp: 1_000,
    });
    const second = advanceTerminalSelectionClickSequence(first, {
      clientX: 22,
      clientY: 29,
      timeStamp: 1_200,
    });
    const third = advanceTerminalSelectionClickSequence(second, {
      clientX: 21,
      clientY: 31,
      timeStamp: 1_400,
    });

    expect([first.count, second.count, third.count]).toEqual([1, 2, 3]);
  });
});
