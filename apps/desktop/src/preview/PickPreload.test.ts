import type { PreviewAnnotationPayload } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import {
  CANCEL_PICK_CHANNEL,
  ELEMENT_PICKED_CHANNEL,
  START_PICK_CHANNEL,
} from "./GuestProtocol.ts";
import "./PickPreload.ts";

const ipcListeners = vi.hoisted(() => new Map<string, Array<(...args: unknown[]) => void>>());
const ipcSend = vi.hoisted(() => ({ calls: [] as unknown[][] }));
const windowKeydownListeners = vi.hoisted(() => {
  const listeners: Array<(event: KeyboardEvent) => void> = [];
  const addEventListener = window.addEventListener.bind(window);
  window.addEventListener = ((type: string, listener: unknown, options?: unknown) => {
    if (
      type === "keydown" &&
      typeof listener === "function" &&
      listener.name === "isolateOverlayKey"
    ) {
      listeners.push(listener as (event: KeyboardEvent) => void);
    }
    addEventListener(type, listener as EventListener, options as AddEventListenerOptions);
  }) as typeof window.addEventListener;
  return listeners;
});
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

const startAnnotation = (
  options: { readonly mode?: "chat" | "iter8"; readonly sendEnabled?: boolean } = {},
): ShadowRoot => {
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
    listener({}, undefined, options.sendEnabled ?? false, undefined, options.mode);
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

<<<<<<< HEAD
it("keeps comment keystrokes away from the page's capture-phase shortcuts", () => {
  const pageShortcut = vi.fn((event: KeyboardEvent) => event.preventDefault());
  window.addEventListener("keydown", pageShortcut, { capture: true });
  const shadowRoot = startAnnotation();
  const comment = shadowRoot.querySelector("textarea");
  if (!comment) throw new Error("comment textarea not found");

  comment.focus();
  const space = new KeyboardEvent("keydown", {
    key: " ",
    code: "Space",
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  comment.dispatchEvent(space);
  window.removeEventListener("keydown", pageShortcut, { capture: true });

  expect(pageShortcut).not.toHaveBeenCalled();
  expect(space.defaultPrevented).toBe(false);
});

it("keeps the annotation when Escape dismisses an IME candidate in the comment", () => {
  const shadowRoot = startAnnotation();
  const comment = shadowRoot.querySelector("textarea");
  if (!comment) throw new Error("comment textarea not found");

  comment.value = "draft";
  comment.focus();
  comment.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      isComposing: true,
      bubbles: true,
      cancelable: true,
      composed: true,
    }),
  );

  expect(shadowRoot.host.isConnected).toBe(true);
  expect(comment.value).toBe("draft");
});

const toolbarButton = (shadowRoot: ShadowRoot, label: string): HTMLButtonElement => {
  const button = Array.from(shadowRoot.querySelectorAll("button")).find(
    (candidate) => candidate.textContent === label,
  );
  if (!button) throw new Error(`${label} button not found`);
  return button;
};

const intentRadios = (shadowRoot: ShadowRoot) =>
  Array.from(shadowRoot.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]'));

const checkedIntent = (shadowRoot: ShadowRoot) =>
  intentRadios(shadowRoot)
    .filter((radio) => radio.getAttribute("aria-checked") === "true")
    .map((radio) => radio.textContent);

const pressKey = (target: Element, key: string, init: KeyboardEventInit = {}) =>
  target.dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, composed: true, ...init }),
  );

// Submitting from the keyboard ignores synthetic events, and jsdom cannot make a trusted one, so
// this hands the overlay's own window-level key listener a stand-in event that reports itself trusted.
const pressTrustedKey = (shadowRoot: ShadowRoot, key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, cancelable: true, composed: true, ...init });
  const trusted = new Proxy(event, {
    get: (target, property) => {
      if (property === "isTrusted") return true;
      if (property === "target") return shadowRoot.host;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  for (const listener of windowKeydownListeners) listener(trusted);
};

const pagePage = () => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
  })) as unknown as typeof window.matchMedia;
  document.body.innerHTML =
    '<button id="first">First</button><button id="second">Second</button><p>Plain</p>';
  const first = document.querySelector("#first")!;
  const second = document.querySelector("#second")!;
  for (const [element, x] of [
    [first, 10],
    [second, 200],
  ] as const) {
    vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
      x,
      y: 40,
      left: x,
      top: 40,
      right: x + 90,
      bottom: 70,
      width: 90,
      height: 30,
      toJSON: () => ({}),
    });
  }
  return { first, second };
};

