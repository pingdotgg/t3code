import type { PreviewAnnotationPayload } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  CANCEL_PICK_CHANNEL,
  ELEMENT_PICKED_CHANNEL,
  START_PICK_CHANNEL,
} from "./GuestProtocol.ts";
import "./PickPreload.ts";

const ipcListeners = vi.hoisted(() => new Map<string, Array<(...args: unknown[]) => void>>());
const ipcSend = vi.hoisted(() => ({ calls: [] as unknown[][] }));
const pageElementContext = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
const originalElementsFromPoint = document.elementsFromPoint;

vi.mock("electron", () => ({
  ipcRenderer: {
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      ipcListeners.set(channel, [...(ipcListeners.get(channel) ?? []), listener]);
    },
    off: (channel: string, listener: (...args: unknown[]) => void) => {
      ipcListeners.set(
        channel,
        (ipcListeners.get(channel) ?? []).filter((entry) => entry !== listener),
      );
    },
    send: (...args: unknown[]) => {
      ipcSend.calls.push(args);
    },
    invoke: async () => undefined,
  },
}));

afterEach(() => {
  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener();
  document.elementsFromPoint = originalElementsFromPoint;
  document.body.replaceChildren();
});

vi.mock("./PageWorldBridge.ts", () => ({ pageWorld: { elementContext: pageElementContext } }));

const startAnnotation = (): ShadowRoot => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  // jsdom has no popover API.
  HTMLElement.prototype.showPopover ??= () => {};
  HTMLElement.prototype.hidePopover ??= () => {};
  // jsdom has no adoptedStyleSheets.
  for (const target of [Document.prototype, ShadowRoot.prototype]) {
    if (!("adoptedStyleSheets" in target)) {
      Object.defineProperty(target, "adoptedStyleSheets", { value: [], writable: true });
    }
  }
  using attachShadow = vi.spyOn(Element.prototype, "attachShadow");
  for (const listener of ipcListeners.get(START_PICK_CHANNEL) ?? []) listener({}, undefined, false);
  const shadowRoot = attachShadow.mock.results[0]?.value;
  if (!(shadowRoot instanceof ShadowRoot)) throw new Error("annotation overlay did not start");
  return shadowRoot;
};

const pickAndAttach = async (element: Element) => {
  ipcSend.calls.length = 0;
  document.elementsFromPoint = () => [element];
  using listeners = vi.spyOn(HTMLButtonElement.prototype, "addEventListener");
  const shadowRoot = startAnnotation();
  element.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
  );
  const attach = Array.from(shadowRoot.querySelectorAll("button")).find(
    (button) => button.textContent === "Attach",
  );
  const listenerIndex = listeners.mock.contexts.findIndex(
    (target, index) => target === attach && listeners.mock.calls[index]?.[0] === "click",
  );
  const listener = listeners.mock.calls[listenerIndex]?.[1];
  if (!attach || typeof listener !== "function") throw new Error("Attach listener not found");
  // The DOM test environment has no native input source.
  listener.call(attach, { isTrusted: true } as MouseEvent);

  await vi.waitFor(() =>
    expect(ipcSend.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(true),
  );
  const [, annotation] =
    ipcSend.calls.find(([channel]) => channel === ELEMENT_PICKED_CHANNEL) ?? [];
  return (annotation as PreviewAnnotationPayload | undefined)?.elements[0]?.element;
};

it("restores an edited element's inline !important style when the annotation is cancelled", () => {
  const element = document.createElement("div");
  element.style.cssText = "opacity: 0.5 !important; color: red";
  document.body.append(element);
  document.elementsFromPoint = () => [element];
  const shadowRoot = startAnnotation();
  element.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
  );
  const opacity = shadowRoot.querySelector<HTMLInputElement>('input[type="range"]');
  if (!opacity) throw new Error("opacity input not found");

  opacity.value = "0.2";
  opacity.dispatchEvent(new Event("input"));
  expect(element.style.getPropertyValue("opacity")).toBe("0.2");
  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});

  expect(element.style.getPropertyValue("opacity")).toBe("0.5");
  expect(element.style.getPropertyPriority("opacity")).toBe("important");
  expect(element.style.getPropertyValue("color")).toBe("red");
  element.remove();
});

