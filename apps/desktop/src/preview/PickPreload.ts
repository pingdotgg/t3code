// @effect-diagnostics globalDate:off globalTimers:off - This isolated Electron preload does not run inside an Effect runtime.
import { ipcRenderer } from "electron";
import { matchesKeybindingShortcut } from "@t3tools/shared/keybindingMatching";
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
} from "@t3tools/contracts";

import { createAnnotationIdSource } from "./AnnotationIds.ts";
import {
  FRAME_PICK_COMMAND_CHANNEL,
  FRAME_PICK_ESCAPE_CHANNEL,
  FRAME_PICK_MESSAGE_KEY,
  installFramePickAgent,
  type FramePickCapture,
  type FramePickCommand,
  type FramePickDelivery,
  type FramePickElementBox,
  type FramePickHit,
  type FramePickPointerType,
  type FramePickRect,
  type FramePickRelay,
  type FramePickSize,
  type FramePickUp,
} from "./FramePickAgent.ts";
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
  baselineStyles: Map<string, string>;
  // Last rect measured while connected; a detached node reports 0x0.
  rect: PreviewAnnotationRect;
}

interface AnnotationSession {
  teardown: (notifyMain: boolean) => void;
  applyTheme: (theme: DesktopPreviewAnnotationTheme) => void;
  setSendEnabled: (enabled: boolean) => void;
  handleOverlayKey: (event: KeyboardEvent) => void;
}

interface RemoteTarget {
  readonly label: string;
  readonly styles: CSSStyleDeclaration;
  readonly stylesWhenPicked: CSSStyleDeclaration;
  readonly reloadStyles: () => void;
  readonly unclippedSize: () => FramePickSize;
  readonly capture: () => Promise<PickedElementPayload>;
  readonly setStyle: (property: string, value: string) => void;
  readonly restoreStyles: () => void;
}

const remoteTargets = new WeakMap<Element, RemoteTarget>();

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

const rectFromDomRect = (rect: DOMRect): PreviewAnnotationRect => ({
  x: rect.left,
  y: rect.top,
  width: rect.width,
  height: rect.height,
});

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

function pickFromPoint(clientX: number, clientY: number): Element | null {
  return pickElementAtPoint(
    document,
    clientX,
    clientY,
    (element) =>
      isAnnotationNode(element) ||
      element.hasAttribute(INPUT_LAYER_ATTRIBUTE) ||
      element === document.documentElement ||
      element === document.body,
  );
}