const clickPage = (element: Element, init: MouseEventInit = {}) => {
  document.elementsFromPoint = () => [element];
  window.dispatchEvent(
    new MouseEvent("pointerdown", { button: 0, bubbles: true, cancelable: true, ...init }),
  );
};

const pickedCalls = () =>
  ipcSend.calls.filter(([channel]) => channel === ELEMENT_PICKED_CHANNEL) as Array<
    [string, PreviewAnnotationPayload | null, unknown, string]
  >;

// The DOM test environment has no native input source, so a synthetic click is untrusted and the
// overlay ignores it. This hands the button's own click listeners a trusted event instead.
const startWithTrustedClicks = (options: Parameters<typeof startAnnotation>[0] = {}) => {
  const clickListeners = new Map<Element, Array<(event: MouseEvent) => void>>();
  const addEventListener = HTMLButtonElement.prototype.addEventListener;
  const spy = vi
    .spyOn(HTMLButtonElement.prototype, "addEventListener")
    .mockImplementation(function (this: HTMLButtonElement, type, listener, listenerOptions) {
      if (type === "click" && typeof listener === "function") {
        clickListeners.set(this, [...(clickListeners.get(this) ?? []), listener]);
      }
      return addEventListener.call(this, type, listener, listenerOptions);
    });
  try {
    const shadowRoot = startAnnotation(options);
    return {
      shadowRoot,
      trustedClick: (button: Element) => {
        for (const listener of clickListeners.get(button) ?? [])
          listener.call(button, { isTrusted: true } as MouseEvent);
      },
    };
  } finally {
    spy.mockRestore();
  }
};

it("starts an iter8 pick on Change with only element selection available", () => {
  const shadowRoot = startAnnotation({ mode: "iter8" });

  const group = shadowRoot.querySelector('[role="radiogroup"]');
  expect(group?.hasAttribute("hidden")).toBe(false);
  expect(intentRadios(shadowRoot).map((radio) => radio.textContent)).toEqual([
    "Fix",
    "Change",
    "Question",
    "Keep",
  ]);
  expect(checkedIntent(shadowRoot)).toEqual(["Change"]);
  expect(intentRadios(shadowRoot).map((radio) => radio.tabIndex)).toEqual([-1, 0, -1, -1]);
  expect(shadowRoot.querySelector("textarea")?.placeholder).toBe("What should change?");
  for (const label of ["Region", "Draw", "Erase"])
    expect(toolbarButton(shadowRoot, label).hidden, label).toBe(true);
  expect(toolbarButton(shadowRoot, "Select").hidden).toBe(false);
  expect(
    shadowRoot.querySelector('[aria-label="Expand annotation editor"]')?.hasAttribute("hidden"),
  ).toBe(true);
  expect(toolbarButton(shadowRoot, "Add").textContent).toBe("Add");
});

it("ignores the region and drawing shortcuts in an iter8 pick", () => {
  startAnnotation({ mode: "iter8" });

  pressKey(document.body, "r");
  pressKey(document.body, "d");

  expect(document.documentElement.getAttribute("data-t3code-annotation-tool")).toBe("select");
});

it("keeps the chat annotation without the intent control and with every tool", () => {
  const shadowRoot = startAnnotation();

  expect(shadowRoot.querySelector('[role="radiogroup"]')?.hasAttribute("hidden")).toBe(true);
  expect(toolbarButton(shadowRoot, "Region").hidden).toBe(false);
  expect(toolbarButton(shadowRoot, "Draw").hidden).toBe(false);
  expect(shadowRoot.querySelector("textarea")?.placeholder).toBe("Describe the change…");
  expect(toolbarButton(shadowRoot, "Attach").textContent).toBe("Attach");
});

it("moves the intent with the arrow keys, wrapping at the ends, and retitles the comment", () => {
  const shadowRoot = startAnnotation({ mode: "iter8" });
  const comment = shadowRoot.querySelector("textarea")!;
  const [fix, change, question, keep] = intentRadios(shadowRoot);

  change!.focus();
  pressKey(change!, "ArrowRight");
  expect(checkedIntent(shadowRoot)).toEqual(["Question"]);
  expect(shadowRoot.activeElement).toBe(question);
  expect(comment.placeholder).toBe("What do you want to know?");

  pressKey(question!, "ArrowDown");
  expect(checkedIntent(shadowRoot)).toEqual(["Keep"]);
  expect(comment.placeholder).toBe("What should stay as it is?");

  pressKey(keep!, "ArrowRight");
  expect(checkedIntent(shadowRoot)).toEqual(["Fix"]);
  expect(comment.placeholder).toBe("What is wrong?");

  pressKey(fix!, "ArrowLeft");
  expect(checkedIntent(shadowRoot)).toEqual(["Keep"]);

  pressKey(keep!, "ArrowUp");
  expect(checkedIntent(shadowRoot)).toEqual(["Question"]);

  change!.click();
  expect(checkedIntent(shadowRoot)).toEqual(["Change"]);
  expect(comment.placeholder).toBe("What should change?");
});

