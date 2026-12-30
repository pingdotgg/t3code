import type {
  DesktopPreviewAnnotationVoiceConfig,
  PreviewAnnotationPayload,
} from "@t3tools/contracts/ipc";
import { expect, it, vi } from "vite-plus/test";

import {
  ANNOTATION_VOICE_EVENT_CHANNEL,
  ANNOTATION_VOICE_STATE_CHANNEL,
  CANCEL_PICK_CHANNEL,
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

const startAnnotation = (voice?: DesktopPreviewAnnotationVoiceConfig): ShadowRoot => {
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
  for (const listener of ipcListeners.get(START_PICK_CHANNEL) ?? [])
    listener({}, undefined, false, voice);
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

it("switches tools by physical key on a non-Latin layout, but not for punctuation", () => {
  startAnnotation();

  window.dispatchEvent(new KeyboardEvent("keydown", { key: ".", code: "KeyE" }));
  expect(document.documentElement.getAttribute("data-t3code-annotation-tool")).toBe("select");
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "в", code: "KeyD" }));

  expect(document.documentElement.getAttribute("data-t3code-annotation-tool")).toBe("draw");
  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
});

it("ignores tool shortcuts and Escape that are modified or owned by the input method", () => {
  ipcSend.calls.length = 0;
  startAnnotation();

  for (const guard of [
    { metaKey: true },
    { ctrlKey: true },
    { altKey: true },
    { shiftKey: true },
    { modifierAltGraph: true },
    { keyCode: 229 },
  ]) {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", code: "KeyR", ...guard }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", ...guard }));
    expect(document.documentElement.getAttribute("data-t3code-annotation-tool")).toBe("select");
  }
  expect(ipcSend.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(false);

  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  expect(ipcSend.calls).toContainEqual([ELEMENT_PICKED_CHANNEL, null]);
});