it("starts on pages that require Trusted Types", () => {
  using _innerHTML = vi.spyOn(Element.prototype, "innerHTML", "set").mockImplementation(() => {
    throw new TypeError("This document requires 'TrustedHTML' assignment.");
  });
  const shadowRoot = startAnnotation();

  expect(
    shadowRoot.querySelector('button[aria-label="Expand annotation editor"] svg path'),
  ).not.toBeNull();
});

it("keeps the tool while typing a tool key in the comment", () => {
  const shadowRoot = startAnnotation();
  const comment = shadowRoot.querySelector("textarea");
  if (!comment) throw new Error("comment textarea not found");

  comment.focus();
  comment.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true, composed: true }));

  expect(document.documentElement.getAttribute("data-t3code-annotation-tool")).toBe("select");
});

it("keeps only the well-typed fields of what the page reports about an element", async () => {
  pageElementContext.mockResolvedValueOnce({
    selector: { toString: () => "#object" },
    htmlPreview: "<button>Pay</button>",
    componentName: 7,
    styles: null,
    stack: [{ functionName: "Checkout", fileName: ["x"], lineNumber: "12", columnNumber: 4 }, 3],
  });
  const card = document.body.appendChild(document.createElement("div"));
  const element = await pickAndAttach(card);
  const frame = { functionName: "Checkout", fileName: null, lineNumber: null, columnNumber: 4 };
  expect(element).toMatchObject({
    selector: null,
    htmlPreview: "<button>Pay</button>",
    componentName: null,
    styles: "",
    source: frame,
    stack: [frame, { functionName: null, fileName: null, lineNumber: null, columnNumber: null }],
  });
});

it("records an opened file's markup without its asset token when element context is unavailable", async () => {
  const token = `eyJ2IjoxfQ.${"c2ln-_".repeat(7)}0`;
  using _restore = { [Symbol.dispose]: () => history.replaceState(null, "", "/") };
  history.replaceState(null, "", `/api/assets/${token}/site/index.html`);
  pageElementContext.mockResolvedValueOnce(null);
  const card = document.body.appendChild(document.createElement("img"));
  card.setAttribute("src", `${location.origin}/api/assets/${token}/site/logo.png`);
  const element = await pickAndAttach(card);
  expect(element).toMatchObject({
    htmlPreview: `<img src="${location.origin}/api/assets/site/logo.png">`,
  });
});

it("records an opened file's page without its signed asset token", async () => {
  const token = `eyJ2IjoxfQ.${"c2ln-_".repeat(7)}0`;
  using _restore = { [Symbol.dispose]: () => history.replaceState(null, "", "/") };
  history.replaceState(null, "", `/api/assets/${token}/site/index.html`);
  const asset = (path: string) => `${location.origin}/api/assets/${token}/site/${path}`;
  const frame = {
    functionName: "render",
    fileName: asset("app.js"),
    lineNumber: 1,
    columnNumber: 2,
  };
  pageElementContext.mockResolvedValueOnce({
    selector: "#card",
    htmlPreview: `<img src="${asset("logo.png")}">`,
    componentName: null,
    styles: `background-image: url("${asset("bg.png")}");`,
    stack: [frame],
  });
  const card = document.body.appendChild(document.createElement("div"));
  const element = await pickAndAttach(card);
  const [, annotation] =
    ipcSend.calls.find(([channel]) => channel === ELEMENT_PICKED_CHANNEL) ?? [];
  const page = (path: string) => `${location.origin}/api/assets/site/${path}`;
  const cleanFrame = { ...frame, fileName: page("app.js") };
  expect((annotation as PreviewAnnotationPayload).pageUrl).toBe(page("index.html"));
  expect(element).toMatchObject({
    pageUrl: page("index.html"),
    htmlPreview: `<img src="${page("logo.png")}">`,
    styles: `background-image: url("${page("bg.png")}");`,
    source: cleanFrame,
    stack: [cleanFrame],
  });
});

