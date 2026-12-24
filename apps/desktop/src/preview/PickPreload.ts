// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- This isolated Electron preload does not run inside an Effect runtime.
import { ipcRenderer } from "electron";
import { matchesKeybindingShortcut, resolveEventKeys } from "@t3tools/shared/keybindingMatching";
import type {
  DesktopPreviewAnnotationTheme,
  DesktopPreviewAnnotationVoiceConfig,
  DesktopPreviewAnnotationVoiceEvent,
  DesktopPreviewAnnotationVoiceState,
  PickedElementPayload,
  PickedElementStackFrame,
  PreviewAnnotationPayload,
  PreviewAnnotationPoint,
  PreviewAnnotationRect,
  PreviewAnnotationRegionTarget,
  PreviewAnnotationStrokeTarget,
  PreviewAnnotationStyleChange,
  PreviewAnnotationSubmission,
} from "@t3tools/contracts/ipc";

import { createAnnotationIdSource } from "./AnnotationIds.ts";
import { resolveAnnotationSubmission } from "./AnnotationKeyboard.ts";
import {
  addStrokePoint,
  openStrokePath,
  startStroke,
  strokeBounds,
  type StrokeGeometry,
} from "./AnnotationStroke.ts";
import { previewAnnotationStyles } from "./AnnotationStyles.generated.ts";
import { pageWorld } from "./PageWorldBridge.ts";
import { pickElementAtPoint } from "./PickTarget.ts";
import { withoutPreviewAssetToken } from "./PreviewAssetUrl.ts";
import { installRecordingCursor } from "./RecordingCursor.ts";
import { createSvg } from "./SvgIcon.ts";
import { DEFAULT_RECORDING_INPUT_OPTIONS } from "./RecordingInput.ts";
import {
  ANNOTATION_CAPTURED_CHANNEL,
  ANNOTATION_SEND_ENABLED_CHANNEL,
  ANNOTATION_THEME_CHANNEL,
  ANNOTATION_VOICE_EVENT_CHANNEL,
  ANNOTATION_VOICE_STATE_CHANNEL,
  CANCEL_PICK_CHANNEL,
  ELEMENT_PICKED_CHANNEL,
  HUMAN_INPUT_CHANNEL,
  POINTER_DOWN_HOST_CHANNEL,
  PAGE_UNHANDLED_SHORTCUT_CHANNEL,
  RECORDING_CURSOR_CHANNEL,
  RECORDING_POINTER_CHANNEL,
  RECORDING_KEY_CHANNEL,
  RECORDING_INPUT_CHANNEL,
  RECORDING_CONTROLLER_CHANNEL,
  START_PICK_CHANNEL,
  THUMB_PRESS_CHANNEL,
} from "./GuestProtocol.ts";
const OVERLAY_ATTRIBUTE = "data-t3code-annotation-ui";
const INPUT_LAYER_ATTRIBUTE = "data-t3code-annotation-input";
const Z_INDEX_OVERLAY = 2147483646;
const PRIMARY = "var(--t3-primary)";
const PRIMARY_FILL = "color-mix(in srgb, var(--t3-primary) 10%, transparent)";
const MAX_MARQUEE_ELEMENTS = 20;
const ELEMENT_CONTEXT_TIMEOUT_MS = 5_000;
const CONTENT_LAYER_Z_INDEX = 1;
const CHROME_LAYER_Z_INDEX = 10;
// Page dialogs (Radix, react-remove-scroll) dismiss, refocus or block scrolling on document events
// that shadow retargeting attributes to the overlay host.
const PAGE_ISOLATED_EVENTS = [
  "pointerdown",
  "focusin",
  "focusout",
  "wheel",
  "touchstart",
  "touchmove",
] as const;

let recordingCursor: ReturnType<typeof installRecordingCursor> | null = null;
ipcRenderer.on(
  RECORDING_CURSOR_CHANNEL,
  (_event, active: unknown, inputOptions: unknown, controller: unknown) => {
    if (active === true) {
      const options =
        typeof inputOptions === "object" && inputOptions !== null
          ? {
              showKeyPresses:
                "showKeyPresses" in inputOptions && inputOptions.showKeyPresses === true,
              showMousePresses:
                "showMousePresses" in inputOptions && inputOptions.showMousePresses === true,
            }
          : DEFAULT_RECORDING_INPUT_OPTIONS;
      recordingCursor ??= installRecordingCursor(document, window, options, (input) =>
        ipcRenderer.send(RECORDING_INPUT_CHANNEL, input),
      );
      recordingCursor.setTheme(annotationTheme);
      if (controller === "agent" || controller === "human" || controller === "none")
        recordingCursor.setController(controller);
    } else {
      recordingCursor?.dispose();
      recordingCursor = null;
    }
  },
);
ipcRenderer.on(RECORDING_CONTROLLER_CHANNEL, (_event, controller: unknown, point: unknown) => {
  const humanPoint =
    typeof point === "object" &&
    point !== null &&
    "x" in point &&
    typeof point.x === "number" &&
    Number.isFinite(point.x) &&
    "y" in point &&
    typeof point.y === "number" &&
    Number.isFinite(point.y)
      ? { x: point.x, y: point.y }
      : undefined;
  if (controller === "agent" || controller === "human" || controller === "none")
    recordingCursor?.setController(controller, humanPoint);
});
ipcRenderer.on(RECORDING_KEY_CHANNEL, (_event, input: unknown) => {
  if (
    typeof input !== "object" ||
    input === null ||
    !("key" in input) ||
    typeof input.key !== "string"
  )
    return;
  recordingCursor?.keyPress({
    key: input.key,
    metaKey: "metaKey" in input && input.metaKey === true,
    ctrlKey: "ctrlKey" in input && input.ctrlKey === true,
    altKey: "altKey" in input && input.altKey === true,
    shiftKey: "shiftKey" in input && input.shiftKey === true,
  });
});
ipcRenderer.on(RECORDING_POINTER_CHANNEL, (_event, point: unknown) => {
  if (
    typeof point === "object" &&
    point !== null &&
    "x" in point &&
    typeof point.x === "number" &&
    Number.isFinite(point.x) &&
    "y" in point &&
    typeof point.y === "number" &&
    Number.isFinite(point.y)
  )
    recordingCursor?.move(
      { x: point.x, y: point.y },
      "phase" in point && point.phase === "click" ? "click" : "move",
    );
});

type AnnotationTool = "select" | "marquee" | "draw" | "erase";

interface SelectedElement {
  id: string;
  element: Element;
  outline: HTMLDivElement;
  label: HTMLDivElement;
  // Inline style before the first edit; null until something is edited.
  baselineCssText: string | null;
  editedProperties: Set<string>;
  // Last rect measured while connected; a detached node reports 0x0.
  rect: PreviewAnnotationRect;
}

interface AnnotationSession {
  teardown: (notifyMain: boolean) => void;
  applyTheme: (theme: DesktopPreviewAnnotationTheme) => void;
  setSendEnabled: (enabled: boolean) => void;
  handleOverlayKey: (event: KeyboardEvent) => void;
  handleFrameInput: (event: Event) => void;
  handleFrameLoad: (page: Document) => void;
}

let activeSession: AnnotationSession | null = null;
let annotationTheme: DesktopPreviewAnnotationTheme | null = null;

const applyAnnotationTheme = (
  host: HTMLElement,
  theme: DesktopPreviewAnnotationTheme | null,
): void => {
  if (!theme) return;
  host.style.colorScheme = theme.colorScheme;
  const variables = {
    "--t3-radius": theme.radius,
    "--t3-background": theme.background,
    "--t3-foreground": theme.foreground,
    "--t3-popover": theme.popover,
    "--t3-popover-foreground": theme.popoverForeground,
    "--t3-primary": theme.primary,
    "--t3-primary-foreground": theme.primaryForeground,
    "--t3-muted": theme.muted,
    "--t3-muted-foreground": theme.mutedForeground,
    "--t3-accent": theme.accent,
    "--t3-accent-foreground": theme.accentForeground,
    "--t3-border": theme.border,
    "--t3-input": theme.input,
    "--t3-ring": theme.ring,
    "--t3-font-sans": theme.fontSans,
    "--t3-font-mono": theme.fontMono,
  };
  for (const [name, value] of Object.entries(variables)) {
    host.style.setProperty(name, value);
  }
};

const reportHumanPointerInput = (event: PointerEvent): void => {
  if (!event.isTrusted) return;
  // The guest does not always take focus on a click, so the host's webview
  // `focus` event can't be relied on to dismiss open menus and popovers.
  ipcRenderer.sendToHost(POINTER_DOWN_HOST_CHANNEL);
  ipcRenderer.send(HUMAN_INPUT_CHANNEL, {
    kind: "pointer",
    x: event.clientX,
    y: event.clientY,
    button: event.button,
  });
};

const reportHumanKeyInput = (event: KeyboardEvent): void => {
  if (!event.isTrusted) return;
  ipcRenderer.send(HUMAN_INPUT_CHANNEL, {
    kind: "key",
    key: event.key,
    code: event.code,
  });
};

window.addEventListener("pointerdown", reportHumanPointerInput, true);
window.addEventListener("keydown", reportHumanKeyInput, true);

// Capture runs before a page can stop the event; the task delay lets every page
// listener call preventDefault before the host is told the key went unhandled.
const reportUnhandledShortcut = (event: KeyboardEvent): void => {
  if (!event.isTrusted || event.repeat || event.isComposing) return;
  if (!event.metaKey && !event.ctrlKey && !event.altKey && !/^F\d{1,2}$/u.test(event.key)) return;
  setTimeout(() => {
    if (event.defaultPrevented) return;
    ipcRenderer.send(PAGE_UNHANDLED_SHORTCUT_CHANNEL, {
      key: event.key,
      code: event.code,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
    });
  }, 0);
};

window.addEventListener("keydown", reportUnhandledShortcut, true);

// Registered before page scripts so their capture listeners never see keys typed into the
// overlay; the closed shadow root retargets those to the host, hiding that they edit text.
const isolateOverlayKey = (event: KeyboardEvent): void => {
  if (!activeSession || !(event.target instanceof Element) || !isAnnotationNode(event.target))
    return;
  activeSession.handleOverlayKey(event);
  event.stopImmediatePropagation();
};

for (const type of ["keydown", "keypress", "keyup"] as const)
  window.addEventListener(type, isolateOverlayKey, true);

type FrameElement = HTMLIFrameElement & { readonly contentDocument: Document };

/** False for cross-origin frames, whose document is out of reach. */
const isSameOriginFrame = (target: EventTarget | null): target is FrameElement =>
  target !== null && "contentDocument" in target && target.contentDocument !== null;

const FRAME_INPUT_EVENTS = [
  "pointermove",
  "pointerdown",
  "pointerup",
  "pointerout",
  "click",
  "keydown",
  "keyup",
  "scroll",
  "resize",
] as const;