it("replaces the selected element instead of adding a second one in an iter8 pick", async () => {
  const { first, second } = pagePage();
  const { shadowRoot, trustedClick } = startWithTrustedClicks({ mode: "iter8" });
  ipcSend.calls.length = 0;

  clickPage(first);
  clickPage(second, { shiftKey: true });
  trustedClick(toolbarButton(shadowRoot, "Add"));

  await vi.waitFor(() => expect(pickedCalls()).toHaveLength(1));
  const [, annotation] = pickedCalls()[0]!;
  expect(annotation?.elements).toHaveLength(1);
  expect(annotation?.iter8?.anchor.selector).toEqual(["button#second"]);
});

it("adds an iter8 note with the chosen intent and anchor, even on Cmd/Ctrl+Enter", async () => {
  const { second } = pagePage();
  const shadowRoot = startAnnotation({ mode: "iter8", sendEnabled: true });
  ipcSend.calls.length = 0;
  clickPage(second);
  const comment = shadowRoot.querySelector("textarea")!;
  const question = intentRadios(shadowRoot)[2]!;
  question.click();
  comment.value = "Why is this here?";
  comment.focus();

  pressTrustedKey(shadowRoot, "Enter", { ctrlKey: true });

  await vi.waitFor(() => expect(pickedCalls()).toHaveLength(1));
  const [, annotation, , submission] = pickedCalls()[0]!;
  expect(submission).toBe("attach");
  expect(annotation?.comment).toBe("Why is this here?");
  expect(annotation?.iter8).toEqual({
    intent: "question",
    anchor: {
      selector: ["button#second"],
      role: "button",
      text: "Second",
      box: { x: 200, y: 40, width: 90, height: 30 },
    },
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio,
    },
    theme: "light",
  });
});

it("returns a chat annotation without an iter8 field", async () => {
  const { first } = pagePage();
  const { shadowRoot, trustedClick } = startWithTrustedClicks();
  ipcSend.calls.length = 0;

  clickPage(first);
  trustedClick(toolbarButton(shadowRoot, "Attach"));

  await vi.waitFor(() => expect(pickedCalls()).toHaveLength(1));
  const [, annotation, , submission] = pickedCalls()[0]!;
  expect(submission).toBe("attach");
  expect(annotation).not.toHaveProperty("iter8");
});

it("cancels an iter8 pick on Escape with no annotation", () => {
  const { first } = pagePage();
  const shadowRoot = startAnnotation({ mode: "iter8" });
  ipcSend.calls.length = 0;
  clickPage(first);
  const comment = shadowRoot.querySelector("textarea")!;
  comment.value = "half a note";
  comment.focus();

  pressKey(comment, "Escape");

  expect(pickedCalls()).toEqual([[ELEMENT_PICKED_CHANNEL, null]]);
  expect(shadowRoot.host.isConnected).toBe(false);
});