it("records a picked selector without the asset token CSS.escape wrote into it", async () => {
  const token = `eyJ2IjoxfQ.${"c2ln-_".repeat(7)}0`;
  const id = (path: string) => `${location.origin}/api/assets/${path}`;
  pageElementContext.mockResolvedValueOnce({
    selector: `#${CSS.escape(id(`${token}/logo.png`))} > [alt="${CSS.escape(`/api/assets/${token}/a`)}"]`,
    htmlPreview: "",
    componentName: null,
    styles: "",
    stack: [],
  });
  const card = document.body.appendChild(document.createElement("div"));
  expect((await pickAndAttach(card))?.selector).toBe(
    `#${CSS.escape(id("logo.png"))} > [alt="${CSS.escape("/api/assets/a")}"]`,
  );
});

const dragRegionAndAttach = async (
  target: Element,
  start: { x: number; y: number },
  end: { x: number; y: number },
): Promise<{ shadowRoot: ShadowRoot; payload: PreviewAnnotationPayload }> => {
  ipcSend.calls.length = 0;
  using listeners = vi.spyOn(HTMLButtonElement.prototype, "addEventListener");
  const shadowRoot = startAnnotation();
  const regionButton = Array.from(shadowRoot.querySelectorAll("button")).find(
    (button) => button.textContent === "Region",
  );
  if (!regionButton) throw new Error("Region toolbar button not found");
  regionButton.click();

  target.dispatchEvent(
    new PointerEvent("pointerdown", {
      button: 0,
      clientX: start.x,
      clientY: start.y,
      bubbles: true,
    }),
  );
  target.dispatchEvent(
    new PointerEvent("pointermove", {
      button: 0,
      clientX: end.x,
      clientY: end.y,
      bubbles: true,
    }),
  );
  target.dispatchEvent(
    new PointerEvent("pointerup", {
      button: 0,
      clientX: end.x,
      clientY: end.y,
      bubbles: true,
    }),
  );

  const attach = Array.from(shadowRoot.querySelectorAll("button")).find(
    (button) => button.textContent === "Attach",
  );
  const listenerIndex = listeners.mock.contexts.findIndex(
    (node, index) => node === attach && listeners.mock.calls[index]?.[0] === "click",
  );
  const listener = listeners.mock.calls[listenerIndex]?.[1];
  if (!attach || typeof listener !== "function") throw new Error("Attach listener not found");
  listener.call(attach, { isTrusted: true } as MouseEvent);

  await vi.waitFor(() =>
    expect(ipcSend.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(true),
  );
  const [, annotation] =
    ipcSend.calls.find(([channel]) => channel === ELEMENT_PICKED_CHANNEL) ?? [];
  return { shadowRoot, payload: annotation as PreviewAnnotationPayload };
};

it("clips SVG descendants to an ancestor <svg> viewport when clientWidth/clientHeight are 0", () => {
  using _vw = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1280);
  using _vh = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(720);

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.style.overflow = "hidden";
  svg.style.overflowX = "hidden";
  svg.style.overflowY = "hidden";
  const shape = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  svg.appendChild(shape);
  document.body.appendChild(svg);

  // Mirrors Chromium: <svg> has overflow:hidden and reports 0 for clientWidth/clientHeight.
  using _cw = vi.spyOn(svg, "clientWidth", "get").mockReturnValue(0);
  using _ch = vi.spyOn(svg, "clientHeight", "get").mockReturnValue(0);
  using _svgRect = vi
    .spyOn(svg, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(100, 80, 400, 300));
  // Partially extends beyond the <svg> right (500) and bottom (380) edges.
  using _shapeRect = vi
    .spyOn(shape, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(350, 260, 220, 180));
  document.elementsFromPoint = () => [shape, svg];

  const shadowRoot = startAnnotation();
  shape.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 380, clientY: 290, bubbles: true }),
  );

  const outline = Array.from(shadowRoot.querySelectorAll("div")).find(
    (node) =>
      node.style.display === "block" &&
      node.style.transform === "translate(350px, 260px)" &&
      node.style.width === "150px" &&
      node.style.height === "120px",
  );
  expect(outline).toBeDefined();

  // Outer <svg> with valid non-zero client dimensions preserves border offsets (clientLeft/clientTop).
  const borderedSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  borderedSvg.style.overflow = "hidden";
  borderedSvg.style.overflowX = "hidden";
  borderedSvg.style.overflowY = "hidden";
  const innerShape = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  borderedSvg.appendChild(innerShape);
  document.body.appendChild(borderedSvg);

  using _bcw = vi.spyOn(borderedSvg, "clientWidth", "get").mockReturnValue(200);
  using _bch = vi.spyOn(borderedSvg, "clientHeight", "get").mockReturnValue(120);
  using _bcl = vi.spyOn(borderedSvg, "clientLeft", "get").mockReturnValue(10);
  using _bct = vi.spyOn(borderedSvg, "clientTop", "get").mockReturnValue(10);
  using _bSvgRect = vi
    .spyOn(borderedSvg, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(100, 80, 220, 140));
  using _bShapeRect = vi
    .spyOn(innerShape, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(100, 80, 220, 140));
  document.elementsFromPoint = () => [innerShape, borderedSvg];

  const shadowRoot2 = startAnnotation();
  innerShape.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 150, clientY: 120, bubbles: true }),
  );
  const borderedOutline = Array.from(shadowRoot2.querySelectorAll("div")).find(
    (node) =>
      node.style.display === "block" &&
      node.style.transform === "translate(110px, 90px)" &&
      node.style.width === "200px" &&
      node.style.height === "120px",
  );
  expect(borderedOutline).toBeDefined();
});