const forwardFrameInput = (event: Event): void => {
  activeSession?.handleFrameInput(event);
  // What the tools consumed must not reach the page's listeners on this same window either.
  if (event.cancelBubble) event.stopImmediatePropagation();
};

// Input over a frame never reaches this window. Adding the same listener twice is a no-op, so
// frames can be revisited, and the listeners stay: a frame that turned cross-origin rejects removal.
function listenInFrame(frame: FrameElement): void {
  const page = frame.contentDocument;
  for (const type of FRAME_INPUT_EVENTS)
    page.defaultView?.addEventListener(type, forwardFrameInput, { capture: true, passive: false });
  page.addEventListener("load", onFrameLoad, true);
  if (!activeSession) return;
  // Starting a session visits every frame, so loads outside one skip the search for nested frames.
  listenInFramesOf(page);
  activeSession.handleFrameLoad(page);
}

function listenInFramesOf(page: Document): void {
  for (const frame of page.querySelectorAll("iframe, frame, object"))
    if (isSameOriginFrame(frame)) listenInFrame(frame);
}

function onFrameLoad(event: Event): void {
  if (isSameOriginFrame(event.target)) listenInFrame(event.target);
}

// Capture runs before the page's own frame load handlers, so their listeners in the frame come second.
document.addEventListener("load", onFrameLoad, true);

let replayedThumbPress: { readonly x: number; readonly y: number } | null = null;
ipcRenderer.on(
  THUMB_PRESS_CHANNEL,
  (_event, phase: unknown, x: unknown, y: unknown, button: unknown) => {
    if (phase !== "down" && phase !== "up") return;
    if (typeof x !== "number" || typeof y !== "number" || typeof button !== "number") return;
    // Main reports presses inside a frame in that frame's coordinates.
    const inFrame = document.querySelector("iframe:hover, frame:hover, object:hover, embed:hover");
    if (phase === "up") {
      const pressed = replayedThumbPress;
      replayedThumbPress = null;
      // A replayed press is always released, at its own point if the release lands in a frame.
      if (pressed) recordingCursor?.press(inFrame ? pressed : { x, y }, "up");
      return;
    }
    if (inFrame) return;
    replayedThumbPress = { x, y };
    ipcRenderer.sendToHost(POINTER_DOWN_HOST_CHANNEL);
    ipcRenderer.send(HUMAN_INPUT_CHANNEL, { kind: "pointer", x, y, button });
    recordingCursor?.press({ x, y }, "down");
  },
);

const nextId = createAnnotationIdSource();

// Nodes in a frame are instances of that frame's own DOM classes.
const realmOf = (element: Element): typeof globalThis =>
  element.ownerDocument.defaultView ?? globalThis;

// A document that was navigated away or whose frame was removed has no window.
const isOnPage = (element: Element): boolean =>
  element.isConnected && element.ownerDocument.defaultView !== null;

const enclosingFrame = (view: Window | null): HTMLElement | null =>
  (view?.frameElement as HTMLElement | null | undefined) ?? null;

/** Where a frame's viewport sits in the document that holds the frame, and its CSS scale there. */
function frameViewport(frame: HTMLElement) {
  const box = frame.getBoundingClientRect();
  const style = getComputedStyle(frame);
  const scaleX = frame.offsetWidth > 0 ? box.width / frame.offsetWidth : 1;
  const scaleY = frame.offsetHeight > 0 ? box.height / frame.offsetHeight : 1;
  return {
    x: box.left + (frame.clientLeft + (Number.parseFloat(style.paddingLeft) || 0)) * scaleX,
    y: box.top + (frame.clientTop + (Number.parseFloat(style.paddingTop) || 0)) * scaleY,
    scaleX,
    scaleY,
  };
}

/** Maps a rect from the viewport of `view` to the top viewport, where the overlay draws. */
function toTopRect(view: Window | null, rect: PreviewAnnotationRect): PreviewAnnotationRect {
  let { x, y, width, height } = rect;
  for (
    let frame = enclosingFrame(view);
    frame;
    frame = enclosingFrame(frame.ownerDocument.defaultView)
  ) {
    const viewport = frameViewport(frame);
    x = viewport.x + x * viewport.scaleX;
    y = viewport.y + y * viewport.scaleY;
    width *= viewport.scaleX;
    height *= viewport.scaleY;
  }
  return { x, y, width, height };
}

function eventPoint(event: MouseEvent): PreviewAnnotationPoint {
  const { x, y } = toTopRect(event.currentTarget as Window, {
    x: event.clientX,
    y: event.clientY,
    width: 0,
    height: 0,
  });
  return { x, y };
}

function elementRect(element: Element): PreviewAnnotationRect {
  const rect = element.getBoundingClientRect();
  return toTopRect(element.ownerDocument.defaultView, {
    x: rect.left,
    y: rect.top,
    width: rect.width,
    height: rect.height,
  });
}

function intersectRects(a: PreviewAnnotationRect, b: PreviewAnnotationRect): PreviewAnnotationRect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
    height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y),
  };
}

const normalizeRect = (
  startX: number,
  startY: number,
  endX: number,
  endY: number,
): PreviewAnnotationRect => ({
  x: Math.min(startX, endX),
  y: Math.min(startY, endY),
  width: Math.abs(endX - startX),
  height: Math.abs(endY - startY),
});

const isUsableRect = (rect: PreviewAnnotationRect): boolean => rect.width >= 3 && rect.height >= 3;

function unionRects(
  rects: ReadonlyArray<PreviewAnnotationRect>,
  padding = 20,
): PreviewAnnotationRect | null {
  if (rects.length === 0) return null;
  const left = Math.min(...rects.map((rect) => rect.x));
  const top = Math.min(...rects.map((rect) => rect.y));
  const right = Math.max(...rects.map((rect) => rect.x + rect.width));
  const bottom = Math.max(...rects.map((rect) => rect.y + rect.height));
  // Main clips to the captured viewport; clipping here would lose offscreen bounds.
  return {
    x: left - padding,
    y: top - padding,
    width: right - left + padding * 2,
    height: bottom - top + padding * 2,
  };
}

function isAnnotationNode(element: Element): boolean {
  return element instanceof Element && element.closest(`[${OVERLAY_ATTRIBUTE}]`) !== null;
}

function pickFromPoint(x: number, y: number, page: Document = document): Element | null {
  const target = pickElementAtPoint(
    page,
    x,
    y,
    (element) =>
      isAnnotationNode(element) ||
      element.hasAttribute(INPUT_LAYER_ATTRIBUTE) ||
      element === page.documentElement ||
      element === page.body,
  );
  if (!isSameOriginFrame(target)) return target;
  const viewport = frameViewport(target);
  const inner = pickFromPoint(
    (x - viewport.x) / viewport.scaleX,
    (y - viewport.y) / viewport.scaleY,
    target.contentDocument,
  );
  return inner ?? target;
}

function describeRawElement(element: Element): string {
  const tag = element.tagName.toLowerCase();
  const id = element.id ? `#${element.id}` : "";
  const classes =
    element instanceof realmOf(element).HTMLElement && typeof element.className === "string"
      ? element.className
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 2)
          .map((name) => `.${name}`)
          .join("")
      : "";
  return `${tag}${id}${classes}`;
}

function createBox(color: string, fill: string): HTMLDivElement {
  const node = document.createElement("div");
  node.setAttribute(OVERLAY_ATTRIBUTE, "");
  node.style.cssText = [
    "position:fixed",
    "pointer-events:none",
    `border:2px solid ${color}`,
    `background:${fill}`,
    "border-radius:3px",
    "box-sizing:border-box",
    "display:none",
    `z-index:${CONTENT_LAYER_Z_INDEX}`,
  ].join(";");
  return node;
}

function positionBox(node: HTMLElement, rect: PreviewAnnotationRect): void {
  if (rect.width <= 0 || rect.height <= 0) {
    node.style.display = "none";
    return;
  }
  node.style.display = "block";
  node.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
  node.style.width = `${rect.width}px`;
  node.style.height = `${rect.height}px`;
}

// Top-layer boxes are laid out against the viewport, so their ancestors never clip them. A merely
// fixed ancestor is not enough: a transformed container above it still clips it.
const isTopLayer = (element: Element): boolean =>
  element.matches(":popover-open, :modal, :fullscreen");

function visibleElementRect(element: Element): PreviewAnnotationRect {
  const { body, defaultView, documentElement } = element.ownerDocument;
  let { left, top, right, bottom } = element.getBoundingClientRect();
  if (getComputedStyle(element).position !== "fixed" && !isTopLayer(element)) {
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (ancestor === body || ancestor === documentElement) break;
      const style = getComputedStyle(ancestor);
      // A display:contents ancestor has no box, so it clips nothing, though its overflow still reads.
      if (style.display !== "contents") {
        const bounds = ancestor.getBoundingClientRect();
        const clipLeft = bounds.left + ancestor.clientLeft;
        const clipTop = bounds.top + ancestor.clientTop;
        if (style.overflowX !== "visible") {
          left = Math.max(left, clipLeft);
          right = Math.min(right, clipLeft + ancestor.clientWidth);
        }
        if (style.overflowY !== "visible") {
          top = Math.max(top, clipTop);
          bottom = Math.min(bottom, clipTop + ancestor.clientHeight);
        }
      }
      if (isTopLayer(ancestor)) break;
    }
  }
  const frame = enclosingFrame(defaultView);
  return intersectRects(
    toTopRect(defaultView, { x: left, y: top, width: right - left, height: bottom - top }),
    frame
      ? visibleElementRect(frame)
      : { x: 0, y: 0, width: documentElement.clientWidth, height: documentElement.clientHeight },
  );
}

function createLabel(): HTMLDivElement {
  const label = document.createElement("div");
  label.setAttribute(OVERLAY_ATTRIBUTE, "");
  label.className =
    "fixed z-1 max-w-70 overflow-hidden rounded-md bg-primary px-2 py-1 font-sans text-xs font-semibold text-primary-foreground shadow-md";
  label.style.cssText = [
    "position:fixed",
    "pointer-events:none",
    "white-space:nowrap",
    "text-overflow:ellipsis",
    `z-index:${CONTENT_LAYER_Z_INDEX}`,
  ].join(";");
  return label;
}

function updateSelectedVisual(target: SelectedElement): void {
  if (!isOnPage(target.element)) {
    target.outline.style.display = "none";
    target.label.style.display = "none";
    return;
  }
  target.rect = elementRect(target.element);
  const rect = visibleElementRect(target.element);
  positionBox(target.outline, rect);
  if (rect.width === 0 || rect.height === 0) {
    target.label.style.display = "none";
    return;
  }
  target.label.textContent = describeRawElement(target.element);
  target.label.style.display = "block";
  target.label.style.transform = `translate(${Math.max(4, rect.x)}px, ${Math.max(4, rect.y - 22)}px)`;
}

