import type { PreviewAnnotationPayload } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import {
  ANNOTATION_FRAME_CHANNEL,
  CANCEL_PICK_CHANNEL,
  CAPTURE_ANNOTATION_CHANNEL,
  ELEMENT_PICKED_CHANNEL,
  START_PICK_CHANNEL,
} from "./GuestProtocol.ts";
import "./PickPreload.ts";

const ipcListeners = vi.hoisted(() => new Map<string, Array<(...args: unknown[]) => void>>());
const ipcSend = vi.hoisted(() => ({ calls: [] as unknown[][] }));
const pageElementContext = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));

vi.mock("electron", () => ({
  ipcRenderer: {
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      ipcListeners.set(channel, [...(ipcListeners.get(channel) ?? []), listener]);
    },
    off: () => {},
    send: (...args: unknown[]) => {
      ipcSend.calls.push(args);
    },
    invoke: async () => undefined,
  },
}));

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

const channelCalls = (channel: string) => ipcSend.calls.filter(([sent]) => sent === channel);

/** Starts an annotation and selects `element`; the returned function clicks Attach. */
const pick = (element: Element) => {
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
  return async () => {
    // The DOM test environment has no native input source.
    listener.call(attach, { isTrusted: true } as MouseEvent);
    await vi.waitFor(() => expect(channelCalls(ELEMENT_PICKED_CHANNEL)).toHaveLength(1));
    const [, annotation, cropRect] = channelCalls(ELEMENT_PICKED_CHANNEL)[0] ?? [];
    return { annotation: annotation as PreviewAnnotationPayload, cropRect };
  };
};

const pickAndAttach = async (element: Element) =>
  (await pick(element)()).annotation.elements[0]?.element;

/** Waits for the guest's nth frame request and answers it as main does once it has the frame. */
const frameCaptured = async (count: number) => {
  await vi.waitFor(() => expect(channelCalls(CAPTURE_ANNOTATION_CHANNEL)).toHaveLength(count));
  for (const listener of ipcListeners.get(ANNOTATION_FRAME_CHANNEL) ?? []) listener({});
};

const placedAt = (element: Element, y: number) =>
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue(new DOMRect(10, y, 200, 30));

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

it("switches tools by physical key on a non-Latin layout, but not for punctuation", () => {
  startAnnotation();

  window.dispatchEvent(new KeyboardEvent("keydown", { key: ".", code: "KeyE" }));
  expect(document.documentElement.getAttribute("data-t3code-annotation-tool")).toBe("select");
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "в", code: "KeyD" }));

  expect(document.documentElement.getAttribute("data-t3code-annotation-tool")).toBe("draw");
});

it("asks for the screenshot before the element lookup, with the editor hidden", async () => {
  let sentBeforeLookup: unknown[] = [];
  let editorShownAtLookup: boolean | undefined;
  pageElementContext.mockImplementationOnce(async () => {
    sentBeforeLookup = ipcSend.calls.map(([channel]) => channel);
    editorShownAtLookup = Array.from(document.querySelectorAll("*")).some(
      (host) => host.shadowRoot?.querySelector("textarea")?.checkVisibility() === true,
    );
    return null;
  });
  const card = document.body.appendChild(document.createElement("div"));
  await pickAndAttach(card);

  expect(sentBeforeLookup).toContain(CAPTURE_ANNOTATION_CHANNEL);
  expect(sentBeforeLookup).not.toContain(ELEMENT_PICKED_CHANNEL);
  expect(editorShownAtLookup).toBe(false);
  card.remove();
});

it("attaches the frame kept from selection when the page changes before Attach", async () => {
  const item = document.body.appendChild(document.createElement("div"));
  using place = placedAt(item, 100);
  const attach = pick(item);
  await frameCaptured(1);

  // The page re-renders: the picked surface moves away and is unmounted.
  place.mockReturnValue(new DOMRect(10, 400, 200, 30));
  item.remove();
  const { annotation, cropRect } = await attach();

  expect(channelCalls(CAPTURE_ANNOTATION_CHANNEL)).toHaveLength(1);
  expect(annotation.elements[0]?.rect).toEqual({ x: 10, y: 100, width: 200, height: 30 });
  expect(cropRect).toEqual({ x: -10, y: 80, width: 240, height: 70 });
});

it("captures again at Attach when a scroll brings back a target the kept frame lacks", async () => {
  // jsdom lays nothing out: give the viewport and the scrolling panel their sizes.
  using _viewportWidth = vi
    .spyOn(document.documentElement, "clientWidth", "get")
    .mockReturnValue(1024);
  using _viewportHeight = vi
    .spyOn(document.documentElement, "clientHeight", "get")
    .mockReturnValue(768);
  const panel = document.body.appendChild(document.createElement("div"));
  // jsdom does not expand the overflow shorthand.
  panel.style.overflowY = "auto";
  using _panelPlace = vi
    .spyOn(panel, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 200, 400, 400));
  using _panelWidth = vi.spyOn(panel, "clientWidth", "get").mockReturnValue(400);
  using _panelHeight = vi.spyOn(panel, "clientHeight", "get").mockReturnValue(400);
  const first = panel.appendChild(document.createElement("div"));
  const second = panel.appendChild(document.createElement("div"));
  using firstPlace = placedAt(first, 220);
  using secondPlace = placedAt(second, 450);
  const attach = pick(first);
  await frameCaptured(1);

  // The panel scrolled 100px: the first row is inside the window, but clipped above the panel.
  firstPlace.mockReturnValue(new DOMRect(10, 120, 200, 30));
  secondPlace.mockReturnValue(new DOMRect(10, 350, 200, 30));
  document.elementsFromPoint = () => [second];
  second.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, shiftKey: true, clientX: 100, clientY: 360 }),
  );
  await frameCaptured(2);
  firstPlace.mockReturnValue(new DOMRect(10, 220, 200, 30));
  secondPlace.mockReturnValue(new DOMRect(10, 450, 200, 30));
  const { annotation } = await attach();

  expect(channelCalls(CAPTURE_ANNOTATION_CHANNEL)).toHaveLength(3);
  expect(annotation.elements.map((element) => element.rect.y)).toEqual([220, 450]);
  panel.remove();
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