it("still marquee-selects wide HTML buttons centered inside the marquee", async () => {
  using _vw = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1280);
  using _vh = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(720);

  const button = document.body.appendChild(document.createElement("button"));
  button.textContent = "Continue to checkout";
  // 300x40 button centered at (200, 150) inside a 160x60 marquee (120..280, 120..180).
  using _btnRect = vi
    .spyOn(button, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(50, 130, 300, 40));

  const { payload } = await dragRegionAndAttach(button, { x: 120, y: 120 }, { x: 280, y: 180 });

  expect(payload.elements).toHaveLength(1);
  expect(payload.elements[0]?.element.tagName).toBe("button");
  expect(payload.regions).toHaveLength(0);
});

it("marquee-selects a standalone SVG icon when fully enclosed by the marquee", async () => {
  using _vw = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1280);
  using _vh = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(720);

  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  icon.appendChild(path);
  document.body.appendChild(icon);

  using _iconRect = vi
    .spyOn(icon, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(150, 140, 24, 24));
  using _pathRect = vi
    .spyOn(path, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(152, 142, 20, 20));

  const { payload } = await dragRegionAndAttach(icon, { x: 120, y: 120 }, { x: 220, y: 200 });

  expect(payload.elements).toHaveLength(1);
  expect(payload.elements[0]?.element.tagName).toBe("svg");
  expect(payload.regions).toHaveLength(0);
});