// Everything the page's world returns is page-controlled, so each field is checked, not trusted.
const pageField = (source: unknown, key: string): unknown =>
  typeof source === "object" && source !== null ? Reflect.get(source, key) : undefined;
const pageString = (source: unknown, key: string): string | null => {
  const value = pageField(source, key);
  return typeof value === "string" ? value : null;
};
// Script URLs, computed `url(...)` values and markup can hold an opened file's asset address.
const pageText = (source: unknown, key: string): string | null => {
  const value = pageString(source, key);
  return value === null ? null : withoutPreviewAssetToken(value, location.origin);
};
const pageNumber = (source: unknown, key: string): number | null => {
  const value = pageField(source, key);
  return typeof value === "number" && Number.isFinite(value) ? value : null;
};

const toStackFrame = (frame: unknown): PickedElementStackFrame => ({
  functionName: pageString(frame, "functionName"),
  fileName: pageText(frame, "fileName"),
  lineNumber: pageNumber(frame, "lineNumber"),
  columnNumber: pageNumber(frame, "columnNumber"),
});

/** React-internals lookups can remain pending forever; bound them so submit cannot stall the overlay. */
function withCaptureTimeout<A>(promise: Promise<A>, millis: number): Promise<A | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), millis);
    }),
  ]).finally(() => clearTimeout(timer));
}

const HTML_PREVIEW_MAX_CHARS = 500;

/** Preserve the tag, HTML, and crop rect when React context lookup fails or stalls. */
async function captureElement(element: Element): Promise<PickedElementPayload> {
  const page = element.ownerDocument;
  const base = {
    pageUrl: withoutPreviewAssetToken(page.URL, location.origin),
    pageTitle: page.title?.trim() || null,
    tagName: element.tagName.toLowerCase(),
    pickedAt: new Date().toISOString(),
  };
  try {
    const context: unknown = await withCaptureTimeout(
      Promise.resolve(pageWorld.elementContext(element)),
      ELEMENT_CONTEXT_TIMEOUT_MS,
    );
    if (typeof context === "object" && context !== null) {
      const frames = pageField(context, "stack");
      const stack = Array.isArray(frames) ? frames.map(toStackFrame) : [];
      return {
        ...base,
        selector: pageText(context, "selector"),
        htmlPreview: pageText(context, "htmlPreview") ?? "",
        componentName: pageString(context, "componentName"),
        source: stack[0] ?? null,
        stack,
        styles: pageText(context, "styles") ?? "",
      };
    }
  } catch {}
  const html = withoutPreviewAssetToken(element.outerHTML, location.origin);
  const before = html.charCodeAt(HTML_PREVIEW_MAX_CHARS - 1);
  const after = html.charCodeAt(HTML_PREVIEW_MAX_CHARS);
  const splitPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  return {
    ...base,
    selector: null,
    htmlPreview: html.slice(0, splitPair ? HTML_PREVIEW_MAX_CHARS - 1 : HTML_PREVIEW_MAX_CHARS),
    componentName: null,
    source: null,
    stack: [],
    styles: "",
  };
}

function createButton(label: string, title: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.title = title;
  button.className =
    "inline-flex h-7 cursor-pointer items-center justify-center rounded-md border border-transparent px-2 font-sans text-xs font-medium text-foreground outline-none hover:bg-accent disabled:pointer-events-none disabled:opacity-60";
  return button;
}

function styleControl(input: HTMLInputElement | HTMLSelectElement): void {
  input.setAttribute("aria-label", input.getAttribute("aria-label") ?? "Style value");
  input.className =
    "h-7 min-w-0 w-full appearance-none rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground shadow-xs outline-none";
}

function createUnitControl(input: HTMLInputElement): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.style.cssText = "position:relative;min-width:0";
  const unit = document.createElement("span");
  unit.textContent = input.dataset.unit ?? "";
  unit.className =
    "pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 font-mono text-xs text-muted-foreground";
  wrapper.append(input, unit);
  return wrapper;
}

function createField(
  labelText: string,
  input: HTMLInputElement | HTMLSelectElement,
): HTMLLabelElement {
  const label = document.createElement("label");
  label.className =
    "grid min-h-7 grid-cols-[82px_minmax(0,1fr)] items-center gap-2 font-sans text-xs font-medium text-muted-foreground";
  const text = document.createElement("span");
  text.textContent = labelText;
  styleControl(input);
  label.append(
    text,
    input instanceof HTMLInputElement && input.dataset.unit ? createUnitControl(input) : input,
  );
  return label;
}

function createStyleSection(): HTMLElement {
  const section = document.createElement("section");
  section.className = "grid gap-1 border-t border-border py-2";
  return section;
}

function createUnitInput(unit: string, placeholder = "0"): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "number";
  input.placeholder = placeholder;
  input.style.paddingRight = "30px";
  input.dataset.unit = unit;
  return input;
}