it("cancels dictation once on a held Escape and keeps the annotation open", () => {
  using _getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  using listeners = vi.spyOn(window, "addEventListener");
  startAnnotation({ sessionId: "voice-1", shortcuts: [] });
  const onKeyDown = listeners.mock.calls.find(([type]) => type === "keydown")?.[1];
  if (typeof onKeyDown !== "function") throw new Error("keydown listener not found");
  const setDictating = (dictating: boolean) => {
    for (const listener of ipcListeners.get(ANNOTATION_VOICE_STATE_CHANNEL) ?? []) {
      listener(
        {},
        {
          tabId: "tab-1",
          sessionId: "voice-1",
          available: true,
          phase: dictating ? "recording" : "idle",
          status: null,
          errorAction: null,
          preview: null,
          level: 0,
          shortcutLabel: null,
          freezesEditor: dictating,
          blocksSubmission: dictating,
          draft: null,
        },
      );
    }
  };
  // Dictation only accepts trusted events, which a script cannot dispatch.
  const pressEscape = (init: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { key: "Escape", ...init });
    onKeyDown.call(
      window,
      new Proxy(event, {
        get: (target, property) => {
          if (property === "isTrusted") return true;
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    );
  };

  setDictating(true);
  ipcSend.calls.length = 0;
  pressEscape({ shiftKey: true });
  pressEscape({ repeat: true });
  setDictating(false);
  pressEscape({ repeat: true });

  expect(
    ipcSend.calls.filter(([channel]) => channel === ANNOTATION_VOICE_EVENT_CHANNEL),
  ).toHaveLength(1);
  expect(document.documentElement.getAttribute("data-t3code-annotation-tool")).toBe("select");
  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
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

it("outlines all of a hovered popup item, not just the part inside the scroll box under it", () => {
  using _width = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
  using _height = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
  const scroller = document.body.appendChild(document.createElement("div"));
  scroller.style.overflowX = "auto";
  scroller.style.overflowY = "auto";
  scroller.getBoundingClientRect = () => new DOMRect(40, 40, 300, 160);
  using _scrollerWidth = vi.spyOn(scroller, "clientWidth", "get").mockReturnValue(300);
  using _scrollerHeight = vi.spyOn(scroller, "clientHeight", "get").mockReturnValue(160);
  // A popover sits in the top layer, so the scroll box it is nested in no longer clips it.
  const popup = scroller.appendChild(document.createElement("div"));
  popup.setAttribute("popover", "");
  popup.style.position = "fixed";
  popup.showPopover();
  // jsdom never matches `:popover-open`; Chromium does once `showPopover()` runs.
  const matches = Element.prototype.matches;
  using _popoverOpen = vi
    .spyOn(popup, "matches")
    .mockImplementation(
      (selector: string) => selector.includes(":popover-open") || matches.call(popup, selector),
    );
  popup.getBoundingClientRect = () => new DOMRect(0, 0, 340, 60);
  const item = popup.appendChild(document.createElement("label"));
  item.getBoundingClientRect = () => new DOMRect(10, 10, 320, 40);
  document.elementsFromPoint = () => [item, popup, scroller];
  const shadowRoot = startAnnotation();

  item.dispatchEvent(new PointerEvent("pointermove", { clientX: 20, clientY: 20, bubbles: true }));

  const outlines = Array.from(shadowRoot.querySelectorAll<HTMLElement>("div")).filter(
    (box) => box.style.display === "block" && box.style.transform.startsWith("translate("),
  );
  expect(outlines.map((box) => [box.style.transform, box.style.width, box.style.height])).toEqual([
    ["translate(10px, 10px)", "320px", "40px"],
  ]);
  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
  scroller.remove();
});

it("still clips a hovered item in a fixed menu to the transformed container that holds it", () => {
  using _width = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
  using _height = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
  // A transform makes the container the fixed menu's containing block, so it still clips the menu.
  const container = document.body.appendChild(document.createElement("div"));
  container.style.overflowX = "hidden";
  container.style.overflowY = "hidden";
  container.style.transform = "translateZ(0)";
  container.getBoundingClientRect = () => new DOMRect(0, 0, 200, 100);
  using _containerWidth = vi.spyOn(container, "clientWidth", "get").mockReturnValue(200);
  using _containerHeight = vi.spyOn(container, "clientHeight", "get").mockReturnValue(100);
  const menu = container.appendChild(document.createElement("div"));
  menu.style.position = "fixed";
  menu.getBoundingClientRect = () => new DOMRect(150, 10, 120, 40);
  const item = menu.appendChild(document.createElement("div"));
  item.getBoundingClientRect = () => new DOMRect(150, 10, 120, 40);
  document.elementsFromPoint = () => [item, menu, container];
  const shadowRoot = startAnnotation();

  item.dispatchEvent(new PointerEvent("pointermove", { clientX: 175, clientY: 25, bubbles: true }));

  const outlines = Array.from(shadowRoot.querySelectorAll<HTMLElement>("div")).filter(
    (box) => box.style.display === "block" && box.style.transform.startsWith("translate("),
  );
  expect(outlines.map((box) => [box.style.transform, box.style.width, box.style.height])).toEqual([
    ["translate(150px, 10px)", "50px", "40px"],
  ]);
  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
  container.remove();
});

it("outlines a hovered element inside a display:contents wrapper that sets overflow", () => {
  using _width = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
  using _height = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
  // SvelteKit wraps the app in `<div style="display: contents">`. That box does not exist, so it
  // reports a zero rect, yet its computed overflow still says hidden.
  const wrapper = document.body.appendChild(document.createElement("div"));
  wrapper.style.display = "contents";
  wrapper.style.overflowX = "hidden";
  wrapper.style.overflowY = "hidden";
  wrapper.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  using _wrapperWidth = vi.spyOn(wrapper, "clientWidth", "get").mockReturnValue(0);
  using _wrapperHeight = vi.spyOn(wrapper, "clientHeight", "get").mockReturnValue(0);
  const item = wrapper.appendChild(document.createElement("button"));
  item.getBoundingClientRect = () => new DOMRect(100, 200, 128, 42);
  document.elementsFromPoint = () => [item, wrapper];
  const shadowRoot = startAnnotation();

  item.dispatchEvent(
    new PointerEvent("pointermove", { clientX: 120, clientY: 220, bubbles: true }),
  );

  const outlines = Array.from(shadowRoot.querySelectorAll<HTMLElement>("div")).filter(
    (box) => box.style.display === "block" && box.style.transform.startsWith("translate("),
  );
  expect(outlines.map((box) => [box.style.transform, box.style.width, box.style.height])).toEqual([
    ["translate(100px, 200px)", "128px", "42px"],
  ]);
  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
  wrapper.remove();
});

it("disables the style-editor toggle when only regions or freehand strokes are annotated", () => {
  const shadowRoot = startAnnotation();
  const adjust = shadowRoot.querySelector<HTMLButtonElement>(
    'button[aria-label="Expand annotation editor"]',
  );
  if (!adjust) throw new Error("adjust button not found");
  expect(adjust.disabled).toBe(true);

  // Switch to Region tool and draw a region on empty space (no DOM elements selected).
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", code: "KeyR" }));
  document.body.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 20, clientY: 30, bubbles: true }),
  );
  window.dispatchEvent(
    new PointerEvent("pointerup", { button: 0, clientX: 100, clientY: 70, bubbles: true }),
  );
  expect(adjust.disabled).toBe(true);
  expect(adjust.getAttribute("aria-expanded")).toBe("false");

  // Also add a freehand stroke without selecting any DOM element.
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "d", code: "KeyD" }));
  document.body.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 120, clientY: 120, bubbles: true }),
  );
  window.dispatchEvent(
    new PointerEvent("pointermove", { clientX: 160, clientY: 150, bubbles: true }),
  );
  window.dispatchEvent(
    new PointerEvent("pointerup", { button: 0, clientX: 160, clientY: 150, bubbles: true }),
  );
  expect(adjust.disabled).toBe(true);
  expect(adjust.getAttribute("aria-expanded")).toBe("false");

  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
});

