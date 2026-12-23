import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { start, stop } from "./preview-stream.browser";

class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  static current: FakeSocket;
  readyState = 1;
  binaryType = "";
  readonly sent: Array<{ type: string; action?: string; [key: string]: unknown }> = [];
  constructor() {
    super();
    FakeSocket.current = this;
  }
  send(value: string) {
    this.sent.push(JSON.parse(value));
  }
  close() {
    this.readyState = 3;
  }
  message(value: object) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
  }
}

// A 1280x720 page fit into a 390x844 canvas box: the page is 219.375px tall, so the
// letterbox gutter above it is 312.3125px and the page spans y 312.3125..531.6875.
const PAGE_TOP = (844 - (720 * 390) / 1280) / 2;
const CENTER = { x: 195, y: 422 };

class FakePointerEvent extends Event {
  readonly pointerId = 1;
  readonly isPrimary = true;
  readonly pointerType = "touch";
  readonly buttons = 0;
  readonly clientX: number;
  readonly clientY: number;
  constructor(type: string, point: { x: number; y: number }) {
    super(type, { bubbles: true, cancelable: true });
    this.clientX = point.x;
    this.clientY = point.y;
  }
}

function mount(box = { width: 390, height: 844 }) {
  vi.useFakeTimers();
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, box.width, box.height),
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly callback: () => void) {}
      observe() {
        this.callback();
      }
      disconnect() {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("ReactNativeWebView", { postMessage() {} });
  start({
    access: { httpBase: "https://t.test", wsBase: "wss://t.test", credentials: false, query: {} },
    threadId: "thread",
    tabId: "tab",
    interactive: true,
    background: "black",
    labels: {
      page: "page",
      pageInput: "input",
      pictureInPictureNotReady: "",
      pictureInPictureUnavailable: "",
    },
  });
  const canvas = document.querySelector("canvas")!;
  canvas.width = 1280;
  canvas.height = 720;
  vi.advanceTimersByTime(0);
  const socket = FakeSocket.current;
  socket.message({ type: "viewport", width: 1280, height: 720 });
  socket.message({
    type: "control",
    canOperate: true,
    controller: "you",
    generation: 1,
    dialog: null,
  });
  return (type: string, point: { x: number; y: number }) =>
    canvas.dispatchEvent(new FakePointerEvent(type, point));
}

const sent = (type: string) => FakeSocket.current.sent.filter((input) => input.type === type);
const mouse = () => sent("mouse");
const clicks = () => mouse().filter((input) => input.action === "down");

afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("preview stream touch taps", () => {
  it("keeps the gutter above the page at the expected edge", () => {
    expect(PAGE_TOP).toBeCloseTo(312.3125);
  });

  it.each([
    {
      name: "top gutter",
      box: { width: 390, height: 844 },
      from: { x: 195, y: PAGE_TOP - 2 },
      to: { x: 195, y: PAGE_TOP + 2 },
    },
    {
      // Page is 390px wide in a 500px box: gutters are 55px.
      name: "side gutter",
      box: { width: 500, height: 220 },
      from: { x: 53, y: 110 },
      to: { x: 57, y: 110 },
    },
  ])("ignores a touch that starts in the $name and lifts inside", ({ box, from, to }) => {
    for (const withMove of [true, false]) {
      const fire = mount(box);
      fire("pointerdown", from);
      if (withMove) fire("pointermove", to);
      fire("pointerup", to);
      expect(mouse()).toEqual([]);
      stop();
    }
  });

  it("does not tap when an inside touch lifts past the slop without a move", () => {
    const fire = mount();
    fire("pointerdown", CENTER);
    fire("pointerup", { x: CENTER.x, y: CENTER.y + 20 });
    expect(mouse()).toEqual([]);
  });

  it("taps an inside touch at the page coordinates", () => {
    const fire = mount();
    fire("pointerdown", CENTER);
    fire("pointerup", CENTER);
    expect(clicks()).toMatchObject([{ x: 640, y: 360, button: "left" }]);
  });

  it("ignores wholly outside taps and cancelled touches, and still pans", () => {
    const fire = mount();
    fire("pointerdown", { x: 195, y: 100 });
    fire("pointerup", { x: 195, y: 100 });
    fire("pointerdown", CENTER);
    fire("pointercancel", CENTER);
    expect(mouse()).toEqual([]);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    fire("pointerdown", CENTER);
    fire("pointermove", { x: CENTER.x, y: CENTER.y - 20 });
    fire("pointerup", { x: CENTER.x, y: CENTER.y - 20 });
    expect(mouse()).toEqual([]);
    expect(sent("wheel")).toHaveLength(1);
  });
});