function startAnnotation(
  sendEnabled: boolean,
  voice: DesktopPreviewAnnotationVoiceConfig | undefined,
): void {
  activeSession?.teardown(false);
  let finished = false;
  const host = document.createElement("div");
  host.setAttribute(OVERLAY_ATTRIBUTE, "");
  host.setAttribute("dir", "ltr");
  host.popover = "manual";
  // Resets the UA popover box (fit-content size, auto margin, border, padding, Canvas background).
  host.style.cssText = `position:fixed;inset:0;width:auto;height:auto;margin:0;border:0;padding:0;overflow:visible;background:transparent;color:inherit;z-index:${Z_INDEX_OVERLAY};pointer-events:none`;
  applyAnnotationTheme(host, annotationTheme);
  const shadowRoot = host.attachShadow({ mode: "closed" });
  // Constructed sheets are exempt from the page's CSP style-src; <style> elements are not.
  const themeSheet = new CSSStyleSheet();
  themeSheet.replaceSync(previewAnnotationStyles);
  shadowRoot.adoptedStyleSheets = [themeSheet];

  const root = document.createElement("div");
  root.setAttribute(OVERLAY_ATTRIBUTE, "");
  root.setAttribute("dir", "ltr");
  root.className = "fixed inset-0 font-sans text-foreground";
  root.style.cssText = "pointer-events:none";
  const cursorSheet = new CSSStyleSheet();
  cursorSheet.replaceSync(
    `[${OVERLAY_ATTRIBUTE}]::backdrop { display:none !important; } html[data-t3code-annotation-tool] body, html[data-t3code-annotation-tool] body * { cursor: crosshair !important; } [${OVERLAY_ATTRIBUTE}], [${OVERLAY_ATTRIBUTE}] * { cursor: default !important; } [${OVERLAY_ATTRIBUTE}] input[type=number]::-webkit-inner-spin-button, [${OVERLAY_ATTRIBUTE}] input[type=number]::-webkit-outer-spin-button { appearance:none; margin:0; }`,
  );
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, cursorSheet];
  // A constructed sheet belongs to one document, so each frame gets its own.
  const frameCursorSheets = new Map<Document, CSSStyleSheet>();
  shadowRoot.appendChild(root);

  const hoverOutline = createBox(PRIMARY, PRIMARY_FILL);
  const marqueeBox = createBox(PRIMARY, PRIMARY_FILL);
  root.append(hoverOutline, marqueeBox);
  let hoverPoint: PreviewAnnotationPoint | null = null;
  const clearHoverOutline = (): void => {
    hoverPoint = null;
    hoverOutline.style.display = "none";
  };

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute(OVERLAY_ATTRIBUTE, "");
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", "100%");
  svg.style.cssText = "position:fixed;inset:0;overflow:visible;pointer-events:none";
  svg.style.zIndex = String(CONTENT_LAYER_Z_INDEX);
  root.appendChild(svg);

  const toolbar = document.createElement("div");
  toolbar.setAttribute(OVERLAY_ATTRIBUTE, "");
  toolbar.className =
    "pointer-events-auto fixed top-2.5 left-1/2 flex -translate-x-1/2 gap-0.5 rounded-lg border border-border bg-popover/95 p-1 text-popover-foreground shadow-lg backdrop-blur-xl";
  toolbar.style.zIndex = String(CHROME_LAYER_Z_INDEX);
  root.appendChild(toolbar);

  const editor = document.createElement("div");
  editor.setAttribute(OVERLAY_ATTRIBUTE, "");
  editor.className =
    "pointer-events-auto fixed hidden max-h-[calc(100vh-16px)] w-[min(360px,calc(100vw-16px))] flex-col overflow-hidden rounded-xl border border-border bg-popover/96 text-popover-foreground shadow-2xl backdrop-blur-xl";
  editor.style.zIndex = String(CHROME_LAYER_Z_INDEX);
  root.appendChild(editor);

  const composerRow = document.createElement("div");
  composerRow.className = "flex items-start gap-2 p-2";

  const adjust = createButton("", "Expand annotation editor");
  adjust.setAttribute("aria-label", "Expand annotation editor");
  adjust.setAttribute("aria-expanded", "false");
  adjust.className +=
    " h-8 w-8 shrink-0 bg-muted p-0 text-muted-foreground hover:bg-accent hover:text-accent-foreground";
  adjust.replaceChildren(
    createSvg(document, [
      "svg",
      { viewBox: "0 0 20 20", width: "15", height: "15", "aria-hidden": "true" },
      [
        [
          "path",
          {
            d: "M4 5h12M4 10h12M4 15h12M7 3v4M13 8v4M9 13v4",
            fill: "none",
            stroke: "currentColor",
            "stroke-width": "1.6",
            "stroke-linecap": "round",
          },
        ],
      ],
    ]),
  );
  composerRow.appendChild(adjust);

  const comment = document.createElement("textarea");
  comment.placeholder = "Describe the change…";
  comment.setAttribute("dir", "auto");
  comment.rows = 1;
  comment.className =
    "min-h-8 max-h-24 min-w-0 flex-1 resize-none overflow-y-hidden border-0 border-b border-b-transparent bg-transparent px-0 py-1.5 font-sans text-sm leading-5 text-foreground outline-none ring-0 placeholder:text-muted-foreground focus:border-b-primary focus:outline-none focus:ring-0";
  // The textarea keeps its place and height under the level bars; only its text hides.
  const commentField = document.createElement("div");
  commentField.className = "min-w-0 flex-1";
  commentField.style.position = "relative";
  comment.classList.add("w-full");
  const levelCanvas = document.createElement("canvas");
  levelCanvas.className =
    "pointer-events-none absolute inset-x-0 top-0 h-8 w-full text-muted-foreground";
  levelCanvas.setAttribute("aria-hidden", "true");
  levelCanvas.hidden = true;
  commentField.append(comment, levelCanvas);
  composerRow.appendChild(commentField);

  // Recording happens in the application renderer, which owns the microphone consent.
  // This guest only draws the controls, forwards trusted gestures, and mirrors state.
  let voicePhase: DesktopPreviewAnnotationVoiceState["phase"] = "idle";
  // Decided once when a dictation starts: a comment that already had text stays readable.
  let voiceDraftHadText = false;
  let voiceSettings = false;
  let voiceBusy = false;
  let voiceAvailable = false;
  let voiceKeyCode: string | null = null;
  let pendingVoiceSubmission: PreviewAnnotationSubmission | null = null;
  let voiceSubmissionReady = false;
  const micIcon: Parameters<typeof createSvg>[1] = [
    "svg",
    {
      viewBox: "0 0 24 24",
      width: "16",
      height: "16",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    },
    [
      ["path", { d: "M12 19v3" }],
      ["path", { d: "M19 10v2a7 7 0 0 1-14 0v-2" }],
      ["rect", { x: "9", y: "2", width: "6", height: "13", rx: "3" }],
    ],
  ];
  const voiceButton = createButton("", "Start voice input");
  voiceButton.replaceChildren(createSvg(document, micIcon));
  voiceButton.className += " h-8 w-8 shrink-0 p-0 text-muted-foreground";
  voiceButton.hidden = true;
  voiceButton.setAttribute("aria-label", "Start voice input");
  composerRow.appendChild(voiceButton);
  const voiceSkip = createButton("Skip", "Skip transcript cleanup");
  voiceSkip.className += " h-8 shrink-0 px-2.5";
  voiceSkip.hidden = true;
  composerRow.insertBefore(voiceSkip, voiceButton);
  // Only an error has a row of its own: what went wrong and a way to dismiss it.
  const voiceRow = document.createElement("div");
  voiceRow.className = "flex min-w-0 items-center justify-end gap-1 px-2 pb-2";
  voiceRow.hidden = true;
  const voiceStatusText = document.createElement("span");
  voiceStatusText.className = "min-w-0 flex-1 truncate text-right text-sm";
  voiceStatusText.style.color = "var(--t3-destructive)";
  voiceStatusText.setAttribute("role", "status");
  const voiceCancel = createButton("", "Dismiss voice input error");
  voiceCancel.setAttribute("aria-label", "Dismiss voice input error");
  voiceCancel.replaceChildren(
    createSvg(document, [
      "svg",
      { viewBox: "0 0 24 24", width: "16", height: "16", "aria-hidden": "true" },
      [
        [
          "path",
          {
            d: "m18 6-12 12M6 6l12 12",
            fill: "none",
            stroke: "currentColor",
            "stroke-width": "2",
            "stroke-linecap": "round",
          },
        ],
      ],
    ]),
  );
  voiceCancel.className += " h-7 w-7 shrink-0 p-0";
  voiceRow.append(voiceStatusText, voiceCancel);
  // Stop disables the microphone button, so its label change is not announced; this is.
  const voiceProgress = document.createElement("span");
  voiceProgress.setAttribute("role", "status");
  voiceProgress.style.cssText =
    "position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap";
  // Mirrors the app's VoiceLevelLine: one row of bars that scrolls the level, drawn only when a
  // level arrives.
  const levelHistory = Array<number>(512).fill(0);
  const reducedMotionQuery =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)")
      : null;
  const drawLevel = (level: number | null) => {
    const context = levelCanvas.getContext("2d");
    if (!context) return;
    if (level !== null) {
      levelHistory.copyWithin(0, 1);
      levelHistory[levelHistory.length - 1] = Math.min(1, Math.max(0, level) * 2.5) ** 0.75;
    }
    const width = levelCanvas.clientWidth;
    const height = levelCanvas.clientHeight;
    const scale = window.devicePixelRatio || 1;
    if (levelCanvas.width !== Math.round(width * scale))
      levelCanvas.width = Math.round(width * scale);
    if (levelCanvas.height !== Math.round(height * scale))
      levelCanvas.height = Math.round(height * scale);
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);
    context.fillStyle = getComputedStyle(levelCanvas).color;
    const reducedMotion = reducedMotionQuery?.matches ?? false;
    const bars = Math.max(1, Math.floor((width + 3) / 5));
    const current = levelHistory[levelHistory.length - 1] ?? 0;
    for (let bar = 0; bar < bars; bar++) {
      const value = reducedMotion ? 0.4 : (levelHistory[levelHistory.length - bars + bar] ?? 0);
      const barHeight = Math.max(2, value * height);
      context.globalAlpha = reducedMotion ? 0.3 + current * 0.6 : 0.35 + value * 0.6;
      context.fillRect(bar * 5, (height - barHeight) / 2, 2, barHeight);
    }
  };
  const sendVoice = (
    action: DesktopPreviewAnnotationVoiceEvent["action"],
    keyboard?: KeyboardEvent,
  ) => {
    if (!voice || finished) return;
    const event: DesktopPreviewAnnotationVoiceEvent = {
      sessionId: voice.sessionId,
      text: comment.value,
      cursor: comment.selectionStart,
      selectionEnd: comment.selectionEnd,
      action,
      ...(keyboard
        ? {
            keyboard: {
              type: keyboard.type === "keyup" ? ("keyup" as const) : ("keydown" as const),
              key: keyboard.key,
              code: keyboard.code,
              metaKey: keyboard.metaKey,
              ctrlKey: keyboard.ctrlKey,
              shiftKey: keyboard.shiftKey,
              altKey: keyboard.altKey,
              repeat: keyboard.repeat,
            },
          }
        : {}),
    };
    ipcRenderer.send(ANNOTATION_VOICE_EVENT_CHANNEL, event);
  };
  const isDictationChord = (event: KeyboardEvent) =>
    voice !== undefined &&
    voice.shortcuts.some((shortcut) =>
      matchesKeybindingShortcut(event, shortcut, navigator.platform),
    );
  for (const button of [voiceButton, voiceCancel, voiceSkip]) {
    button.addEventListener("pointerdown", (event) => event.preventDefault());
  }
  // Page scripts cannot reach the closed shadow root, and a synthetic click never counts.
  voiceButton.addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    if (voiceSettings) {
      sendVoice("settings");
      return;
    }
    if (!voiceAvailable || (voiceBusy && voicePhase !== "recording")) return;
    sendVoice(voicePhase === "recording" ? "stop" : "start");
  });
  voiceCancel.addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    pendingVoiceSubmission = null;
    sendVoice("cancel");
  });
  voiceSkip.addEventListener("click", (event) => {
    if (event.isTrusted) sendVoice("skip");
  });
  const onVoiceState = (
    _event: Electron.IpcRendererEvent,
    state: DesktopPreviewAnnotationVoiceState,
  ) => {
    if (finished || state.sessionId !== voice?.sessionId) return;
    const phaseChanged = voicePhase !== state.phase;
    const submissionChanged = voiceBusy !== state.blocksSubmission;
    const wasActive = voicePhase !== "idle" && voicePhase !== "error";
    voicePhase = state.phase;
    voiceSettings = state.errorAction === "settings";
    voiceBusy = state.blocksSubmission;
    voiceAvailable = state.available;
    comment.readOnly = state.freezesEditor;
    if (state.draft) {
      voiceSubmissionReady = pendingVoiceSubmission !== null;
      comment.value = state.draft.text;
      comment.setSelectionRange(state.draft.cursor, state.draft.cursor);
      resizeComment();
    }
    const recording = state.phase === "recording";
    const active = state.phase !== "idle" && state.phase !== "error";
    if (active && !wasActive) {
      voiceDraftHadText = comment.value.trim().length > 0;
      // Enter and Cmd/Ctrl+Enter submit only from the comment, whichever control started dictation.
      comment.focus({ preventScroll: true });
    }
    // The bars cover an empty draft from the start of recording until the transcript lands.
    const covers =
      !voiceDraftHadText &&
      (recording || state.phase === "transcribing" || state.phase === "post-processing");
    voiceButton.hidden = !state.available && !active;
    voiceButton.disabled = active && !recording;
    voiceButton.setAttribute("aria-busy", String(active && !recording));
    const label = voiceSettings
      ? "Open voice settings"
      : recording
        ? "Stop voice input"
        : active
          ? (state.status ?? "Voice input is busy")
          : "Start voice input";
    voiceButton.title =
      (!active || recording) && !voiceSettings && state.shortcutLabel
        ? `${label} (${state.shortcutLabel})`
        : label;
    voiceButton.setAttribute("aria-label", label);
    if (phaseChanged)
      voiceButton.replaceChildren(
        createSvg(
          document,
          recording
            ? [
                "svg",
                { viewBox: "0 0 12 12", width: "12", height: "12", "aria-hidden": "true" },
                [
                  [
                    "rect",
                    {
                      x: "2",
                      y: "2",
                      width: "8",
                      height: "8",
                      rx: "1.5",
                      fill: "var(--t3-destructive)",
                    },
                  ],
                ],
              ]
            : active
              ? [
                  "svg",
                  { viewBox: "0 0 24 24", width: "16", height: "16", "aria-hidden": "true" },
                  [
                    [
                      "path",
                      {
                        d: "M12 2a10 10 0 1 0 10 10",
                        fill: "none",
                        stroke: "currentColor",
                        "stroke-width": "2",
                        "stroke-linecap": "round",
                      },
                    ],
                  ],
                ]
              : micIcon,
        ),
      );
    voiceSkip.hidden = state.phase !== "post-processing";
    voiceRow.hidden = state.phase !== "error";
    voiceStatusText.textContent = state.phase === "error" ? state.status : "";
    voiceProgress.textContent = active && !recording ? (state.status ?? "") : "";
    const wasCovered = !levelCanvas.hidden;
    levelCanvas.hidden = !covers;
    comment.style.color = covers ? "transparent" : "";
    comment.style.caretColor = covers ? "transparent" : "";
    comment.placeholder = covers ? "" : "Describe the change…";
    if (covers && !wasCovered) levelHistory.fill(0);
    // After Stop the bars hold their last shape, dimmed, until the transcript takes their place.
    levelCanvas.style.opacity = recording ? "1" : "0.5";
    if (covers && (recording || !wasCovered)) drawLevel(recording ? state.level : null);
    if (phaseChanged) queueEditorLayout();
    if (phaseChanged || submissionChanged || state.draft) updateStatus();
    if (pendingVoiceSubmission !== null) {
      if (state.phase === "recording") sendVoice("stop");
      if (state.phase === "error") pendingVoiceSubmission = null;
      if (state.phase === "idle") {
        const submission = pendingVoiceSubmission;
        pendingVoiceSubmission = null;
        if (voiceSubmissionReady && submission !== null) submitAnnotation(submission);
        voiceSubmissionReady = false;
      }
    }
  };

  const dragHandle = document.createElement("button");
  dragHandle.type = "button";
  dragHandle.textContent = "⠿";
  dragHandle.title = "Drag annotation editor";
  dragHandle.className =
    "hidden h-8 w-6 shrink-0 cursor-grab select-none border-0 bg-transparent p-0 font-sans text-lg font-bold leading-5 text-muted-foreground";
  composerRow.appendChild(dragHandle);

  const submit = createButton("Attach", "Attach annotation and screenshot (Enter)");
  const updateSendHint = () => {
    submit.title = sendEnabled
      ? "Attach annotation and screenshot (Enter). Send with Cmd/Ctrl+Enter."
      : "Attach annotation and screenshot (Enter)";
  };
  updateSendHint();
  submit.className +=
    " h-8 shrink-0 border-primary bg-primary px-3 text-primary-foreground shadow-sm hover:bg-primary/90";
  composerRow.appendChild(submit);
  editor.append(composerRow, voiceRow, voiceProgress);

  const stylePanel = document.createElement("div");
  stylePanel.className =
    "hidden max-h-[min(176px,calc(100vh-180px))] overflow-auto border-t border-border bg-muted/40 px-3";
  editor.appendChild(stylePanel);

  const selected = new Map<Element, SelectedElement>();
  const regions: PreviewAnnotationRegionTarget[] = [];
  const strokes: PreviewAnnotationStrokeTarget[] = [];
  const styleChanges = new Map<string, PreviewAnnotationStyleChange>();
  const toolButtons = new Map<AnnotationTool, HTMLButtonElement>();
  // Chromium draws a PDF in its own viewer frame, so pointer and key input over it
  // never reaches this document. A transparent layer above the viewer catches the
  // pointer and takes focus for Escape and the tool keys. A PDF has no elements to
  // select, so it starts on Region.
  const isPdf = document.contentType === "application/pdf";
  const inputLayer = isPdf ? document.createElement("div") : null;
  if (inputLayer) {
    inputLayer.setAttribute(INPUT_LAYER_ATTRIBUTE, "");
    inputLayer.tabIndex = -1;
    inputLayer.style.cssText = `position:fixed;inset:0;z-index:${Z_INDEX_OVERLAY - 1};cursor:crosshair;outline:none`;
  }
  let tool: AnnotationTool = isPdf ? "marquee" : "select";
  let dragStart: PreviewAnnotationPoint | null = null;
  let activeStroke: {
    target: PreviewAnnotationStrokeTarget;
    geometry: StrokeGeometry;
    group: SVGGElement;
    path: SVGPathElement;
  } | null = null;
  let pendingCapture = false;
  let editorExpanded = false;
  let editorWasShown = false;
  let editorPosition: { left: number; top: number } | null = null;
  let editorDrag: { pointerId: number; offsetX: number; offsetY: number } | null = null;
  let editorLayoutFrame: number | null = null;

  const resizeComment = (): void => {
    const maxHeight = 96;
    comment.style.height = "auto";
    const nextHeight = Math.min(comment.scrollHeight, maxHeight);
    comment.style.height = `${nextHeight}px`;
    comment.style.overflowY = comment.scrollHeight > maxHeight ? "auto" : "hidden";
    queueEditorLayout();
  };
  comment.addEventListener("input", () => {
    resizeComment();
    sendVoice("sync");
  });

  const updateStatus = (): void => {
    const hasTargets = selected.size > 0 || regions.length > 0 || strokes.length > 0;
    if (!hasTargets && voiceBusy) {
      pendingVoiceSubmission = null;
      sendVoice("cancel");
    }
    editor.style.display = hasTargets ? "flex" : "none";
    submit.disabled = !hasTargets || voicePhase === "preparing" || pendingCapture;
    submit.style.opacity = hasTargets ? "1" : "0.45";
    adjust.disabled = !hasTargets;
    stylePanel.style.display = editorExpanded && selected.size > 0 ? "grid" : "none";
    queueEditorLayout();
    if (hasTargets && !editorWasShown) {
      editorWasShown = true;
      window.setTimeout(() => comment.focus({ preventScroll: true }), 0);
    }
  };

  const refreshToolButtons = (): void => {
    for (const [candidate, button] of toolButtons) {
      const active = candidate === tool;
      button.classList.toggle("bg-primary/10", active);
      button.classList.toggle("text-primary", active);
      button.classList.toggle("text-foreground", !active);
    }
    if (tool !== "select") clearHoverOutline();
    if (tool !== "marquee") marqueeBox.style.display = "none";
    document.documentElement.setAttribute("data-t3code-annotation-tool", tool);
  };

  const longhandsOf = (property: string): string[] => {
    const scratch = document.createElement("div").style;
    scratch.setProperty(property, "initial");
    return scratch.length > 0 ? Array.from(scratch) : [property];
  };

  // Per-property snapshots lose shorthands: one reads back as "" when its inline longhands are
  // partial or mixed-priority, and its longhands read back as "" when it holds a var(). So clear
  // the edited longhands and replay every baseline declaration that overlaps them.
  const restoreBaseline = (target: SelectedElement): void => {
    if (target.baselineCssText === null) return;
    const { HTMLElement, SVGElement } = realmOf(target.element);
    if (!(target.element instanceof HTMLElement || target.element instanceof SVGElement)) return;
    const { style } = target.element;
    const baseline = document.createElement("div").style;
    baseline.cssText = target.baselineCssText;
    const edited = new Set(Array.from(target.editedProperties).flatMap(longhandsOf));
    for (const longhand of edited) style.removeProperty(longhand);
    for (const [, property = ""] of baseline.cssText.matchAll(/(?:^|;\s*)(-?-?[a-z][\w-]*):/gi)) {
      const value = baseline.getPropertyValue(property);
      if (!value || !longhandsOf(property).some((longhand) => edited.has(longhand))) continue;
      style.setProperty(property, value, baseline.getPropertyPriority(property));
    }
  };

  const removeSelected = (target: SelectedElement): void => {
    restoreBaseline(target);
    selected.delete(target.element);
    target.outline.remove();
    target.label.remove();
    for (const [key, change] of styleChanges) {
      if (change.targetId === target.id) styleChanges.delete(key);
    }
  };

  const addSelected = (element: Element): void => {
    if (selected.has(element)) return;
    const target: SelectedElement = {
      id: nextId("element"),
      element,
      outline: createBox(PRIMARY, PRIMARY_FILL),
      label: createLabel(),
      baselineCssText: null,
      editedProperties: new Set(),
      rect: elementRect(element),
    };
    selected.set(element, target);
    root.append(target.outline, target.label);
    updateSelectedVisual(target);
    if (editorExpanded) {
      stylePanel.style.display = "grid";
      syncStyleControls();
    }
  };

  const toggleSelected = (element: Element, additive: boolean): void => {
    const existing = selected.get(element);
    if (existing) {
      removeSelected(existing);
    } else {
      if (!additive) {
        for (const target of Array.from(selected.values())) removeSelected(target);
      }
      addSelected(element);
    }
    updateStatus();
  };

  const setStyleForSelected = (property: string, value: string): void => {
    for (const target of selected.values()) {
      const { HTMLElement, SVGElement } = realmOf(target.element);
      if (!(target.element instanceof HTMLElement || target.element instanceof SVGElement))
        continue;
      target.baselineCssText ??= target.element.style.cssText;
      target.editedProperties.add(property);
      const key = `${target.id}:${property}`;
      const previousValue =
        styleChanges.get(key)?.previousValue ??
        getComputedStyle(target.element).getPropertyValue(property).trim();
      target.element.style.setProperty(property, value, "important");
      styleChanges.set(key, {
        targetId: target.id,
        selector: null,
        property,
        previousValue,
        value,
      });
      updateSelectedVisual(target);
    }
  };

  const textSection = createStyleSection();
  const colorsSection = createStyleSection();
  const bordersSection = createStyleSection();
  const sizingSection = createStyleSection();
  stylePanel.append(textSection, colorsSection, bordersSection, sizingSection);

  const fontFamily = document.createElement("select");
  for (const value of ["inherit", "system-ui", "sans-serif", "serif", "monospace"]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    fontFamily.appendChild(option);
  }
  fontFamily.addEventListener("change", () => setStyleForSelected("font-family", fontFamily.value));
  textSection.appendChild(createField("Font", fontFamily));

  const fontSize = createUnitInput("px", "16");
  fontSize.min = "1";
  fontSize.max = "300";
  fontSize.addEventListener("input", () => {
    if (fontSize.value) setStyleForSelected("font-size", `${fontSize.value}px`);
  });
  textSection.appendChild(createField("Font size", fontSize));

  const fontWeight = document.createElement("select");
  for (const value of ["300", "400", "500", "600", "700", "800", "900"]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    fontWeight.appendChild(option);
  }
  fontWeight.addEventListener("change", () => setStyleForSelected("font-weight", fontWeight.value));
  textSection.appendChild(createField("Font weight", fontWeight));

  const lineHeight = document.createElement("input");
  lineHeight.type = "text";
  lineHeight.placeholder = "normal / 1.4";
  lineHeight.addEventListener("change", () => {
    if (lineHeight.value.trim()) setStyleForSelected("line-height", lineHeight.value.trim());
  });
  textSection.appendChild(createField("Line height", lineHeight));

  const createColorRow = (
    labelText: string,
    property: string,
    section: HTMLElement,
  ): { row: HTMLLabelElement; color: HTMLInputElement; text: HTMLInputElement } => {
    const row = document.createElement("label");
    row.className =
      "grid min-h-7 grid-cols-[82px_minmax(0,1fr)] items-center gap-2 font-sans text-xs font-medium text-muted-foreground";
    const label = document.createElement("span");
    label.textContent = labelText;
    const control = document.createElement("div");
    control.className =
      "grid h-7 grid-cols-[22px_minmax(0,1fr)] items-center gap-1 rounded-md border border-input bg-background px-1 shadow-xs";
    const color = document.createElement("input");
    color.type = "color";
    color.setAttribute("aria-label", labelText);
    color.style.cssText =
      "width:20px;height:20px;padding:0;border:0;border-radius:5px;overflow:hidden;background:transparent;cursor:pointer";
    const text = document.createElement("input");
    text.type = "text";
    text.setAttribute("aria-label", `${labelText} value`);
    text.className =
      "min-w-0 w-full border-0 bg-transparent font-mono text-xs text-foreground outline-none";
    color.addEventListener("input", () => {
      text.value = color.value;
      setStyleForSelected(property, color.value);
    });
    text.addEventListener("change", () => {
      const value = text.value.trim();
      if (!value) return;
      setStyleForSelected(property, value);
      if (/^#[0-9a-f]{6}$/i.test(value)) color.value = value;
    });
    control.append(color, text);
    row.append(label, control);
    section.appendChild(row);
    return { row, color, text };
  };

  const textColor = createColorRow("Text color", "color", colorsSection);
  const backgroundColor = createColorRow("Background", "background-color", colorsSection);

  const opacity = document.createElement("input");
  opacity.type = "range";
  opacity.min = "0";
  opacity.max = "1";
  opacity.step = "0.05";
  opacity.value = "1";
  opacity.style.accentColor = PRIMARY;
  opacity.addEventListener("input", () => setStyleForSelected("opacity", opacity.value));
  colorsSection.appendChild(createField("Opacity", opacity));

  const radius = createUnitInput("px", "0");
  radius.min = "0";
  radius.max = "300";
  radius.addEventListener("input", () => {
    if (radius.value) setStyleForSelected("border-radius", `${radius.value}px`);
  });
  bordersSection.appendChild(createField("Radius", radius));

  const borderColor = createColorRow("Border color", "border-color", bordersSection);

  const borderWidth = createUnitInput("px", "0");
  borderWidth.min = "0";
  borderWidth.max = "100";
  borderWidth.addEventListener("input", () => {
    if (borderWidth.value) {
      setStyleForSelected("border-style", "solid");
      setStyleForSelected("border-width", `${borderWidth.value}px`);
    }
  });
  bordersSection.appendChild(createField("Border width", borderWidth));

  const dimensions = document.createElement("div");
  dimensions.style.cssText =
    "display:grid;grid-template-columns:82px minmax(0,1fr);gap:8px;align-items:center";
  const dimensionLabel = document.createElement("div");
  dimensionLabel.className = "grid gap-2 font-sans text-xs font-medium text-muted-foreground";
  for (const text of ["Width", "Height"]) {
    const span = document.createElement("span");
    span.textContent = text;
    dimensionLabel.appendChild(span);
  }
  const dimensionControls = document.createElement("div");
  dimensionControls.style.cssText = "position:relative;display:grid;gap:3px;padding-left:22px";
  const widthInput = createUnitInput("px", "auto");
  const heightInput = createUnitInput("px", "auto");
  styleControl(widthInput);
  styleControl(heightInput);
  const aspectLock = createButton("", "Lock aspect ratio");
  aspectLock.setAttribute("aria-pressed", "true");
  aspectLock.style.cssText +=
    ";position:absolute;left:0;top:50%;transform:translateY(-50%);width:18px;height:38px;padding:0";
  aspectLock.className += " bg-primary/10 text-primary";
  dimensionControls.append(
    createUnitControl(widthInput),
    createUnitControl(heightInput),
    aspectLock,
  );
  dimensions.append(dimensionLabel, dimensionControls);
  sizingSection.appendChild(dimensions);

  let aspectLocked = true;
  let aspectRatio = 1;
  const refreshAspectButton = (): void => {
    aspectLock.replaceChildren(
      createSvg(document, [
        "svg",
        { viewBox: "0 0 20 20", width: "14", height: "14", "aria-hidden": "true" },
        [
          [
            "path",
            {
              d: aspectLocked
                ? "M8 6.5 9.5 5A3.5 3.5 0 0 1 14.5 10l-1.5 1.5M12 13.5 10.5 15A3.5 3.5 0 0 1 5.5 10L7 8.5M7.5 12.5l5-5"
                : "m6 6 8 8M8 6.5 9.5 5A3.5 3.5 0 0 1 14 9M12 13.5 10.5 15A3.5 3.5 0 0 1 6 11",
              fill: "none",
              stroke: "currentColor",
              "stroke-width": "1.7",
              "stroke-linecap": "round",
            },
          ],
        ],
      ]),
    );
    aspectLock.setAttribute("aria-pressed", String(aspectLocked));
    aspectLock.classList.toggle("bg-primary/10", aspectLocked);
    aspectLock.classList.toggle("text-primary", aspectLocked);
    aspectLock.classList.toggle("bg-muted", !aspectLocked);
    aspectLock.classList.toggle("text-muted-foreground", !aspectLocked);
  };
  aspectLock.addEventListener("click", () => {
    aspectLocked = !aspectLocked;
    refreshAspectButton();
  });
  widthInput.addEventListener("input", () => {
    const width = Number(widthInput.value);
    if (!Number.isFinite(width) || width <= 0) return;
    setStyleForSelected("width", `${width}px`);
    if (aspectLocked && aspectRatio > 0) {
      const height = Math.max(1, Math.round(width / aspectRatio));
      heightInput.value = String(height);
      setStyleForSelected("height", `${height}px`);
    }
  });
  heightInput.addEventListener("input", () => {
    const height = Number(heightInput.value);
    if (!Number.isFinite(height) || height <= 0) return;
    setStyleForSelected("height", `${height}px`);
    if (aspectLocked && aspectRatio > 0) {
      const width = Math.max(1, Math.round(height * aspectRatio));
      widthInput.value = String(width);
      setStyleForSelected("width", `${width}px`);
    }
  });
  refreshAspectButton();

  const addSpacingField = (
    label: string,
    property: string,
    placeholder: string,
  ): HTMLInputElement => {
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = placeholder;
    input.addEventListener("change", () => {
      if (input.value.trim()) setStyleForSelected(property, input.value.trim());
    });
    sizingSection.appendChild(createField(label, input));
    return input;
  };
  const padding = addSpacingField("Padding", "padding", "0 0 0 0");
  const margin = addSpacingField("Margin", "margin", "0 0 0 0");
  const gap = addSpacingField("Gap", "gap", "0px");

  const syncStyleControls = (): void => {
    const first = selected.values().next().value as SelectedElement | undefined;
    if (!first) return;
    const computed = getComputedStyle(first.element);
    const rect = first.element.getBoundingClientRect();
    aspectRatio = rect.height > 0 ? rect.width / rect.height : 1;
    widthInput.value = String(Math.round(rect.width));
    heightInput.value = String(Math.round(rect.height));
    fontSize.value = String(Math.round(Number.parseFloat(computed.fontSize) || 16));
    fontWeight.value = computed.fontWeight.match(/^[0-9]+$/) ? computed.fontWeight : "400";
    lineHeight.value = computed.lineHeight;
    fontFamily.value = Array.from(fontFamily.options).some(
      (option) => option.value === computed.fontFamily,
    )
      ? computed.fontFamily
      : "inherit";
    textColor.text.value = computed.color;
    backgroundColor.text.value = computed.backgroundColor;
    borderColor.text.value = computed.borderColor;
    opacity.value = computed.opacity;
    radius.value = String(Math.round(Number.parseFloat(computed.borderRadius) || 0));
    borderWidth.value = String(Math.round(Number.parseFloat(computed.borderWidth) || 0));
    padding.value = computed.padding;
    margin.value = computed.margin;
    gap.value = computed.gap === "normal" ? "0px" : computed.gap;
  };

  const tools: ReadonlyArray<[AnnotationTool, string, string]> = [
    ["select", "Select", "Select elements (V)"],
    ["marquee", "Region", "Draw a region or marquee-select elements (R)"],
    ["draw", "Draw", "Draw freehand (D)"],
    ["erase", "Erase", "Remove an annotation target (E)"],
  ];
  for (const [candidate, label, title] of tools) {
    const button = createButton(label, title);
    button.className += " h-8 px-2.5 text-sm";
    button.addEventListener("click", () => {
      tool = candidate;
      refreshToolButtons();
    });
    toolButtons.set(candidate, button);
    toolbar.appendChild(button);
  }

  const clampEditorPosition = (left: number, top: number): { left: number; top: number } => {
    const margin = 8;
    const rect = editor.getBoundingClientRect();
    return {
      left: Math.min(
        Math.max(margin, left),
        Math.max(margin, window.innerWidth - rect.width - margin),
      ),
      top: Math.min(
        Math.max(margin, top),
        Math.max(margin, window.innerHeight - rect.height - margin),
      ),
    };
  };

  const applyEditorPosition = (position: { left: number; top: number }): void => {
    const clamped = clampEditorPosition(position.left, position.top);
    editor.style.left = `${clamped.left}px`;
    editor.style.top = `${clamped.top}px`;
    editor.style.right = "auto";
    editor.style.bottom = "auto";
    if (editorExpanded) editorPosition = clamped;
  };

  const getAnnotationBounds = (): PreviewAnnotationRect | null =>
    unionRects(
      [
        ...Array.from(selected.values(), (target) => visibleElementRect(target.element)).filter(
          (rect) => rect.width > 0 && rect.height > 0,
        ),
        ...regions.map((region) => region.rect),
        ...strokes.map((stroke) => stroke.bounds),
      ],
      0,
    );

  const positionCompactEditor = (): void => {
    const bounds = getAnnotationBounds();
    if (!bounds) return;
    const editorRect = editor.getBoundingClientRect();
    const gap = 8;
    const candidates = [
      { left: bounds.x + bounds.width + gap, top: bounds.y },
      { left: bounds.x - editorRect.width - gap, top: bounds.y },
      {
        left: bounds.x + bounds.width - editorRect.width,
        top: bounds.y + bounds.height + gap,
      },
      {
        left: bounds.x + bounds.width - editorRect.width,
        top: bounds.y - editorRect.height - gap,
      },
    ];
    const overflow = (position: { left: number; top: number }): number =>
      Math.max(0, -position.left) +
      Math.max(0, -position.top) +
      Math.max(0, position.left + editorRect.width - window.innerWidth) +
      Math.max(0, position.top + editorRect.height - window.innerHeight);
    const best = candidates.reduce((current, candidate) =>
      overflow(candidate) < overflow(current) ? candidate : current,
    );
    applyEditorPosition(best);
  };

  function queueEditorLayout(): void {
    if (editorLayoutFrame !== null) window.cancelAnimationFrame(editorLayoutFrame);
    editorLayoutFrame = window.requestAnimationFrame(() => {
      editorLayoutFrame = null;
      if (editor.style.display === "none") return;
      if (editorExpanded && editorPosition) applyEditorPosition(editorPosition);
      else positionCompactEditor();
    });
  }

  adjust.addEventListener("click", () => {
    if (selected.size === 0) return;
    if (!editorExpanded) {
      const rect = editor.getBoundingClientRect();
      editorExpanded = true;
      editorPosition = { left: rect.left, top: rect.top };
      stylePanel.style.display = selected.size > 0 ? "grid" : "none";
      dragHandle.style.display = "block";
      adjust.setAttribute("aria-expanded", "true");
      adjust.title = "Collapse annotation editor";
      adjust.setAttribute("aria-label", "Collapse annotation editor");
      if (selected.size > 0) syncStyleControls();
    } else {
      editorExpanded = false;
      editorPosition = null;
      stylePanel.style.display = "none";
      dragHandle.style.display = "none";
      adjust.setAttribute("aria-expanded", "false");
      adjust.title = "Expand annotation editor";
      adjust.setAttribute("aria-label", "Expand annotation editor");
    }
    queueEditorLayout();
  });

  const onEditorPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || !editorExpanded) return;
    const rect = editor.getBoundingClientRect();
    editorDrag = {
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
    };
    dragHandle.setPointerCapture(event.pointerId);
    dragHandle.style.cursor = "grabbing";
    event.preventDefault();
    event.stopPropagation();
  };

  const onEditorPointerMove = (event: PointerEvent): void => {
    if (!editorDrag || editorDrag.pointerId !== event.pointerId) return;
    applyEditorPosition({
      left: event.clientX - editorDrag.offsetX,
      top: event.clientY - editorDrag.offsetY,
    });
    event.preventDefault();
    event.stopPropagation();
  };

  const onEditorPointerUp = (event: PointerEvent): void => {
    if (!editorDrag || editorDrag.pointerId !== event.pointerId) return;
    editorDrag = null;
    dragHandle.style.cursor = "grab";
    if (dragHandle.hasPointerCapture(event.pointerId))
      dragHandle.releasePointerCapture(event.pointerId);
    event.preventDefault();
    event.stopPropagation();
  };
  dragHandle.addEventListener("pointerdown", onEditorPointerDown);
  dragHandle.addEventListener("pointermove", onEditorPointerMove);
  dragHandle.addEventListener("pointerup", onEditorPointerUp);
  dragHandle.addEventListener("pointercancel", onEditorPointerUp);

  // A scroll moves the page under a still pointer without a pointermove.
  const paintHoverOutline = (): void => {
    if (hoverPoint === null) return;
    const target = pickFromPoint(hoverPoint.x, hoverPoint.y);
    if (target) positionBox(hoverOutline, visibleElementRect(target));
    else hoverOutline.style.display = "none";
  };
  const repaint = (): void => {
    for (const target of selected.values()) updateSelectedVisual(target);
    paintHoverOutline();
    queueEditorLayout();
  };
  const onScroll = (): void => {
    // A detached element's last rect no longer matches what is on screen once the page scrolls.
    for (const target of selected.values()) {
      if (!isOnPage(target.element)) target.rect = { x: 0, y: 0, width: 0, height: 0 };
    }
    repaint();
  };
  // A scrollbar appearing narrows the viewport without a window resize.
  const rootResizeObserver = new ResizeObserver(repaint);

  const removeTargetAtPoint = (x: number, y: number): boolean => {
    for (const target of Array.from(selected.values()).toReversed()) {
      const rect = elementRect(target.element);
      if (x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height) {
        removeSelected(target);
        updateStatus();
        return true;
      }
    }
    const regionIndex = regions.findIndex(
      (region) =>
        x >= region.rect.x &&
        x <= region.rect.x + region.rect.width &&
        y >= region.rect.y &&
        y <= region.rect.y + region.rect.height,
    );
    if (regionIndex >= 0) {
      const [removed] = regions.splice(regionIndex, 1);
      root.querySelector(`[data-region-id="${removed?.id}"]`)?.remove();
      updateStatus();
      return true;
    }
    const strokeIndex = strokes.findIndex(
      (stroke) =>
        x >= stroke.bounds.x &&
        x <= stroke.bounds.x + stroke.bounds.width &&
        y >= stroke.bounds.y &&
        y <= stroke.bounds.y + stroke.bounds.height,
    );
    if (strokeIndex >= 0) {
      const [removed] = strokes.splice(strokeIndex, 1);
      svg.querySelector(`[data-stroke-id="${removed?.id}"]`)?.remove();
      updateStatus();
      return true;
    }
    return false;
  };

  const elementsInRect = (
    page: Document,
    rect: PreviewAnnotationRect,
  ): Array<{ element: Element; rect: PreviewAnnotationRect }> =>
    Array.from(page.querySelectorAll("body *")).flatMap((element) => {
      if (isAnnotationNode(element)) return [];
      if (isSameOriginFrame(element)) {
        // Content scrolled out of the frame must not match a region drawn beside it.
        const visible = intersectRects(rect, visibleElementRect(element));
        if (visible.width > 0 && visible.height > 0) {
          const inner = elementsInRect(element.contentDocument, visible);
          if (inner.length > 0) return inner;
        }
      }
      const { HTMLAnchorElement, HTMLButtonElement } = realmOf(element);
      const selectable =
        element.children.length === 0 ||
        element instanceof HTMLButtonElement ||
        element instanceof HTMLAnchorElement ||
        element.getAttribute("role") === "button";
      if (!selectable) return [];
      const candidate = elementRect(element);
      if (candidate.width < 2 || candidate.height < 2) return [];
      const centerX = candidate.x + candidate.width / 2;
      const centerY = candidate.y + candidate.height / 2;
      return centerX >= rect.x &&
        centerX <= rect.x + rect.width &&
        centerY >= rect.y &&
        centerY <= rect.y + rect.height
        ? [{ element, rect: candidate }]
        : [];
    });

  const selectElementsInRect = (rect: PreviewAnnotationRect): number => {
    const candidates = elementsInRect(document, rect)
      .sort(
        (left, right) => left.rect.width * left.rect.height - right.rect.width * right.rect.height,
      )
      .slice(0, MAX_MARQUEE_ELEMENTS);
    for (const candidate of candidates) addSelected(candidate.element);
    return candidates.length;
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (isAnnotationNode(event.target as Element)) {
      clearHoverOutline();
      return;
    }
    // A page that forwards its frame's moves to the frame element sends the frame's coordinates.
    if (!event.isTrusted && isSameOriginFrame(event.target)) return;
    const point = eventPoint(event);
    if (tool === "select" && dragStart === null) {
      hoverPoint = point;
      paintHoverOutline();
      return;
    }
    clearHoverOutline();
    if (tool === "marquee" && dragStart) {
      positionBox(marqueeBox, normalizeRect(dragStart.x, dragStart.y, point.x, point.y));
      return;
    }
    if (tool === "draw" && activeStroke) {
      const closedPath = addStrokePoint(activeStroke.geometry, point);
      activeStroke.target.bounds = strokeBounds(activeStroke.geometry, activeStroke.target.width);
      if (closedPath !== null) {
        activeStroke.path.setAttribute("d", closedPath);
        activeStroke.path = activeStroke.group.appendChild(
          document.createElementNS("http://www.w3.org/2000/svg", "path"),
        );
      }
      activeStroke.path.setAttribute("d", openStrokePath(activeStroke.geometry));
    }
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || isAnnotationNode(event.target as Element)) return;
    event.preventDefault();
    event.stopPropagation();
    const point = eventPoint(event);
    if (tool === "select") {
      const target = pickFromPoint(point.x, point.y);
      if (target) toggleSelected(target, event.shiftKey);
      return;
    }
    if (tool === "erase") {
      removeTargetAtPoint(point.x, point.y);
      return;
    }
    dragStart = point;
    if (tool === "draw") {
      const geometry = startStroke(dragStart);
      const stroke: PreviewAnnotationStrokeTarget = {
        id: nextId("stroke"),
        color: annotationTheme?.primary ?? "#2563eb",
        width: 4,
        points: geometry.points,
        bounds: { x: dragStart.x, y: dragStart.y, width: 1, height: 1 },
      };
      const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
      group.setAttribute(OVERLAY_ATTRIBUTE, "");
      group.setAttribute("data-stroke-id", stroke.id);
      group.setAttribute("fill", "none");
      group.setAttribute("stroke", stroke.color);
      group.setAttribute("stroke-width", String(stroke.width));
      group.setAttribute("stroke-linecap", "round");
      group.setAttribute("stroke-linejoin", "round");
      const path = group.appendChild(
        document.createElementNS("http://www.w3.org/2000/svg", "path"),
      );
      svg.appendChild(group);
      activeStroke = { target: stroke, geometry, group, path };
    }
  };

  const onPointerUp = (event: PointerEvent): void => {
    if (!dragStart) return;
    event.preventDefault();
    event.stopPropagation();
    if (tool === "marquee") {
      const point = eventPoint(event);
      const rect = normalizeRect(dragStart.x, dragStart.y, point.x, point.y);
      marqueeBox.style.display = "none";
      if (isUsableRect(rect)) {
        const found = selectElementsInRect(rect);
        if (found === 0) {
          const region: PreviewAnnotationRegionTarget = { id: nextId("region"), rect };
          regions.push(region);
          const regionBox = createBox(
            PRIMARY,
            "color-mix(in srgb, var(--t3-primary) 6%, transparent)",
          );
          regionBox.setAttribute("data-region-id", region.id);
          positionBox(regionBox, rect);
          root.appendChild(regionBox);
        }
      }
    } else if (tool === "draw" && activeStroke) {
      if (activeStroke.target.points.length > 1) strokes.push(activeStroke.target);
      else activeStroke.group.remove();
      activeStroke = null;
    }
    dragStart = null;
    updateStatus();
  };

  const onClick = (event: MouseEvent): void => {
    if (isAnnotationNode(event.target as Element)) return;
    event.preventDefault();
    event.stopPropagation();
  };

  const stopAtOverlay = (event: Event): void => event.stopPropagation();
  // Focus moving from the page into the overlay targets the page element, so the host never sees it.
  const onFocusOutToOverlay = (event: FocusEvent): void => {
    if (event.relatedTarget instanceof Element && isAnnotationNode(event.relatedTarget))
      event.stopPropagation();
  };

  // Page popovers and modal dialogs sit in the top layer above any z-index, and a modal makes
  // everything outside it inert, so the overlay is shown last and lives inside the topmost modal.
  // Modals in the order they opened, since DOM order does not say which one blocks the rest.
  const openedModals: Element[] = [];
  const raiseOverlay = (): void => {
    const focused = shadowRoot.activeElement;
    const parent =
      document.activeElement?.closest("dialog:modal") ??
      openedModals.findLast((dialog) => dialog.matches(":modal")) ??
      Array.from(document.querySelectorAll("dialog:modal")).at(-1) ??
      document.documentElement;
    if (host.parentElement !== parent) parent.appendChild(host);
    if (host.matches(":popover-open")) host.hidePopover();
    host.showPopover();
    if (focused instanceof HTMLElement && !focused.matches(":focus"))
      focused.focus({ preventScroll: true });
  };
  const onPageToggle = (event: Event): void => {
    const target = event.target;
    if (target === host) return;
    if (target instanceof HTMLDialogElement) {
      const index = openedModals.indexOf(target);
      if (index !== -1) openedModals.splice(index, 1);
      if (target.matches(":modal")) openedModals.push(target);
    }
    raiseOverlay();
  };
  // Removing an open dialog hides the overlay inside it without a toggle event.
  const detachObserver = new MutationObserver(() => {
    if (!host.isConnected || !host.matches(":popover-open")) raiseOverlay();
  });

  const onPointerOut = (event: PointerEvent): void => {
    if (event.relatedTarget === null) clearHoverOutline();
  };

  const onWindowFocus = (): void => {
    if (editor.style.display !== "none") sendVoice("focus");
  };
  const onWindowBlur = (): void => {
    sendVoice("blur");
    clearHoverOutline();
  };

  const restoreStyles = (): void => {
    for (const target of selected.values()) {
      restoreBaseline(target);
    }
  };

  const teardown = (notifyMain: boolean): void => {
    if (finished) return;
    finished = true;
    rootResizeObserver.disconnect();
    restoreStyles();
    window.removeEventListener("pointermove", onPointerMove, true);
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("pointerup", onPointerUp, true);
    window.removeEventListener("pointerout", onPointerOut, true);
    window.removeEventListener("click", onClick, true);
    window.removeEventListener("blur", onWindowBlur);
    window.removeEventListener("focus", onWindowFocus);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onVoiceKeyUp, true);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", repaint);
    dragHandle.removeEventListener("pointerdown", onEditorPointerDown);
    dragHandle.removeEventListener("pointermove", onEditorPointerMove);
    dragHandle.removeEventListener("pointerup", onEditorPointerUp);
    dragHandle.removeEventListener("pointercancel", onEditorPointerUp);
    for (const type of PAGE_ISOLATED_EVENTS) host.removeEventListener(type, stopAtOverlay);
    window.removeEventListener("toggle", onPageToggle, true);
    detachObserver.disconnect();
    document.documentElement.removeEventListener("focusout", onFocusOutToOverlay);
    if (editorLayoutFrame !== null) window.cancelAnimationFrame(editorLayoutFrame);
    ipcRenderer.off(CANCEL_PICK_CHANNEL, onCancel);
    ipcRenderer.off(ANNOTATION_CAPTURED_CHANNEL, onCaptured);
    ipcRenderer.off(ANNOTATION_VOICE_STATE_CHANNEL, onVoiceState);
    document.documentElement.removeAttribute("data-t3code-annotation-tool");
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
      (sheet) => sheet !== cursorSheet,
    );
    for (const [page, sheet] of frameCursorSheets)
      page.adoptedStyleSheets = page.adoptedStyleSheets.filter((other) => other !== sheet);
    inputLayer?.remove();
    host.remove();
    activeSession = null;
    if (notifyMain) ipcRenderer.send(ELEMENT_PICKED_CHANNEL, null);
  };

  const onCancel = (): void => teardown(false);
  const onCaptured = (): void => teardown(false);
  const onVoiceKeyUp = (event: KeyboardEvent): void => {
    if (!event.isTrusted || (event.code || event.key) !== voiceKeyCode) return;
    voiceKeyCode = null;
    event.preventDefault();
    event.stopImmediatePropagation();
    sendVoice("key", event);
  };
  let composingIn: EventTarget | null = null;
  shadowRoot.addEventListener("compositionstart", (event) => {
    composingIn = event.target;
  });
  shadowRoot.addEventListener("compositionend", () => {
    composingIn = null;
  });
  const onKeyDown = (event: KeyboardEvent): void => {
    // Some browsers drop isComposing on an Escape the input method still owns.
    if (event.key === "Escape" && composingIn && composingIn === shadowRoot.activeElement) return;
    // Only the keyboard drives dictation; a page cannot synthesize the chord or Escape.
    if (voice && event.isTrusted && !event.isComposing && event.keyCode !== 229) {
      if (event.key === "Escape" && voiceBusy) {
        event.preventDefault();
        event.stopImmediatePropagation();
        voiceKeyCode = null;
        pendingVoiceSubmission = null;
        sendVoice("key", event);
        return;
      }
      if (voiceAvailable && editor.style.display !== "none" && isDictationChord(event)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        voiceKeyCode = event.code || event.key;
        sendVoice("key", event);
        return;
      }
    }
    if (event.key === "Escape" && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      teardown(true);
      return;
    }
    if (shadowRoot.activeElement?.matches("input, textarea, select")) return;
    // Only a letter falls back to its physical key; Dvorak's "." on KeyE is not E.
    const keys = /^\p{L}$/u.test(event.key) ? resolveEventKeys(event) : new Set<string>();
    if (keys.has("v")) tool = "select";
    else if (keys.has("r")) tool = "marquee";
    else if (keys.has("d")) tool = "draw";
    else if (keys.has("e")) tool = "erase";
    else return;
    refreshToolButtons();
  };

  const submitAnnotation = (submission: PreviewAnnotationSubmission): void => {
    if (submission === "send" && !sendEnabled) return;
    if (voicePhase === "preparing") return;
    // Submitting while dictating finishes the recording and submits once the text lands.
    if (voiceBusy) {
      if (pendingVoiceSubmission === null) {
        pendingVoiceSubmission = submission;
        voiceSubmissionReady = false;
        if (voicePhase === "recording") sendVoice("stop");
      }
      return;
    }
    if (pendingCapture || (selected.size === 0 && regions.length === 0 && strokes.length === 0))
      return;
    pendingCapture = true;
    submit.disabled = true;
    submit.textContent = "Capturing…";
    // Snapshot the submitted comment before context lookup lets the user edit it.
    const submittedComment = comment.value.trim();
    const submittedRegions = [...regions];
    const submittedStrokes = [...strokes];
    const submittedStyleChanges = Array.from(styleChanges.values(), (change) => ({ ...change }));
    void Promise.all(
      Array.from(selected.values()).map(async (target) => {
        const element = await captureElement(target.element);
        for (const change of submittedStyleChanges) {
          if (change.targetId === target.id && element.selector !== null) {
            change.selector = element.selector;
          }
        }
        return {
          id: target.id,
          element,
          rect: isOnPage(target.element) ? elementRect(target.element) : target.rect,
        };
      }),
    )
      .then((elements) => {
        // A late submit must not reach a replacement pick's listener.
        if (finished) return;
        const annotation: PreviewAnnotationPayload = {
          id: nextId("annotation"),
          pageUrl: withoutPreviewAssetToken(location.href, location.origin),
          pageTitle: document.title?.trim() || null,
          comment: submittedComment,
          elements,
          regions: submittedRegions,
          strokes: submittedStrokes,
          styleChanges: submittedStyleChanges,
          screenshot: null,
          createdAt: new Date().toISOString(),
        };
        editor.style.display = "none";
        toolbar.style.display = "none";
        clearHoverOutline();
        const screenshotRect = unionRects([
          ...elements.map((target) => target.rect),
          ...submittedRegions.map((region) => region.rect),
          ...submittedStrokes.map((stroke) => stroke.bounds),
        ]);
        ipcRenderer.send(
          ELEMENT_PICKED_CHANNEL,
          annotation,
          screenshotRect,
          submission === "send" && !sendEnabled ? "attach" : submission,
          // Main crops a viewport capture, whose pixels are CSS px × this.
          window.devicePixelRatio,
        );
      })
      .catch(() => {
        teardown(true);
      });
  };
  submit.addEventListener("click", (event) => {
    if (event.isTrusted) submitAnnotation("attach");
  });
  const handleOverlayKey = (event: KeyboardEvent): void => {
    if (event.type === "keyup") onVoiceKeyUp(event);
    if (event.type !== "keydown") return;
    onKeyDown(event);
    if (event.cancelBubble) return;
    const submission =
      shadowRoot.activeElement === comment ? resolveAnnotationSubmission(event, sendEnabled) : null;
    if (!submission) return;
    event.preventDefault();
    submitAnnotation(submission);
  };

  window.addEventListener("pointermove", onPointerMove, { capture: true, passive: false });
  window.addEventListener("pointerdown", onPointerDown, { capture: true, passive: false });
  window.addEventListener("pointerup", onPointerUp, { capture: true, passive: false });
  window.addEventListener("pointerout", onPointerOut, { capture: true, passive: true });
  window.addEventListener("click", onClick, { capture: true, passive: false });
  window.addEventListener("blur", onWindowBlur);
  window.addEventListener("focus", onWindowFocus);
  window.addEventListener("keydown", onKeyDown, { capture: true });
  window.addEventListener("keyup", onVoiceKeyUp, { capture: true });
  window.addEventListener("scroll", onScroll, { capture: true, passive: true });
  window.addEventListener("resize", repaint, { passive: true });
  // Bubble phase, so the overlay's own handlers still see these events.
  for (const type of PAGE_ISOLATED_EVENTS)
    host.addEventListener(type, stopAtOverlay, { passive: true });
  document.documentElement.addEventListener("focusout", onFocusOutToOverlay);
  ipcRenderer.on(CANCEL_PICK_CHANNEL, onCancel);
  ipcRenderer.on(ANNOTATION_CAPTURED_CHANNEL, onCaptured);
  if (voice) ipcRenderer.on(ANNOTATION_VOICE_STATE_CHANNEL, onVoiceState);
  if (inputLayer) {
    document.documentElement.appendChild(inputLayer);
    inputLayer.focus({ preventScroll: true });
  }
  raiseOverlay();
  window.addEventListener("toggle", onPageToggle, true);
  detachObserver.observe(document.documentElement, { childList: true, subtree: true });
  rootResizeObserver.observe(document.documentElement);
  refreshToolButtons();
  updateStatus();
  sendVoice(document.hasFocus() ? "focus" : "sync");
  const frameInputHandlers: {
    [Type in (typeof FRAME_INPUT_EVENTS)[number]]: (event: WindowEventMap[Type]) => void;
  } = {
    pointermove: onPointerMove,
    pointerdown: onPointerDown,
    pointerup: onPointerUp,
    pointerout: onPointerOut,
    click: onClick,
    keydown: onKeyDown,
    keyup: onVoiceKeyUp,
    scroll: onScroll,
    resize: repaint,
  };
  activeSession = {
    teardown,
    applyTheme: (theme) => applyAnnotationTheme(host, theme),
    setSendEnabled: (enabled) => {
      sendEnabled = enabled;
      updateSendHint();
    },
    handleOverlayKey,
    handleFrameInput: (event) => {
      const handler = frameInputHandlers[event.type as keyof typeof frameInputHandlers];
      (handler as (event: Event) => void)(event);
    },
    handleFrameLoad: (page) => {
      if (page.defaultView && !frameCursorSheets.has(page)) {
        const sheet = new page.defaultView.CSSStyleSheet();
        sheet.replaceSync("body, body * { cursor: crosshair !important; }");
        frameCursorSheets.set(page, sheet);
        page.adoptedStyleSheets = [...(page.adoptedStyleSheets ?? []), sheet];
      }
      repaint();
    },
  };
  listenInFramesOf(document);
}

ipcRenderer.on(
  START_PICK_CHANNEL,
  (
    _event,
    theme: DesktopPreviewAnnotationTheme | undefined,
    sendEnabled?: boolean,
    voice?: DesktopPreviewAnnotationVoiceConfig,
  ) => {
    if (theme) annotationTheme = theme;
    startAnnotation(sendEnabled === true, voice);
  },
);
ipcRenderer.on(ANNOTATION_SEND_ENABLED_CHANNEL, (_event, enabled: boolean) => {
  activeSession?.setSendEnabled(enabled === true);
});
ipcRenderer.on(ANNOTATION_THEME_CHANNEL, (_event, theme: DesktopPreviewAnnotationTheme) => {
  annotationTheme = theme;
  recordingCursor?.setTheme(theme);
  activeSession?.applyTheme(theme);
});
ipcRenderer.on(CANCEL_PICK_CHANNEL, () => activeSession?.teardown(false));
