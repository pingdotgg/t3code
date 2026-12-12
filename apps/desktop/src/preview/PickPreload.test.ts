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

const attachPayload = async (
  shadowRoot: ShadowRoot,
  listeners: { mock: { contexts: unknown[]; calls: unknown[][] } },
): Promise<PreviewAnnotationPayload> => {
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
  return annotation as PreviewAnnotationPayload;
};

const pickAndAttach = async (element: Element) => {
  ipcSend.calls.length = 0;
  document.elementsFromPoint = () => [element];
  using listeners = vi.spyOn(HTMLButtonElement.prototype, "addEventListener");
  const shadowRoot = startAnnotation();
  element.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
  );
  return (await attachPayload(shadowRoot, listeners)).elements[0]?.element;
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

it("keeps the hover outline on the element under the pointer when the page scrolls", () => {
  using _width = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
  using _height = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
  const element = document.body.appendChild(document.createElement("div"));
  let top = 200;
  element.getBoundingClientRect = () => new DOMRect(10, top, 100, 50);
  document.elementsFromPoint = () => [element];
  const shadowRoot = startAnnotation();
  element.dispatchEvent(
    new PointerEvent("pointermove", { clientX: 20, clientY: 210, bubbles: true }),
  );
  const outline = Array.from(shadowRoot.querySelectorAll<HTMLElement>("div")).find(
    (box) => box.style.transform === "translate(10px, 200px)",
  );
  if (!outline) throw new Error("hover outline not found");

  top = 80;
  window.dispatchEvent(new Event("scroll"));

  expect(outline.style.transform).toBe("translate(10px, 80px)");
  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
  element.remove();
});

const dragRegionAndAttach = async (
  target: Element,
  start: { x: number; y: number },
  end: { x: number; y: number },
): Promise<PreviewAnnotationPayload> => {
  ipcSend.calls.length = 0;
  using listeners = vi.spyOn(HTMLButtonElement.prototype, "addEventListener");
  const shadowRoot = startAnnotation();
  Array.from(shadowRoot.querySelectorAll("button"))
    .find((button) => button.textContent === "Region")
    ?.click();
  for (const [type, point] of [
    ["pointerdown", start],
    ["pointermove", end],
    ["pointerup", end],
  ] as const) {
    target.dispatchEvent(
      new PointerEvent(type, { button: 0, clientX: point.x, clientY: point.y, bubbles: true }),
    );
  }
  return attachPayload(shadowRoot, listeners);
};

it("clips an outline to an ancestor <svg> that reports no client size", () => {
  using _vw = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1280);
  using _vh = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(720);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  // jsdom does not expand the overflow shorthand.
  svg.style.overflowX = "hidden";
  svg.style.overflowY = "hidden";
  const shape = svg.appendChild(document.createElementNS("http://www.w3.org/2000/svg", "rect"));
  document.body.appendChild(svg);
  // Chromium reports 0 for clientWidth/clientHeight on SVG elements without a CSS box.
  using _cw = vi.spyOn(svg, "clientWidth", "get").mockReturnValue(0);
  using _ch = vi.spyOn(svg, "clientHeight", "get").mockReturnValue(0);
  using _svgRect = vi
    .spyOn(svg, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(100, 80, 400, 300));
  using _shapeRect = vi
    .spyOn(shape, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(350, 260, 220, 180));
  document.elementsFromPoint = () => [shape, svg];

  const shadowRoot = startAnnotation();
  shape.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 380, clientY: 290, bubbles: true }),
  );

  const outline = Array.from(shadowRoot.querySelectorAll("div")).find(
    (node) => node.style.display === "block" && node.style.transform === "translate(350px, 260px)",
  );
  expect(outline?.style.width).toBe("150px");
  expect(outline?.style.height).toBe("120px");
});

it("records a region, not the drawing's parts, when dragging Region over SVG and canvas", async () => {
  using _vw = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1280);
  using _vh = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(720);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const nestedSvg = svg.appendChild(document.createElementNS("http://www.w3.org/2000/svg", "svg"));
  const path = nestedSvg.appendChild(
    document.createElementNS("http://www.w3.org/2000/svg", "path"),
  );
  const canvas = document.createElement("canvas");
  document.body.append(svg, canvas);
  using _svgRect = vi
    .spyOn(svg, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, 1000, 600));
  using _nestedRect = vi
    .spyOn(nestedSvg, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(130, 130, 60, 40));
  using _pathRect = vi
    .spyOn(path, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(140, 140, 40, 20));
  using _canvasRect = vi
    .spyOn(canvas, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(200, 150, 60, 50));

  const payload = await dragRegionAndAttach(path, { x: 120, y: 120 }, { x: 280, y: 220 });

  expect(payload.elements).toHaveLength(0);
  expect(payload.regions.map((region) => region.rect)).toEqual([
    { x: 120, y: 120, width: 160, height: 100 },
  ]);
});

it("keeps page mouse handlers from seeing clicks while annotating, and restores them after", () => {
  const surface = document.body.appendChild(document.createElement("div"));
  const pageMouseDown = vi.fn();
  surface.addEventListener("mousedown", pageMouseDown);
  window.addEventListener("mousedown", pageMouseDown, true);
  try {
    startAnnotation();
    const during = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    surface.dispatchEvent(during);
    expect(pageMouseDown).not.toHaveBeenCalled();
    expect(during.defaultPrevented).toBe(true);

    for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener();
    const after = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    surface.dispatchEvent(after);
    expect(pageMouseDown).toHaveBeenCalledTimes(2);
    expect(after.defaultPrevented).toBe(false);
  } finally {
    window.removeEventListener("mousedown", pageMouseDown, true);
  }
});