function describeRawElement(element: Element): string {
  const remote = remoteTargets.get(element);
  if (remote) return remote.label;
  const tag = element.tagName.toLowerCase();
  const id = element.id ? `#${element.id}` : "";
  const classes =
    element instanceof HTMLElement && typeof element.className === "string"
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

function visibleElementRect(element: Element): PreviewAnnotationRect {
  const rect = element.getBoundingClientRect();
  let left = Math.max(0, rect.left);
  let top = Math.max(0, rect.top);
  let right = Math.min(document.documentElement.clientWidth, rect.right);
  let bottom = Math.min(document.documentElement.clientHeight, rect.bottom);
  if (getComputedStyle(element).position !== "fixed") {
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (ancestor === document.body || ancestor === document.documentElement) break;
      const style = getComputedStyle(ancestor);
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
  }
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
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
  if (!target.element.isConnected) {
    target.outline.style.display = "none";
    target.label.style.display = "none";
    return;
  }
  target.rect = rectFromDomRect(target.element.getBoundingClientRect());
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
const pageNumber = (source: unknown, key: string): number | null => {
  const value = pageField(source, key);
  return typeof value === "number" && Number.isFinite(value) ? value : null;
};

const pageRect = (source: unknown): FramePickRect | null => {
  const x = pageNumber(source, "x");
  const y = pageNumber(source, "y");
  const width = pageNumber(source, "width");
  const height = pageNumber(source, "height");
  return x === null || y === null || width === null || height === null
    ? null
    : { x, y, width, height };
};

const pageSize = (source: unknown): FramePickSize | null => {
  const width = pageNumber(source, "width");
  const height = pageNumber(source, "height");
  return width === null || height === null ? null : { width, height };
};

const pageHit = (source: unknown): FramePickHit | null => {
  const label = pageString(source, "label");
  const visibleRect = pageRect(pageField(source, "visibleRect"));
  const unclippedSize = pageSize(pageField(source, "unclippedSize"));
  if (label === null || visibleRect === null || unclippedSize === null) return null;
  return { id: pageString(source, "id"), label, visibleRect, unclippedSize };
};

const pageElementBox = (source: unknown): FramePickElementBox | null => {
  const id = pageString(source, "id");
  const visibleRect = pageRect(pageField(source, "visibleRect"));
  const unclippedSize = pageSize(pageField(source, "unclippedSize"));
  return id === null || visibleRect === null || unclippedSize === null
    ? null
    : { id, visibleRect, unclippedSize };
};

const pageCapture = (source: unknown): FramePickCapture | null => {
  const selector = pageString(source, "selector");
  const htmlPreview = pageString(source, "htmlPreview");
  const tagName = pageString(source, "tagName");
  return selector === null || htmlPreview === null || tagName === null
    ? null
    : { selector, htmlPreview: htmlPreview.slice(0, HTML_PREVIEW_MAX_CHARS), tagName };
};

const pageStyles = (source: unknown): Record<string, string> =>
  typeof source === "object" && source !== null
    ? Object.fromEntries(
        Object.entries(source).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      )
    : {};

const FRAME_POINTER_TYPES: ReadonlySet<unknown> = new Set([
  "pointermove",
  "pointerdown",
  "pointerup",
  "pointerout",
]);

/** Subframe agents run in the page's world, so a relayed message is checked field by field. */
function parseFrameDelivery(delivery: FramePickDelivery): FramePickDelivery | null {
  const { up, framePathsOutermostFirst, senderDocumentToken } = delivery as {
    up: unknown;
    framePathsOutermostFirst: unknown;
    senderDocumentToken: unknown;
  };
  if (
    !Array.isArray(framePathsOutermostFirst) ||
    !framePathsOutermostFirst.every((path) => typeof path === "string")
  )
    return null;
  if (typeof senderDocumentToken !== "string") return null;
  const relayed = (parsed: FramePickUp | null): FramePickDelivery | null =>
    parsed && { up: parsed, framePathsOutermostFirst, senderDocumentToken };
  const kind = pageField(up, "kind");
  if (kind === "pointer") {
    const type = pageField(up, "type");
    const x = pageNumber(up, "x");
    const y = pageNumber(up, "y");
    const button = pageNumber(up, "button");
    if (!FRAME_POINTER_TYPES.has(type) || x === null || y === null || button === null) return null;
    return relayed({
      kind,
      type: type as FramePickPointerType,
      x,
      y,
      button,
      shiftKey: pageField(up, "shiftKey") === true,
      hit: pageHit(pageField(up, "hit")),
    });
  }
  if (kind === "key") {
    const key = pageString(up, "key");
    return relayed(key === null ? null : { kind, key });
  }
  if (kind === "rects") {
    const entries = pageField(up, "rects");
    if (!Array.isArray(entries)) return null;
    return relayed({
      kind,
      rects: entries.flatMap((entry) => {
        const box = pageElementBox(entry);
        return box ? [box] : [];
      }),
    });
  }
  return null;
}

const toStackFrame = (frame: unknown): PickedElementStackFrame => ({
  functionName: pageString(frame, "functionName"),
  fileName: pageString(frame, "fileName"),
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
const FRESH_RECT_TIMEOUT_MS = 500;

/** Preserve the tag, HTML, and crop rect when React context lookup fails or stalls. */
async function captureElement(element: Element): Promise<PickedElementPayload> {
  const remote = remoteTargets.get(element);
  if (remote) return remote.capture();
  const base = {
    pageUrl: location.href,
    pageTitle: document.title?.trim() || null,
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
        selector: pageString(context, "selector"),
        htmlPreview: pageString(context, "htmlPreview") ?? "",
        componentName: pageString(context, "componentName"),
        source: stack[0] ?? null,
        stack,
        styles: pageString(context, "styles") ?? "",
      };
    }
  } catch {}
  const html = element.outerHTML;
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
  shadowRoot.appendChild(root);

  const hoverOutline = createBox(PRIMARY, PRIMARY_FILL);
  const marqueeBox = createBox(PRIMARY, PRIMARY_FILL);
  root.append(hoverOutline, marqueeBox);

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute(OVERLAY_ATTRIBUTE, "");
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", "100%");
  svg.setAttribute("viewBox", `0 0 ${window.innerWidth} ${window.innerHeight}`);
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
  composerRow.appendChild(comment);

  // Recording happens in the application renderer, which owns the microphone consent.
  // This guest only draws the controls, forwards trusted gestures, and mirrors state.
  let voicePhase: DesktopPreviewAnnotationVoiceState["phase"] = "idle";
  let voiceSettings = false;
  let voiceBusy = false;
  let voiceAvailable = false;
  let voiceKeyCode: string | null = null;
  let pendingVoiceSubmission: PreviewAnnotationSubmission | null = null;
  let voiceSubmissionReady = false;
  const voiceButton = createButton("", "Start voice input");
  voiceButton.replaceChildren(
    createSvg(document, [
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
    ]),
  );
  voiceButton.className += " h-8 w-8 shrink-0 p-0 text-muted-foreground";
  voiceButton.hidden = true;
  voiceButton.setAttribute("aria-label", "Start voice input");
  composerRow.appendChild(voiceButton);
  const voiceRow = document.createElement("div");
  voiceRow.className = "flex min-w-0 items-center justify-end gap-1 px-2 pb-2";
  voiceRow.hidden = true;
  const voicePill = document.createElement("div");
  const voiceCancel = createButton("", "Cancel voice input");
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
  voiceCancel.className += " h-7 w-7 shrink-0 rounded-full p-0";
  const voiceFinish = createButton("", "Finish voice input");
  voiceFinish.className +=
    " h-7 w-7 shrink-0 rounded-full border-primary bg-primary p-0 text-primary-foreground hover:bg-primary/90";
  const voiceSkip = createButton("Skip", "Skip transcript cleanup");
  voiceSkip.className += " h-7 shrink-0 rounded-full px-2.5";
  // createButton's rounded-md sorts after rounded-full in the generated CSS, so it would win.
  for (const button of [voiceCancel, voiceFinish, voiceSkip]) button.classList.remove("rounded-md");
  const voiceStatus = document.createElement("div");
  voiceStatus.className = "flex h-7 min-w-0 flex-1 items-center gap-2";
  voiceStatus.setAttribute("role", "status");
  const voiceStatusText = document.createElement("span");
  voiceStatusText.className = "min-w-0 flex-1 truncate text-right text-sm text-muted-foreground";
  const waveform = document.createElement("div");
  waveform.className =
    "flex h-5 min-w-0 flex-1 items-center justify-between gap-px overflow-hidden";
  waveform.setAttribute("aria-hidden", "true");
  const waveformLevels = Array<number>(24).fill(0);
  const waveformBars = waveformLevels.map(() => {
    const bar = document.createElement("span");
    bar.className = "h-full w-0.5 shrink-0 origin-center rounded-full bg-primary";
    bar.style.transform = "scaleY(0.08)";
    bar.style.opacity = "0.25";
    waveform.appendChild(bar);
    return bar;
  });
  const voiceElapsed = document.createElement("span");
  voiceElapsed.className = "shrink-0 text-xs tabular-nums text-muted-foreground";
  let recordingStartedAt = 0;
  let elapsedTimer: ReturnType<typeof setInterval> | null = null;
  const updateElapsed = () => {
    const seconds = Math.floor((Date.now() - recordingStartedAt) / 1_000);
    voiceElapsed.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  };
  voiceStatus.append(voiceStatusText, waveform, voiceElapsed);
  voicePill.append(voiceCancel, voiceStatus, voiceSkip, voiceFinish);
  voiceRow.appendChild(voicePill);
  const voicePreview = document.createElement("p");
  voicePreview.className = "px-2 pb-2 text-sm text-muted-foreground";
  voicePreview.setAttribute("role", "status");
  voicePreview.hidden = true;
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
  for (const button of [voiceButton, voiceFinish, voiceCancel, voiceSkip]) {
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
  voiceFinish.addEventListener("click", (event) => {
    if (event.isTrusted) sendVoice("stop");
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
    const previewChanged = voicePreview.textContent !== (state.preview ?? "");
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
    const wasActive = voicePill.parentElement === composerRow;
    voiceButton.hidden = !state.available || active;
    voiceButton.disabled = voiceBusy;
    const label = voiceSettings ? "Open voice settings" : "Start voice input";
    voiceButton.title =
      !voiceSettings && state.shortcutLabel ? `${label} (${state.shortcutLabel})` : label;
    voiceButton.setAttribute("aria-label", label);
    // An active dictation takes the textarea's place; it takes focus once (sr-only) so Enter still attaches.
    voiceRow.hidden = state.phase === "idle" || active;
    comment.classList.toggle("sr-only", active);
    if (active && !wasActive) comment.focus({ preventScroll: true });
    submit.hidden = active;
    // Re-inserting on every level update would blur a focused Finish or Cancel.
    if (active && voicePill.parentElement !== composerRow) comment.after(voicePill);
    else if (!active && voicePill.parentElement !== voiceRow) voiceRow.appendChild(voicePill);
    voicePill.className = active
      ? "flex h-8 min-w-0 flex-1 items-center gap-2"
      : "flex min-w-0 items-center gap-1";
    // A draft that arrived while the textarea was sr-only was measured at 1px wide.
    if (wasActive && !active) resizeComment();
    else if (phaseChanged) queueEditorLayout();
    voiceCancel.title =
      state.phase === "error" ? "Dismiss voice input error" : "Cancel voice input";
    voiceCancel.setAttribute("aria-label", voiceCancel.title);
    voiceStatus.setAttribute("aria-label", state.status ?? "Voice input");
    voiceStatus.setAttribute("aria-live", recording ? "off" : "polite");
    voiceStatusText.textContent = state.status;
    voiceStatusText.style.color = state.phase === "error" ? "var(--t3-destructive)" : "";
    voiceStatusText.hidden = recording;
    waveform.hidden = !recording;
    voiceElapsed.hidden = !recording;
    if (recording && elapsedTimer === null) {
      recordingStartedAt = Date.now();
      waveformLevels.fill(0);
      updateElapsed();
      elapsedTimer = setInterval(updateElapsed, 250);
    } else if (!recording && elapsedTimer !== null) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
    if (recording) {
      waveformLevels.copyWithin(0, 1);
      waveformLevels[waveformLevels.length - 1] = state.level;
      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      waveformBars.forEach((bar, index) => {
        const level = waveformLevels[index] ?? 0;
        bar.style.opacity = String(0.25 + level * 0.75);
        bar.style.transform = `scaleY(${reducedMotion ? 0.35 : Math.max(0.08, level)})`;
      });
    }
    voiceSkip.hidden = state.phase !== "post-processing";
    voiceFinish.hidden = !active || state.phase === "post-processing";
    voiceFinish.disabled = !recording;
    voiceFinish.title = recording ? "Finish voice input" : (state.status ?? "Voice input is busy");
    if (recording && state.shortcutLabel) voiceFinish.title += ` (${state.shortcutLabel})`;
    voiceFinish.setAttribute("aria-label", voiceFinish.title);
    if (phaseChanged)
      voiceFinish.replaceChildren(
        createSvg(document, [
          "svg",
          { viewBox: "0 0 24 24", width: "16", height: "16", "aria-hidden": "true" },
          [
            [
              "path",
              recording
                ? {
                    d: "m5 12 4 4L19 6",
                    fill: "none",
                    stroke: "currentColor",
                    "stroke-width": "2",
                    "stroke-linecap": "round",
                    "stroke-linejoin": "round",
                  }
                : {
                    d: "M12 2a10 10 0 1 0 10 10",
                    fill: "none",
                    stroke: "currentColor",
                    "stroke-width": "2",
                    "stroke-linecap": "round",
                  },
            ],
          ],
        ]),
      );
    if (!active) voicePill.append(voiceStatus, voiceCancel);
    else if (phaseChanged) voicePill.append(voiceCancel, voiceStatus, voiceSkip, voiceFinish);
    voicePreview.textContent = state.preview;
    voicePreview.hidden = !state.preview;
    if (phaseChanged || submissionChanged || previewChanged || state.draft) updateStatus();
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
  editor.append(composerRow, voicePreview, voiceRow);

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
    if (tool !== "select") hoverOutline.style.display = "none";
    if (tool !== "marquee") marqueeBox.style.display = "none";
    document.documentElement.setAttribute("data-t3code-annotation-tool", tool);
  };

  const removeSelected = (target: SelectedElement): void => {
    remoteTargets.get(target.element)?.restoreStyles();
    if (target.element instanceof HTMLElement || target.element instanceof SVGElement) {
      for (const [property, baseline] of target.baselineStyles) {
        if (baseline) target.element.style.setProperty(property, baseline);
        else target.element.style.removeProperty(property);
      }
    }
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
      baselineStyles: new Map(),
      rect: rectFromDomRect(element.getBoundingClientRect()),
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
      const remote = remoteTargets.get(target.element);
      if (remote) {
        const key = `${target.id}:${property}`;
        styleChanges.set(key, {
          targetId: target.id,
          selector: null,
          property,
          previousValue:
            styleChanges.get(key)?.previousValue ??
            remote.stylesWhenPicked.getPropertyValue(property).trim(),
          value,
        });
        remote.setStyle(property, value);
        continue;
      }
      if (!(target.element instanceof HTMLElement || target.element instanceof SVGElement))
        continue;
      if (!target.baselineStyles.has(property)) {
        target.baselineStyles.set(property, target.element.style.getPropertyValue(property));
      }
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
    const remote = remoteTargets.get(first.element);
    const computed = remote?.styles ?? getComputedStyle(first.element);
    const rect = remote?.unclippedSize() ?? first.element.getBoundingClientRect();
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
      if (selected.size > 0) {
        syncStyleControls();
        for (const target of selected.values()) remoteTargets.get(target.element)?.reloadStyles();
      }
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

  const repaintSelection = (): void => {
    for (const target of selected.values()) updateSelectedVisual(target);
    queueEditorLayout();
  };
  const onScroll = (): void => {
    // A detached element's last rect no longer matches what is on screen once the page scrolls.
    for (const target of selected.values()) {
      if (!target.element.isConnected) target.rect = { x: 0, y: 0, width: 0, height: 0 };
    }
    repaint();
  };
  let frameRelay: FramePickRelay | null = null;
  const repaint = (): void => {
    repaintSelection();
    frameRelay?.send({ kind: "refresh" });
  };
  // A scrollbar appearing narrows the viewport without a window resize.
  const rootResizeObserver = new ResizeObserver(repaint);

  const removeTargetAtPoint = (x: number, y: number): boolean => {
    for (const target of Array.from(selected.values()).toReversed()) {
      const rect = target.element.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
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

  const selectElementsInRect = (rect: PreviewAnnotationRect): number => {
    const candidates = Array.from(document.querySelectorAll("body *"))
      .filter((element) => !isAnnotationNode(element))
      .map((element) => ({ element, rect: element.getBoundingClientRect() }))
      .filter(({ rect: candidate }) => {
        if (candidate.width < 2 || candidate.height < 2) return false;
        return !(
          candidate.right < rect.x ||
          candidate.left > rect.x + rect.width ||
          candidate.bottom < rect.y ||
          candidate.top > rect.y + rect.height
        );
      })
      .filter(({ element, rect: candidate }) => {
        const centerX = candidate.left + candidate.width / 2;
        const centerY = candidate.top + candidate.height / 2;
        return (
          centerX >= rect.x &&
          centerX <= rect.x + rect.width &&
          centerY >= rect.y &&
          centerY <= rect.y + rect.height &&
          (element.children.length === 0 ||
            element instanceof HTMLButtonElement ||
            element instanceof HTMLAnchorElement ||
            element.getAttribute("role") === "button")
        );
      })
      .sort(
        (left, right) => left.rect.width * left.rect.height - right.rect.width * right.rect.height,
      )
      .slice(0, MAX_MARQUEE_ELEMENTS);
    for (const candidate of candidates) addSelected(candidate.element);
    return candidates.length;
  };

  let forwardedHit: Element | null | undefined;
  let dragStartedInFrame = false;
  const pickAt = (clientX: number, clientY: number): Element | null =>
    forwardedHit === undefined ? pickFromPoint(clientX, clientY) : forwardedHit;

  const clearHoverOutline = (): void => {
    hoverOutline.style.display = "none";
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (isAnnotationNode(event.target as Element)) {
      clearHoverOutline();
      return;
    }
    if (tool === "select" && dragStart === null) {
      const target = pickAt(event.clientX, event.clientY);
      if (target) positionBox(hoverOutline, visibleElementRect(target));
      else clearHoverOutline();
      return;
    }
    clearHoverOutline();
    if (tool === "marquee" && dragStart) {
      positionBox(
        marqueeBox,
        normalizeRect(dragStart.x, dragStart.y, event.clientX, event.clientY),
      );
      return;
    }
    if (tool === "draw" && activeStroke) {
      const closedPath = addStrokePoint(activeStroke.geometry, {
        x: event.clientX,
        y: event.clientY,
      });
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
    if (tool === "select") {
      const target = pickAt(event.clientX, event.clientY);
      if (target) toggleSelected(target, event.shiftKey);
      return;
    }
    if (tool === "erase") {
      removeTargetAtPoint(event.clientX, event.clientY);
      return;
    }
    dragStart = { x: event.clientX, y: event.clientY };
    dragStartedInFrame = forwardedHit !== undefined;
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
      const rect = normalizeRect(dragStart.x, dragStart.y, event.clientX, event.clientY);
      marqueeBox.style.display = "none";
      if (isUsableRect(rect)) {
        const found = dragStartedInFrame ? 0 : selectElementsInRect(rect);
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
      if (!(target.element instanceof HTMLElement || target.element instanceof SVGElement))
        continue;
      for (const [property, baseline] of target.baselineStyles) {
        if (baseline) target.element.style.setProperty(property, baseline);
        else target.element.style.removeProperty(property);
      }
    }
  };

  const teardown = (notifyMain: boolean): void => {
    if (finished) return;
    finished = true;
    rootResizeObserver.disconnect();
    restoreStyles();
    frameRelay?.send({ kind: "stop" });
    frameRelay?.dispose();
    frameRelay = null;
    for (const settle of rectWaiters.values()) settle();
    rectWaiters.clear();
    ipcRenderer.off(FRAME_PICK_ESCAPE_CHANNEL, onFrameEscape);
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
    if (elapsedTimer !== null) clearInterval(elapsedTimer);
    document.documentElement.removeAttribute("data-t3code-annotation-tool");
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
      (sheet) => sheet !== cursorSheet,
    );
    inputLayer?.remove();
    host.remove();
    activeSession = null;
    if (notifyMain) ipcRenderer.send(ELEMENT_PICKED_CHANNEL, null);
  };

  const onCancel = (): void => teardown(false);
  const focusIsInsideAFrame = (): boolean => {
    let focused = document.activeElement;
    while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
    return focused instanceof HTMLIFrameElement || focused?.tagName === "FRAME";
  };
  const onFrameEscape = (): void => {
    if (focusIsInsideAFrame()) teardown(true);
  };
  const onCaptured = (): void => teardown(false);
  const onVoiceKeyUp = (event: KeyboardEvent): void => {
    if (!event.isTrusted || (event.code || event.key) !== voiceKeyCode) return;
    voiceKeyCode = null;
    event.preventDefault();
    event.stopImmediatePropagation();
    sendVoice("key", event);
  };
  const onKeyDown = (event: KeyboardEvent): void => {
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
    if (event.key === "Escape" && event.isTrusted && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      teardown(true);
      return;
    }
    if (shadowRoot.activeElement?.matches("input, textarea, select")) return;
    if (event.key === "v") tool = "select";
    else if (event.key === "r") tool = "marquee";
    else if (event.key === "d") tool = "draw";
    else if (event.key === "e") tool = "erase";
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
          rect: target.element.isConnected
            ? rectFromDomRect(target.element.getBoundingClientRect())
            : target.rect,
        };
      }),
    )
      .then((elements) => {
        // A late submit must not reach a replacement pick's listener.
        if (finished) return;
        const annotation: PreviewAnnotationPayload = {
          id: nextId("annotation"),
          pageUrl: location.href,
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
        hoverOutline.style.display = "none";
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

  const mirrors = new Map<string, HTMLDivElement>();
  const mirrorSizes = new WeakMap<HTMLDivElement, FramePickSize>();
  const rectWaiters = new Map<string, () => void>();
  const mirrorKey = (documentToken: string, id: string | null): string =>
    `${documentToken}#${id ?? "hover"}`;

  const commandFrame = (documentToken: string, command: FramePickCommand): Promise<unknown> =>
    ipcRenderer.invoke(FRAME_PICK_COMMAND_CHANNEL, documentToken, command).catch(() => null);

  const nextRectsFrom = (documentToken: string): Promise<void> =>
    withCaptureTimeout(
      new Promise<void>((resolve) => {
        rectWaiters.get(documentToken)?.();
        const settle = (): void => {
          if (rectWaiters.get(documentToken) === settle) rectWaiters.delete(documentToken);
          resolve();
        };
        rectWaiters.set(documentToken, settle);
      }),
      FRESH_RECT_TIMEOUT_MS,
    ).then(() => undefined);

  const captureRemote = async (
    documentToken: string,
    framePaths: ReadonlyArray<string>,
    id: string,
    label: string,
  ): Promise<PickedElementPayload> => {
    const freshRect = nextRectsFrom(documentToken);
    const capture = pageCapture(
      await withCaptureTimeout(
        commandFrame(documentToken, { kind: "capture", id }),
        ELEMENT_CONTEXT_TIMEOUT_MS,
      ),
    );
    if (capture) await freshRect;
    return {
      pageUrl: location.href,
      pageTitle: document.title?.trim() || null,
      tagName: capture?.tagName ?? label.split(/[#.]/)[0] ?? "",
      pickedAt: new Date().toISOString(),
      selector: capture ? [...framePaths, capture.selector].join(" >>> ") : null,
      htmlPreview: capture?.htmlPreview ?? "",
      componentName: null,
      source: null,
      stack: [],
      styles: "",
    };
  };

  const placeMirror = (mirror: HTMLDivElement, box: Omit<FramePickElementBox, "id">): void => {
    positionBox(mirror, box.visibleRect);
    mirrorSizes.set(mirror, box.unclippedSize);
  };

  const loadRemoteStyles = (
    mirror: HTMLDivElement,
    targets: ReadonlyArray<CSSStyleDeclaration>,
    documentToken: string,
    id: string,
  ): void => {
    void commandFrame(documentToken, { kind: "describe", id }).then((described) => {
      for (const [property, value] of Object.entries(pageStyles(described)))
        for (const styles of targets) styles.setProperty(property, value);
      if (selected.values().next().value?.element === mirror && editorExpanded) syncStyleControls();
    });
  };

  const hoverTarget = (label: string): RemoteTarget => ({
    label,
    styles: document.createElement("div").style,
    stylesWhenPicked: document.createElement("div").style,
    reloadStyles: () => undefined,
    unclippedSize: () => ({ width: 0, height: 0 }),
    capture: () => Promise.reject(new Error("hover outline only")),
    setStyle: () => undefined,
    restoreStyles: () => undefined,
  });

  const mirrorFor = (
    documentToken: string,
    framePaths: ReadonlyArray<string>,
    hit: FramePickHit,
  ): Element => {
    const key = mirrorKey(documentToken, hit.id);
    let mirror = mirrors.get(key);
    if (!mirror) {
      mirror = document.createElement("div");
      mirror.setAttribute(OVERLAY_ATTRIBUTE, "");
      mirror.style.cssText = "position:fixed;left:0;top:0;visibility:hidden;pointer-events:none";
      root.appendChild(mirror);
      mirrors.set(key, mirror);
    }
    placeMirror(mirror, hit);
    const id = hit.id;
    if (id === null) {
      remoteTargets.set(mirror, hoverTarget(hit.label));
      return mirror;
    }
    if (remoteTargets.has(mirror)) return mirror;
    const styles = document.createElement("div").style;
    const stylesWhenPicked = document.createElement("div").style;
    const sizedMirror = mirror;
    remoteTargets.set(mirror, {
      label: hit.label,
      styles,
      stylesWhenPicked,
      reloadStyles: () => loadRemoteStyles(sizedMirror, [styles], documentToken, id),
      unclippedSize: () => mirrorSizes.get(sizedMirror) ?? hit.unclippedSize,
      capture: () => captureRemote(documentToken, framePaths, id, hit.label),
      setStyle: (property, value) => {
        void commandFrame(documentToken, { kind: "style", id, property, value });
      },
      restoreStyles: () => {
        void commandFrame(documentToken, { kind: "restore", id });
      },
    });
    loadRemoteStyles(mirror, [styles, stylesWhenPicked], documentToken, id);
    return mirror;
  };

  const forwardedPointerHandlers = {
    pointermove: onPointerMove,
    pointerdown: onPointerDown,
    pointerup: onPointerUp,
    pointerout: onPointerOut,
  };

  const forwardPointer = (
    up: Extract<FramePickUp, { kind: "pointer" }>,
    documentToken: string,
    framePaths: ReadonlyArray<string>,
  ): void => {
    const handler = forwardedPointerHandlers[up.type];
    const forwarded = {
      type: up.type,
      clientX: up.x,
      clientY: up.y,
      button: up.button,
      shiftKey: up.shiftKey,
      target: document.documentElement,
      relatedTarget: null,
      preventDefault: () => undefined,
      stopPropagation: () => undefined,
    } as unknown as PointerEvent;
    forwardedHit = up.hit ? mirrorFor(documentToken, framePaths, up.hit) : null;
    try {
      handler(forwarded);
    } finally {
      forwardedHit = undefined;
    }
  };

  const forwardKey = (key: string): void => {
    onKeyDown({
      key,
      code: key,
      isTrusted: false,
      isComposing: false,
      keyCode: 0,
      preventDefault: () => undefined,
      stopPropagation: () => undefined,
      stopImmediatePropagation: () => undefined,
    } as unknown as KeyboardEvent);
  };

  const onFrameDelivery = (delivery: FramePickDelivery): void => {
    const parsed = parseFrameDelivery(delivery);
    if (finished || !parsed || parsed.senderDocumentToken === null) return;
    const { up, framePathsOutermostFirst, senderDocumentToken } = parsed;
    if (up.kind === "pointer") forwardPointer(up, senderDocumentToken, framePathsOutermostFirst);
    else if (up.kind === "key") forwardKey(up.key);
    else if (up.kind === "rects") {
      for (const entry of up.rects) {
        const mirror = mirrors.get(mirrorKey(senderDocumentToken, entry.id));
        if (mirror) placeMirror(mirror, entry);
      }
      repaintSelection();
      rectWaiters.get(senderDocumentToken)?.();
    }
  };

  frameRelay = installFramePickAgent(FRAME_PICK_MESSAGE_KEY, onFrameDelivery);
  frameRelay.send({ kind: "start" });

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
  ipcRenderer.on(FRAME_PICK_ESCAPE_CHANNEL, onFrameEscape);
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
  activeSession = {
    teardown,
    applyTheme: (theme) => applyAnnotationTheme(host, theme),
    setSendEnabled: (enabled) => {
      sendEnabled = enabled;
      updateSendHint();
    },
    handleOverlayKey,
  };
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
