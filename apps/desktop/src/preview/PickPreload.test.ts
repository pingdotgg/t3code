import type { PreviewAnnotationPayload } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { ELEMENT_PICKED_CHANNEL, START_PICK_CHANNEL } from "./GuestProtocol.ts";
import "./PickPreload.ts";

const ipcListeners = vi.hoisted(() => new Map<string, Array<(...args: unknown[]) => void>>());
const ipcSend = vi.hoisted(() => ({ calls: [] as unknown[][] }));
const pageElementContext = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
const windowListeners = vi.hoisted(() => {
  const map = new Map<string, Array<EventListenerOrEventListenerObject>>();
  const originalAdd = window.addEventListener.bind(window);
  const originalRemove = window.removeEventListener.bind(window);
  window.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    map.set(type, [...(map.get(type) ?? []), listener]);
    return originalAdd(type, listener, options);
  }) as typeof window.addEventListener;
  window.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => {
    const existing = map.get(type);
    if (existing) {
      map.set(
        type,
        existing.filter((entry) => entry !== listener),
      );
    }
    return originalRemove(type, listener, options);
  }) as typeof window.removeEventListener;
  return map;
});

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

const startAnnotation = (selectContextTarget = false): ShadowRoot => {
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
    listener({}, undefined, false, undefined, selectContextTarget);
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

it("pre-selects the right-clicked element when started from the context menu", () => {
  using _clientWidth = vi
    .spyOn(document.documentElement, "clientWidth", "get")
    .mockReturnValue(800);
  using _clientHeight = vi
    .spyOn(document.documentElement, "clientHeight", "get")
    .mockReturnValue(600);
  const button = document.body.appendChild(document.createElement("button"));
  button.id = "checkout";
  button.getBoundingClientRect = () =>
    ({
      left: 40,
      top: 60,
      right: 160,
      bottom: 96,
      width: 120,
      height: 36,
      x: 40,
      y: 60,
      toJSON: () => ({}),
    }) as DOMRect;
  const hitTest = vi.fn<() => Element[]>(() => [button]);
  document.elementsFromPoint = hitTest;
  const invokeWindowListeners = (type: string, event: unknown) => {
    for (const listener of windowListeners.get(type) ?? []) {
      if (typeof listener === "function") listener(event as Event);
      else listener.handleEvent(event as Event);
    }
  };

  invokeWindowListeners("contextmenu", { isTrusted: true, clientX: 64, clientY: 96 });
  const shadowRoot = startAnnotation(true);
  expect(hitTest).toHaveBeenCalledWith(64, 96);
  const attach = Array.from(shadowRoot.querySelectorAll("button")).find(
    (candidate) => candidate.textContent === "Attach",
  );
  expect(attach?.disabled).toBe(false);
  expect(shadowRoot.textContent).toContain("button#checkout");

  invokeWindowListeners("contextmenu", { isTrusted: true, clientX: 64, clientY: 96 });
  const replacement = document.createElement("button");
  replacement.id = "replacement";
  replacement.getBoundingClientRect = button.getBoundingClientRect;
  button.replaceWith(replacement);
  hitTest.mockReturnValue([replacement]);
  const replacedRoot = startAnnotation(true);
  const replacedAttach = Array.from(replacedRoot.querySelectorAll("button")).find(
    (candidate) => candidate.textContent === "Attach",
  );
  expect(replacedAttach?.disabled).toBe(true);
  expect(replacedRoot.textContent).not.toContain("button#replacement");

  // A DOM-connected target that collapses to 0x0 before Annotate starts falls back to standard mode.
  const tooltip = document.body.appendChild(document.createElement("div"));
  tooltip.id = "ephemeral-tooltip";
  tooltip.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
      width: 0,
      height: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  hitTest.mockReturnValue([tooltip]);
  invokeWindowListeners("contextmenu", { isTrusted: true, clientX: 64, clientY: 96 });
  const collapsedRoot = startAnnotation(true);
  const collapsedAttach = Array.from(collapsedRoot.querySelectorAll("button")).find(
    (candidate) => candidate.textContent === "Attach",
  );
  expect(collapsedAttach?.disabled).toBe(true);
  expect(collapsedRoot.textContent).not.toContain("div#ephemeral-tooltip");

  // A DOM-connected target hidden via CSS visibility while the menu is open falls back to standard mode.
  for (const visibility of ["hidden", "collapse"] as const) {
    const hidden = document.body.appendChild(document.createElement("div"));
    hidden.id = `hidden-${visibility}`;
    hidden.getBoundingClientRect = button.getBoundingClientRect;
    hitTest.mockReturnValue([hidden]);
    invokeWindowListeners("contextmenu", { isTrusted: true, clientX: 64, clientY: 96 });
    hidden.style.visibility = visibility;
    const hiddenRoot = startAnnotation(true);
    const hiddenAttach = Array.from(hiddenRoot.querySelectorAll("button")).find(
      (candidate) => candidate.textContent === "Attach",
    );
    expect(hiddenAttach?.disabled).toBe(true);
    expect(hiddenRoot.textContent).not.toContain(`div#hidden-${visibility}`);
  }

  // A right-click cleared by scrolling does not pre-select.
  hitTest.mockReturnValue([replacement]);
  invokeWindowListeners("contextmenu", { isTrusted: true, clientX: 10, clientY: 20 });
  hitTest.mockClear();
  invokeWindowListeners("scroll", { isTrusted: true });
  const clearedRoot = startAnnotation(true);
  expect(hitTest).not.toHaveBeenCalled();
  const clearedAttach = Array.from(clearedRoot.querySelectorAll("button")).find(
    (candidate) => candidate.textContent === "Attach",
  );
  expect(clearedAttach?.disabled).toBe(true);
});
