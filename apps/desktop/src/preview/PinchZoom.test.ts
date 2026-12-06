import { describe, expect, it } from "vite-plus/test";

import { installPinchZoom, type PageZoom, UNZOOMED, zoomPage } from "./PinchZoom.ts";

describe("zoomPage", () => {
  it("keeps the point under the pointer still on screen", () => {
    const zoomed = zoomPage(UNZOOMED, 2, 400, 200, 1000, 800);
    expect(zoomed).toEqual({ scale: 2, x: 200, y: 100 });
    const again = zoomPage(zoomed, 1.5, 500, 300, 1000, 800);
    expect((500 - again.x) * again.scale).toBeCloseTo((500 - zoomed.x) * zoomed.scale);
    expect((300 - again.y) * again.scale).toBeCloseTo((300 - zoomed.y) * zoomed.scale);
  });
});

interface FakeWheel {
  readonly isTrusted: boolean;
  readonly ctrlKey: boolean;
  readonly deltaY: number;
  readonly deltaMode: number;
  readonly clientX: number;
  readonly clientY: number;
  defaultPrevented: boolean;
}

interface FakeFrame {
  readonly document: {
    readonly addEventListener: (type: string, next: (event: unknown) => void) => void;
    readonly querySelectorAll: () => unknown[];
  };
  readonly addEventListener: (type: string, next: (event: unknown) => void) => void;
  readonly getComputedStyle: () => { paddingLeft: string; paddingTop: string };
  readonly emit: (type: string, event: unknown) => void;
}

const makeFrame = (): FakeFrame => {
  const listeners = new Map<string, (event: unknown) => void>();
  const listen = (type: string, next: (event: unknown) => void) => {
    listeners.set(type, next);
  };
  return {
    document: { addEventListener: listen, querySelectorAll: () => [] },
    addEventListener: listen,
    getComputedStyle: () => ({ paddingLeft: "0px", paddingTop: "0px" }),
    emit: (type, event) => listeners.get(type)?.(event),
  };
};

/** An iframe element laid out at 200x100 with a 2px border. */
const makeIframe = (contentWindow: FakeFrame, left: number, top: number) => ({
  nodeName: "IFRAME",
  contentWindow,
  clientLeft: 2,
  clientTop: 2,
  offsetWidth: 200,
  offsetHeight: 100,
  getBoundingClientRect: () => ({ left, top, width: 200, height: 100 }),
});

const makePage = () => {
  const frame = makeFrame();
  const frames: Array<() => void> = [];
  const requests: PageZoom[] = [];
  const viewport = { scale: 1, offsetLeft: 0, offsetTop: 0, width: 1000, height: 800 };
  let time = 0;
  const target = Object.assign(frame, { visualViewport: viewport });
  const pinchZoom = installPinchZoom(
    target as unknown as Window,
    (zoom) => requests.push(zoom),
    (callback) => frames.push(callback),
    () => time,
  );
  const pinch = (deltaY: number, init: Partial<FakeWheel> = {}, inFrame: FakeFrame = frame) => {
    const event: FakeWheel = {
      isTrusted: true,
      ctrlKey: true,
      deltaY,
      deltaMode: 0,
      clientX: 0,
      clientY: 0,
      defaultPrevented: false,
      ...init,
    };
    inFrame.emit("wheel", event);
    return event;
  };
  const runFrames = () => {
    for (const frame of frames.splice(0)) frame();
  };
  const showZoom = (zoom: PageZoom) => {
    const layoutWidth = viewport.width * viewport.scale;
    const layoutHeight = viewport.height * viewport.scale;
    Object.assign(viewport, {
      scale: zoom.scale,
      offsetLeft: zoom.x,
      offsetTop: zoom.y,
      width: layoutWidth / zoom.scale,
      height: layoutHeight / zoom.scale,
    });
  };
  const wait = (ms: number) => {
    time += ms;
  };
  const loadIframe = (child: FakeFrame, left: number, top: number) => {
    frame.emit("load", { target: makeIframe(child, left, top) });
    return child;
  };
  return { pinch, runFrames, requests, showZoom, wait, pinchZoom, loadIframe };
};

describe("installPinchZoom", () => {
  it("leaves pinches the page handled, and plain wheels, to the page", () => {
    const page = makePage();
    page.pinch(-100).defaultPrevented = true;
    page.pinch(-100, { ctrlKey: false });
    page.runFrames();
    expect(page.requests).toEqual([]);
  });

  it("keeps each pinch step the same size however far the page is zoomed", () => {
    const page = makePage();
    page.pinch(-50);
    page.runFrames();
    page.showZoom(page.requests[0]!);
    page.wait(1000);
    // Chromium hands the page a delta divided by its zoom.
    page.pinch(-50 / Math.sqrt(Math.E));
    page.runFrames();
    expect(page.requests[1]!.scale).toBeCloseTo(Math.E);
  });

  it("builds on its own requests mid-pinch, then on the page's zoom once the pinch pauses", () => {
    const page = makePage();
    page.pinch(-50);
    page.runFrames();
    page.pinch(-50);
    page.runFrames();
    expect(page.requests[1]!.scale).toBeCloseTo(Math.E);

    page.showZoom({ scale: 2, x: 30, y: 40 });
    page.wait(1000);
    page.pinch(-50 / 2);
    page.runFrames();
    expect(page.requests[2]!.scale).toBeCloseTo(2 * Math.sqrt(Math.E));
  });

  it("starts a pinch right after a reset from unzoomed, before the page shows the reset", () => {
    const page = makePage();
    page.pinch(-100);
    page.runFrames();
    page.showZoom(page.requests[0]!);
    page.pinchZoom.reset();
    expect(page.requests.at(-1)).toBe(UNZOOMED);

    page.pinch(-50 / Math.E);
    page.runFrames();
    expect(page.requests.at(-1)!.scale).toBeCloseTo(Math.sqrt(Math.E));
  });

  it("anchors a pinch over a same-origin frame at the pointer in the page", () => {
    const page = makePage();
    const child = page.loadIframe(makeFrame(), 100, 50);
    page.pinch(-100, { clientX: 8, clientY: 18 }, child);
    page.runFrames();
    expect(page.requests[0]).toEqual(zoomPage(UNZOOMED, Math.E, 110, 70, 1000, 800));
  });
});