it.each([
  { scrolled: false, rect: { x: 40, y: 60, width: 200, height: 120 } },
  // The last rect would point at whatever now sits there, so no crop beats a wrong one.
  { scrolled: true, rect: { x: 0, y: 0, width: 0, height: 0 } },
])(
  "submits a replaced element's last rect unless the page scrolled ($scrolled)",
  async ({ scrolled, rect }) => {
    ipcSend.calls.length = 0;
    const card = document.body.appendChild(document.createElement("div"));
    const pickedRect = new DOMRect(40, 60, 200, 120);
    // Browsers report a detached element at 0x0 in the corner.
    using _rect = vi
      .spyOn(card, "getBoundingClientRect")
      .mockImplementation(() => (card.isConnected ? pickedRect : new DOMRect()));
    document.elementsFromPoint = () => [card];
    using listeners = vi.spyOn(HTMLButtonElement.prototype, "addEventListener");
    const shadowRoot = startAnnotation();

    card.dispatchEvent(
      new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
    );
    // A polling page re-renders while the comment is written and replaces the picked node.
    card.replaceWith(document.createElement("div"));
    if (scrolled) window.dispatchEvent(new Event("scroll"));
    const attach = Array.from(shadowRoot.querySelectorAll("button")).find(
      (button) => button.textContent === "Attach",
    );
    if (!attach) throw new Error("Attach button not found");
    attach.click();
    expect(attach.disabled).toBe(false);
    expect(ipcSend.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(false);
    const listenerIndex = listeners.mock.contexts.findIndex(
      (target, index) => target === attach && listeners.mock.calls[index]?.[0] === "click",
    );
    const listener = listeners.mock.calls[listenerIndex]?.[1];
    if (typeof listener !== "function") throw new Error("Attach click listener not found");
    // The DOM test environment has no native input source.
    listener.call(attach, { isTrusted: true } as MouseEvent);

    await vi.waitFor(() =>
      expect(ipcSend.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(true),
    );
    const [, annotation] =
      ipcSend.calls.find(([channel]) => channel === ELEMENT_PICKED_CHANNEL) ?? [];
    expect((annotation as { elements: Array<{ rect: unknown }> }).elements[0]?.rect).toEqual(rect);
  },
);

||||||| 163c174803
it("keeps comment keystrokes away from the page's capture-phase shortcuts", () => {
  const pageShortcut = vi.fn((event: KeyboardEvent) => event.preventDefault());
  window.addEventListener("keydown", pageShortcut, { capture: true });
  const shadowRoot = startAnnotation();
  const comment = shadowRoot.querySelector("textarea");
  if (!comment) throw new Error("comment textarea not found");

  comment.focus();
  const space = new KeyboardEvent("keydown", {
    key: " ",
    code: "Space",
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  comment.dispatchEvent(space);
  window.removeEventListener("keydown", pageShortcut, { capture: true });

  expect(pageShortcut).not.toHaveBeenCalled();
  expect(space.defaultPrevented).toBe(false);
});

it("keeps the annotation when Escape dismisses an IME candidate in the comment", () => {
  const shadowRoot = startAnnotation();
  const comment = shadowRoot.querySelector("textarea");
  if (!comment) throw new Error("comment textarea not found");

  comment.value = "draft";
  comment.focus();
  comment.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      isComposing: true,
      bubbles: true,
      cancelable: true,
      composed: true,
    }),
  );

  expect(shadowRoot.host.isConnected).toBe(true);
  expect(comment.value).toBe("draft");
});

it.each([
  { scrolled: false, rect: { x: 40, y: 60, width: 200, height: 120 } },
  // The last rect would point at whatever now sits there, so no crop beats a wrong one.
  { scrolled: true, rect: { x: 0, y: 0, width: 0, height: 0 } },
])(
  "submits a replaced element's last rect unless the page scrolled ($scrolled)",
  async ({ scrolled, rect }) => {
    ipcSend.calls.length = 0;
    const card = document.body.appendChild(document.createElement("div"));
    const pickedRect = new DOMRect(40, 60, 200, 120);
    // Browsers report a detached element at 0x0 in the corner.
    using _rect = vi
      .spyOn(card, "getBoundingClientRect")
      .mockImplementation(() => (card.isConnected ? pickedRect : new DOMRect()));
    document.elementsFromPoint = () => [card];
    using listeners = vi.spyOn(HTMLButtonElement.prototype, "addEventListener");
    const shadowRoot = startAnnotation();

    card.dispatchEvent(
      new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
    );
    // A polling page re-renders while the comment is written and replaces the picked node.
    card.replaceWith(document.createElement("div"));
    if (scrolled) window.dispatchEvent(new Event("scroll"));
    const attach = Array.from(shadowRoot.querySelectorAll("button")).find(
      (button) => button.textContent === "Attach",
    );
    if (!attach) throw new Error("Attach button not found");
    attach.click();
    expect(attach.disabled).toBe(false);
    expect(ipcSend.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(false);
    const listenerIndex = listeners.mock.contexts.findIndex(
      (target, index) => target === attach && listeners.mock.calls[index]?.[0] === "click",
    );
    const listener = listeners.mock.calls[listenerIndex]?.[1];
    if (typeof listener !== "function") throw new Error("Attach click listener not found");
    // The DOM test environment has no native input source.
    listener.call(attach, { isTrusted: true } as MouseEvent);

    await vi.waitFor(() =>
      expect(ipcSend.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(true),
    );
    const [, annotation] =
      ipcSend.calls.find(([channel]) => channel === ELEMENT_PICKED_CHANNEL) ?? [];
    expect((annotation as { elements: Array<{ rect: unknown }> }).elements[0]?.rect).toEqual(rect);
  },
);

=======
>>>>>>> 48308f146c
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

const FRAME_SHIELD = "[data-t3code-annotation-input]";

const framePage = () => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
  })) as unknown as typeof window.matchMedia;
  for (const [property, value] of [
    ["clientWidth", 1280],
    ["clientHeight", 800],
  ] as const)
    Object.defineProperty(document.documentElement, property, { value, configurable: true });
  document.body.innerHTML = '<iframe id="embed" src="about:blank"></iframe><p>Plain</p>';
  const frame = document.querySelector("iframe")!;
  const place = (rect: { x: number; y: number; width: number; height: number }) =>
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue({
      ...rect,
      left: rect.x,
      top: rect.y,
      right: rect.x + rect.width,
      bottom: rect.y + rect.height,
      toJSON: () => ({}),
    });
  place({ x: 50, y: 60, width: 300, height: 200 });
  return { frame, place };
};