it("draws a clean region box when dragging Region inside a large SVG drawing surface", async () => {
  using _vw = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1280);
  using _vh = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(720);

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const nestedSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  nestedSvg.appendChild(path);
  svg.appendChild(nestedSvg);
  document.body.appendChild(svg);

  using _svgRect = vi
    .spyOn(svg, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, 1000, 600));
  // Fully enclosed nested <svg> viewport should still yield a region, not select the inner SVG.
  using _nestedRect = vi
    .spyOn(nestedSvg, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(130, 130, 60, 40));
  using _pathRect = vi
    .spyOn(path, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(140, 140, 40, 20));

  const { shadowRoot, payload } = await dragRegionAndAttach(
    path,
    { x: 120, y: 120 },
    { x: 280, y: 220 },
  );

  expect(shadowRoot.querySelector("[data-region-id]")).not.toBeNull();
  expect(payload.elements).toHaveLength(0);
  expect(payload.regions).toHaveLength(1);
  expect(payload.regions[0]?.rect).toEqual({ x: 120, y: 120, width: 160, height: 100 });
});

it("draws a clean region box when dragging Region over a centered canvas element", async () => {
  using _vw = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1280);
  using _vh = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(720);

  const canvas = document.body.appendChild(document.createElement("canvas"));
  // Centered at (200, 170), strictly inside the (120..280, 120..220) marquee.
  using _canvasRect = vi
    .spyOn(canvas, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(150, 140, 100, 60));

  const { payload } = await dragRegionAndAttach(canvas, { x: 120, y: 120 }, { x: 280, y: 220 });

  expect(payload.elements).toHaveLength(0);
  expect(payload.regions).toHaveLength(1);
  expect(payload.regions[0]?.rect).toEqual({ x: 120, y: 120, width: 160, height: 100 });
});

it("blocks page mouse events during annotation while keeping overlay controls working and restores them on cancel", () => {
  const slideSurface = document.body.appendChild(document.createElement("div"));
  const pageMouseDown = vi.fn();
  const pageMouseUp = vi.fn();
  const windowCaptureMouseDown = vi.fn();
  slideSurface.addEventListener("mousedown", pageMouseDown);
  slideSurface.addEventListener("mouseup", pageMouseUp);
  window.addEventListener("mousedown", windowCaptureMouseDown, true);

  try {
    const shadowRoot = startAnnotation();

    // Page mouse listeners (including pre-registered window capture handlers) are suppressed.
    const down = new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true });
    const up = new MouseEvent("mouseup", { button: 0, bubbles: true, cancelable: true });
    slideSurface.dispatchEvent(down);
    slideSurface.dispatchEvent(up);
    expect(pageMouseDown).not.toHaveBeenCalled();
    expect(pageMouseUp).not.toHaveBeenCalled();
    expect(windowCaptureMouseDown).not.toHaveBeenCalled();
    expect(down.defaultPrevented).toBe(true);
    expect(up.defaultPrevented).toBe(true);

    // Overlay toolbar controls still receive clicks normally.
    const regionButton = Array.from(shadowRoot.querySelectorAll("button")).find(
      (button) => button.textContent === "Region",
    );
    if (!regionButton) throw new Error("Region toolbar button not found");
    regionButton.click();
    expect(document.documentElement.getAttribute("data-t3code-annotation-tool")).toBe("marquee");

    // Cancelling annotation tears down mouse blockers so page listeners fire again.
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    const afterDown = new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true });
    const afterUp = new MouseEvent("mouseup", { button: 0, bubbles: true, cancelable: true });
    slideSurface.dispatchEvent(afterDown);
    slideSurface.dispatchEvent(afterUp);
    expect(pageMouseDown).toHaveBeenCalledTimes(1);
    expect(pageMouseUp).toHaveBeenCalledTimes(1);
    expect(windowCaptureMouseDown).toHaveBeenCalledTimes(1);
    expect(afterDown.defaultPrevented).toBe(false);
    expect(afterUp.defaultPrevented).toBe(false);
  } finally {
    window.removeEventListener("mousedown", windowCaptureMouseDown, true);
  }
});