it("collapses and resets the style editor when the last selected element is removed while other targets remain", () => {
  const layoutCallbacks: FrameRequestCallback[] = [];
  using _raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    layoutCallbacks.push(cb);
    return layoutCallbacks.length;
  });
  using _caf = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
    layoutCallbacks.length = 0;
  });

  const element = document.body.appendChild(document.createElement("div"));
  element.getBoundingClientRect = () => new DOMRect(200, 200, 100, 50);
  document.elementsFromPoint = () => [element];

  const shadowRoot = startAnnotation();
  const adjust = shadowRoot.querySelector<HTMLButtonElement>(
    'button[aria-label="Expand annotation editor"]',
  );
  const dragHandle = shadowRoot.querySelector<HTMLButtonElement>(
    'button[title="Drag annotation editor"]',
  );
  const editor = adjust?.closest<HTMLDivElement>("[data-t3code-annotation-ui]");
  const stylePanel = editor?.lastElementChild as HTMLDivElement | null;
  if (!adjust || !dragHandle || !editor || !stylePanel)
    throw new Error("annotation editor controls not found");

  // Mock pointer capture methods (absent in jsdom) to verify active drag cleanup.
  let capturedPointerId: number | null = null;
  dragHandle.setPointerCapture = vi.fn((id: number) => {
    capturedPointerId = id;
  });
  dragHandle.hasPointerCapture = vi.fn((id: number) => capturedPointerId === id);
  dragHandle.releasePointerCapture = vi.fn((id: number) => {
    if (capturedPointerId === id) capturedPointerId = null;
  });

  // Select an element and expand the style editor.
  element.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 220, clientY: 220, bubbles: true }),
  );
  expect(adjust.disabled).toBe(false);
  adjust.click();
  expect(adjust.getAttribute("aria-expanded")).toBe("true");
  expect(adjust.title).toBe("Collapse annotation editor");
  expect(dragHandle.style.display).toBe("block");
  expect(stylePanel.style.display).toBe("grid");

  // Start dragging the expanded editor to a custom position (leaving drag active).
  editor.getBoundingClientRect = () => new DOMRect(200, 200, 300, 200);
  dragHandle.dispatchEvent(
    new PointerEvent("pointerdown", {
      button: 0,
      pointerId: 7,
      clientX: 210,
      clientY: 210,
      bubbles: true,
    }),
  );
  dragHandle.dispatchEvent(
    new PointerEvent("pointermove", {
      pointerId: 7,
      clientX: 510,
      clientY: 410,
      bubbles: true,
    }),
  );
  expect(editor.style.left).toBe("500px");
  expect(editor.style.top).toBe("400px");

  // Add a region target so the editor stays open when the element is removed.
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", code: "KeyR" }));
  document.body.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 20, clientY: 30, bubbles: true }),
  );
  window.dispatchEvent(
    new PointerEvent("pointerup", { button: 0, clientX: 100, clientY: 70, bubbles: true }),
  );

  // Erase the last selected element while the region remains.
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", code: "KeyE" }));
  document.body.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 220, clientY: 220, bubbles: true }),
  );

  expect(editor.style.display).toBe("flex");
  expect(adjust.disabled).toBe(true);
  expect(adjust.getAttribute("aria-expanded")).toBe("false");
  expect(adjust.title).toBe("Expand annotation editor");
  expect(adjust.getAttribute("aria-label")).toBe("Expand annotation editor");
  expect(dragHandle.style.display).toBe("none");
  expect(stylePanel.style.display).toBe("none");
  expect(capturedPointerId).toBeNull();
  expect(dragHandle.style.cursor).toBe("grab");

  // A subsequent move for the aborted drag must not reposition the collapsed editor.
  dragHandle.dispatchEvent(
    new PointerEvent("pointermove", {
      pointerId: 7,
      clientX: 650,
      clientY: 450,
      bubbles: true,
    }),
  );

  // Flushing queued layout resumes compact auto-positioning next to the remaining region (20..100, 30..70).
  editor.getBoundingClientRect = () => new DOMRect(500, 400, 300, 48);
  const flushLayout = layoutCallbacks.at(-1);
  if (!flushLayout) throw new Error("expected queued editor layout");
  flushLayout(16);
  expect(editor.style.left).toBe("108px");
  expect(editor.style.top).toBe("30px");

  // Re-selecting an element re-enables the toggle while keeping the editor collapsed until clicked.
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "v", code: "KeyV" }));
  element.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 220, clientY: 220, bubbles: true }),
  );
  expect(adjust.disabled).toBe(false);
  expect(adjust.getAttribute("aria-expanded")).toBe("false");
  expect(stylePanel.style.display).toBe("none");

  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
  element.remove();
});