const shields = () => Array.from(document.querySelectorAll<HTMLElement>(FRAME_SHIELD));

it("selects an iframe as a whole when an iter8 pick lands over it", async () => {
  const { frame } = framePage();
  const { shadowRoot, trustedClick } = startWithTrustedClicks({ mode: "iter8" });
  ipcSend.calls.length = 0;
  const [shield] = shields();
  expect(shield).toBeDefined();
  // Hit-testing lists the shield first, then the frame beneath it.
  document.elementsFromPoint = () => [shield!, frame, document.body, document.documentElement];
  const press = new PointerEvent("pointerdown", {
    button: 0,
    clientX: 100,
    clientY: 100,
    bubbles: true,
    cancelable: true,
  });

  shield!.dispatchEvent(press);
  expect(press.defaultPrevented).toBe(true);
  trustedClick(toolbarButton(shadowRoot, "Add"));

  await vi.waitFor(() => expect(pickedCalls()).toHaveLength(1));
  const [, annotation] = pickedCalls()[0]!;
  expect(annotation?.elements.map((target) => target.element.tagName.toLowerCase())).toEqual([
    "iframe",
  ]);
  expect(annotation?.iter8?.anchor.selector).toEqual(["iframe#embed"]);
  expect(annotation?.iter8?.anchor.box).toEqual({ x: 50, y: 60, width: 300, height: 200 });
});

it("covers each frame with a shield of exactly its visible box, and follows it when the page moves", () => {
  const { place } = framePage();
  startAnnotation({ mode: "iter8" });

  expect(shields()).toHaveLength(1);
  expect(shields()[0]!.style.cssText).toContain("position: fixed");
  expect(
    ["left", "top", "width", "height"].map((side) => shields()[0]!.style.getPropertyValue(side)),
  ).toEqual(["50px", "60px", "300px", "200px"]);

  place({ x: 10, y: 20, width: 120, height: 90 });
  window.dispatchEvent(new Event("scroll"));

  expect(shields()).toHaveLength(1);
  expect(
    ["left", "top", "width", "height"].map((side) => shields()[0]!.style.getPropertyValue(side)),
  ).toEqual(["10px", "20px", "120px", "90px"]);
});

it("shields a frame that appears after the pick started and drops the shield when it goes", async () => {
  framePage();
  startAnnotation({ mode: "iter8" });
  const late = document.body.appendChild(document.createElement("iframe"));
  vi.spyOn(late, "getBoundingClientRect").mockReturnValue(new DOMRect(400, 100, 80, 80));

  await vi.waitFor(() => expect(shields()).toHaveLength(2));

  late.remove();
  document.querySelector("iframe")!.remove();

  await vi.waitFor(() => expect(shields()).toHaveLength(0));
});

it("draws no shield over a frame that has no visible area", () => {
  const { place } = framePage();
  place({ x: 50, y: 60, width: 0, height: 0 });

  startAnnotation({ mode: "iter8" });

  expect(shields()).toHaveLength(0);
});

it("clips a frame's shield to the viewport", () => {
  const { place } = framePage();
  place({ x: 1200, y: 700, width: 300, height: 300 });

  startAnnotation({ mode: "iter8" });

  expect(
    ["left", "top", "width", "height"].map((side) => shields()[0]!.style.getPropertyValue(side)),
  ).toEqual(["1200px", "700px", "80px", "100px"]);
});

it("removes the shields when the iter8 pick ends", () => {
  const { frame } = framePage();
  const shadowRoot = startAnnotation({ mode: "iter8" });
  expect(shields()).toHaveLength(1);
  document.elementsFromPoint = () => [frame];

  pressKey(shadowRoot.querySelector("textarea")!, "Escape");

  expect(shields()).toHaveLength(0);
});

it("leaves a chat annotation without frame shields", () => {
  framePage();

  startAnnotation();

  expect(shields()).toHaveLength(0);
});

it("adds no frame shield to a page without frames", () => {
  pagePage();

  startAnnotation({ mode: "iter8" });

  expect(shields()).toHaveLength(0);
});
