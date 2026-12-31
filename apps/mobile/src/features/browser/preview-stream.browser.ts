import {
  createPreviewFramePainter,
  createPreviewStreamClient,
  previewStreamModifiers,
  previewStreamShortcutEditsInput,
  type PreviewStreamClient,
  type PreviewStreamControl,
  type PreviewStreamInput,
  type PreviewStreamPointer,
  type PreviewStreamViewport,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import { isMacPlatform } from "@t3tools/shared/keybindingMatching";

import type { PreviewStreamConfiguration, PreviewStreamMessage } from "./preview-stream-document";

declare global {
  interface Window {
    ReactNativeWebView: { postMessage: (message: string) => void };
  }
}

interface PresentationVideo extends HTMLVideoElement {
  webkitSetPresentationMode?: (mode: "inline" | "picture-in-picture") => void;
  webkitPresentationMode?: string;
}

type WheelInput = Extract<PreviewStreamInput, { type: "wheel" }>;
type MouseInput = Extract<PreviewStreamInput, { type: "mouse" }>;
const mouseButton = (button: number): MouseInput["button"] =>
  button === 0 ? "left" : button === 1 ? "middle" : button === 2 ? "right" : "none";

const RESIZE_DEBOUNCE_MS = 150;
const TAP_SLOP_PX = 8;
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_SLOP_PX = 4;
const WHEEL_LINE_PX = 16;
const SCROLL_REPORT_PX = 24;
const MAX_PIXEL_RATIO = 2;
// Reuse nearby probe answers so a repeat tap opens the keyboard without waiting on the server.
const PROBE_REUSE_PX = 24;
const PROBE_REUSE_MS = 10_000;
// A sentinel makes backspace fire input; Gboard keydown supplies only keyCode 229.
const SENTINEL = "\u200b";
const AGENT_CURSOR_ACTIVE_MS = 700;
const HOLD_MS = 500;
const MAX_ZOOM = 4;
const KEYBOARD_SVG =
  '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/></svg>';
const AGENT_CURSOR_SVG =
  '<svg width="20" height="20" viewBox="0 0 24 24" fill="#fff" stroke="#3b82f6" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z"/></svg>';

interface Viewer {
  readonly stop: () => void;
  readonly command: (input: PreviewStreamInput) => void;
  readonly togglePictureInPicture: () => void;
}

let activeViewer: Viewer | null = null;

export function stop() {
  activeViewer?.stop();
  activeViewer = null;
}

export function command(input: PreviewStreamInput) {
  activeViewer?.command(input);
}

export function pictureInPicture() {
  activeViewer?.togglePictureInPicture();
}

export function start(configuration: PreviewStreamConfiguration) {
  stop();
  const post = (message: PreviewStreamMessage) => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- The native WebView bridge takes one string.
    window.ReactNativeWebView.postMessage(JSON.stringify(message));
  };
  const { interactive } = configuration;
  const desktop = configuration.desktop === true;
  document.body.style.background = configuration.background;
  const container = document.createElement("div");
  const canvas = document.createElement("canvas");
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", configuration.labels.page);
  const agentCursor = document.createElement("div");
  agentCursor.className = "agent-cursor";
  agentCursor.setAttribute("aria-hidden", "true");
  agentCursor.innerHTML = AGENT_CURSOR_SVG;
  container.append(canvas, agentCursor);
  const input = document.createElement("textarea");
  input.setAttribute("aria-label", configuration.labels.pageInput);
  input.autocapitalize = "off";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("autocorrect", "off");
  input.disabled = true;
  // The host's desktop has no page to say where text goes, so a button opens the keyboard. It is
  // in the page because only a press here may open it on every platform.
  const keyboardButton = document.createElement("button");
  keyboardButton.type = "button";
  keyboardButton.className = "keyboard";
  keyboardButton.setAttribute("aria-label", configuration.labels.keyboard ?? "");
  keyboardButton.innerHTML = KEYBOARD_SVG;
  keyboardButton.hidden = true;
  if (desktop) container.append(keyboardButton);
  document.body.replaceChildren(container, ...(interactive ? [input] : []));

  let stopped = false;
  let streaming = false;
  let viewport: PreviewStreamViewport | null = null;
  let size: { width: number; height: number } | null = null;
  let cap: { width: number; height: number } | null = null;
  let client: PreviewStreamClient | null = null;
  let control: PreviewStreamControl | null = null;
  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  let wheelFrame: number | null = null;
  let pendingWheel: WheelInput | null = null;
  let mouseFrame: number | null = null;
  let pendingMouse: MouseInput | null = null;
  let mouseButtons = 0;
  const mouseClicks = { left: 1, middle: 1, right: 1, none: 1 };
  let probe: {
    readonly x: number;
    readonly y: number;
    readonly clientX: number;
    readonly clientY: number;
    editable: boolean | null;
    end: "touching" | "acted" | "late" | "panned";
  } | null = null;
  let probeCache: {
    readonly clientX: number;
    readonly clientY: number;
    readonly editable: boolean;
    readonly time: number;
  } | null = null;
  let keySent = false;
  let touch: {
    start: PointerEvent;
    last: PointerEvent;
    readonly startedInPage: boolean;
    /** Desktop only: a long press becomes a `hold`, a right click that moving turns into a `drag`. */
    gesture: "tap" | "pan" | "hold" | "drag";
  } | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  // Desktop only: two fingers zoom and move this viewer's picture, never the host's screen.
  let zoom = { scale: 1, x: 0, y: 0 };
  const fingers = new Map<number, PointerEvent>();
  let pinch: { distance: number; x: number; y: number } | null = null;
  let lastTap: {
    time: number;
    x: number;
    y: number;
    count: number;
    button: MouseInput["button"];
  } | null = null;

  const reportStatus = (status: "connecting" | "streaming") => {
    streaming = status === "streaming";
    post({ type: "status", status });
  };
  // Desktop only: the host grants control before it has a picture, and nothing may act on a
  // screen not yet seen. This applies that control once the first frame is painted.
  let afterFirstFrame: (() => void) | null = null;
  const painter = createPreviewFramePainter(canvas, () => {
    if (!streaming && !stopped) reportStatus("streaming");
    const held = afterFirstFrame;
    afterFirstFrame = null;
    if (!stopped) held?.();
    sendPictureInPictureFrame();
  });
  const send = (message: PreviewStreamInput) => client?.send(message) ?? false;
  const clearHold = () => {
    if (holdTimer !== null) clearTimeout(holdTimer);
    holdTimer = null;
  };
  const clearInput = () => {
    if (wheelFrame !== null) cancelAnimationFrame(wheelFrame);
    if (mouseFrame !== null) cancelAnimationFrame(mouseFrame);
    wheelFrame = mouseFrame = null;
    pendingWheel = pendingMouse = null;
    mouseButtons = 0;
    Object.assign(mouseClicks, { left: 1, middle: 1, right: 1, none: 1 });
    probe = probeCache = touch = lastTap = pinch = null;
    clearHold();
    fingers.clear();
    keySent = false;
    input.value = SENTINEL;
    input.disabled = keyboardButton.hidden = true;
    input.blur();
  };

  const connect = () => {
    if (client) reportStatus("connecting");
    client?.stop();
    control = afterFirstFrame = null;
    clearInput();
    if (!cap || stopped) return;
    const next = createPreviewStreamClient(
      {
        ...(configuration.desktop
          ? { desktop: true, optionKey: isMacPlatform(navigator.platform) }
          : { threadId: configuration.threadId, tabId: configuration.tabId, interactive }),
        access: configuration.access,
        maxWidth: cap.width,
        maxHeight: cap.height,
      },
      {
        onFrame: (jpeg) => painter.paint(jpeg),
        onPointer: showAgentCursor,
        onClipboard: (text) => post({ type: "clipboard", text }),
        onDownload: (download) => post({ type: "download", ...download }),
        onFileChooser: (chooser) => post({ type: "fileChooser", chooser }),
        onSelectMenu: (menu) => post({ type: "selectMenu", menu }),
        onViewport: (page) => {
          if (viewport?.width === page.width && viewport.height === page.height) return;
          viewport = page;
          post({ type: "viewport", width: page.width, height: page.height });
        },
        onProbe: (result) => {
          if (control?.controller !== "you") return;
          const current = probe;
          if (!current || current.x !== result.x || current.y !== result.y) return;
          probeCache = {
            clientX: current.clientX,
            clientY: current.clientY,
            editable: result.editable,
            time: performance.now(),
          };
          if (current.end === "touching") {
            current.editable = result.editable;
            return;
          }
          probe = null;
          if (current.end === "panned") return;
          if (current.end === "acted" && current.editable === result.editable) return;
          if (result.editable) input.focus({ preventScroll: true });
          else input.blur();
        },
        onControl: (nextControl) => {
          const apply = () => {
            const previous = control;
            control = nextControl;
            // An HTTP challenge can pause the page before it draws the first frame.
            if (nextControl.dialog?.type === "auth" && !streaming && !stopped)
              reportStatus("streaming");
            post({ type: "control", ...nextControl });
            if (nextControl.controller === "you") agentCursor.style.opacity = "0";
            if (nextControl.controller !== "you") clearInput();
            else {
              input.disabled = keyboardButton.hidden = !interactive;
              // The host's screen keeps its own size.
              if (interactive && !desktop && size && previous?.controller !== "you")
                next.send({ type: "resize", ...size });
            }
          };
          if (desktop && !streaming) afterFirstFrame = apply;
          else apply();
        },
        onConnectedChange: (connected) => {
          if (!connected) {
            control = afterFirstFrame = null;
            clearInput();
            if (streaming) reportStatus("connecting");
            return;
          }
        },
        onUnauthorized: () => post({ type: "unauthorized" }),
        onGone: () => post({ type: "gone" }),
        onHostSetup: (setup) => post({ type: "hostSetup", ...setup }),
        onUnavailable: (reason) => post({ type: "status", status: "error", detail: reason }),
        onEnded: (reason) => post({ type: "ended", reason }),
      },
    );
    client = next;
  };

  const measure = () => {
    resizeTimer = null;
    const rect = container.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;
    const next = { width: Math.round(rect.width), height: Math.round(rect.height) };
    if (size?.width === next.width && size.height === next.height) return;
    size = next;
    if (interactive && !desktop) send({ type: "resize", ...next });
    if (zoom.scale !== 1) setZoom(zoom.scale, zoom.x, zoom.y);
    fitCap();
  };
  const fitCap = () => {
    if (!size) return;
    const ratio = Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO) * zoom.scale;
    const side = Math.max(size.width, size.height);
    const width = Math.round((interactive ? size.width : side) * ratio);
    const height = Math.round((interactive ? size.height : side) * ratio);
    if (desktop) {
      // Zooming in asks for sharper frames, and zooming back out gives the bandwidth back.
      if (cap?.width === width && cap.height === height) return;
      cap = { width, height };
      // Only the first connection is this viewer's to make: a later one could take the desktop back.
      if (client) client.setFrameCap(width, height);
      else connect();
      return;
    }
    if (cap && cap.width >= width && cap.height >= height) return;
    cap = { width: Math.max(width, cap?.width ?? 0), height: Math.max(height, cap?.height ?? 0) };
    // Reconnecting makes this a new viewer and drops the control it holds; older servers need it.
    if (!client?.setFrameCap(cap.width, cap.height)) connect();
  };
  const setZoom = (scale: number, x: number, y: number) => {
    if (canvas.width === 0 || canvas.height === 0) return;
    const box = container.getBoundingClientRect();
    const fit = Math.min(box.width / canvas.width, box.height / canvas.height);
    // Along each axis the picture is centered while it fits, and otherwise covers the viewer. The
    // canvas also holds the bands beside the picture, which zoom with it.
    const place = (offset: number, view: number, picture: number) => {
      const shown = picture * fit * scale;
      const band = ((view - picture * fit) / 2) * scale;
      return shown <= view
        ? (view - shown) / 2 - band
        : Math.min(Math.max(offset, view - shown - band), -band);
    };
    zoom = {
      scale,
      x: place(x, box.width, canvas.width),
      y: place(y, box.height, canvas.height),
    };
    canvas.style.transform =
      scale === 1 ? "" : `translate(${zoom.x}px, ${zoom.y}px) scale(${scale})`;
  };
  const pinchSpan = () => {
    const [first, second] = [...fingers.values()];
    if (!first || !second) return null;
    const box = container.getBoundingClientRect();
    return {
      distance: Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY),
      x: (first.clientX + second.clientX) / 2 - box.left,
      y: (first.clientY + second.clientY) / 2 - box.top,
    };
  };
  const movePinch = () => {
    const next = pinchSpan();
    if (!pinch || !next || pinch.distance === 0) return;
    const scale = Math.min(Math.max((zoom.scale * next.distance) / pinch.distance, 1), MAX_ZOOM);
    const factor = scale / zoom.scale;
    // The point between the fingers stays under them.
    setZoom(scale, next.x - (pinch.x - zoom.x) * factor, next.y - (pinch.y - zoom.y) * factor);
    pinch = next;
  };
  const observer = new ResizeObserver(() => {
    if (resizeTimer !== null) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(measure, size === null ? 0 : RESIZE_DEBOUNCE_MS);
  });
  observer.observe(container);

  // iOS keeps its layout viewport under the keyboard; resize to the visual viewport.
  const visualViewport = window.visualViewport;
  const followVisualViewport = () => {
    if (!visualViewport) return;
    container.style.top = `${visualViewport.offsetTop}px`;
    container.style.height = `${visualViewport.height}px`;
  };
  if (interactive) {
    visualViewport?.addEventListener("resize", followVisualViewport);
    visualViewport?.addEventListener("scroll", followVisualViewport);
  }

  let agentCursorTimer: ReturnType<typeof setTimeout> | null = null;
  const showAgentCursor = (pointer: PreviewStreamPointer) => {
    if (!viewport || canvas.width === 0 || canvas.height === 0 || control?.controller === "you")
      return;
    const box = { width: canvas.clientWidth, height: canvas.clientHeight };
    const fit = Math.min(box.width / canvas.width, box.height / canvas.height);
    const width = canvas.width * fit;
    const height = canvas.height * fit;
    const left = (box.width - width) / 2 + (pointer.x * width) / viewport.width;
    const top = (box.height - height) / 2 + (pointer.y * height) / viewport.height;
    agentCursor.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    agentCursor.style.opacity = "1";
    if (pointer.phase === "click") {
      agentCursor.querySelector(".ping")?.remove();
      const ping = document.createElement("span");
      ping.className = "ping";
      agentCursor.prepend(ping);
    }
    if (agentCursorTimer !== null) clearTimeout(agentCursorTimer);
    agentCursorTimer = setTimeout(() => {
      agentCursor.style.opacity = control?.controller === "agent" ? "0.35" : "0";
    }, AGENT_CURSOR_ACTIVE_MS);
  };

  const pagePoint = (clientX: number, clientY: number, clamp: boolean) => {
    if (!viewport || canvas.width === 0 || canvas.height === 0 || control?.controller !== "you")
      return null;
    const rect = canvas.getBoundingClientRect();
    const fit = Math.min(rect.width / canvas.width, rect.height / canvas.height);
    const width = canvas.width * fit;
    const height = canvas.height * fit;
    if (!(width > 0 && height > 0)) return null;
    const scale = viewport.width / width;
    const x = (clientX - rect.left - (rect.width - width) / 2) * scale;
    const y = (clientY - rect.top - (rect.height - height) / 2) * (viewport.height / height);
    const inside = x >= 0 && y >= 0 && x <= viewport.width && y <= viewport.height;
    if (!inside && !clamp) return null;
    return {
      x: Math.min(Math.max(x, 0), viewport.width),
      y: Math.min(Math.max(y, 0), viewport.height),
      scale,
    };
  };

  let scrolled = 0;
  const flushWheel = () => {
    if (wheelFrame !== null) cancelAnimationFrame(wheelFrame);
    wheelFrame = null;
    const wheel = pendingWheel;
    pendingWheel = null;
    if (!wheel) return;
    send(wheel);
    // The app shrinks its bar while the page scrolls down, so it only needs the direction.
    scrolled =
      Math.sign(scrolled) === Math.sign(wheel.deltaY) ? scrolled + wheel.deltaY : wheel.deltaY;
    if (Math.abs(scrolled) < SCROLL_REPORT_PX) return;
    post({ type: "scroll", direction: scrolled > 0 ? "down" : "up" });
    scrolled = 0;
  };
  // A page's taps and scrolls are plain. A desktop holds no key that is not reported with them.
  const heldModifiers = (event: MouseEvent) => (desktop ? previewStreamModifiers(event) : 0);
  const queueWheel = (
    point: { x: number; y: number },
    deltaX: number,
    deltaY: number,
    modifiers: number,
  ) => {
    // A scroll with another key held is another scroll, such as a zoom, not more of this one.
    if (pendingWheel && pendingWheel.modifiers !== modifiers) flushWheel();
    pendingWheel = {
      type: "wheel",
      x: point.x,
      y: point.y,
      deltaX: (pendingWheel?.deltaX ?? 0) + deltaX,
      deltaY: (pendingWheel?.deltaY ?? 0) + deltaY,
      modifiers,
    };
    wheelFrame ??= requestAnimationFrame(flushWheel);
  };

  const flushMouse = () => {
    if (mouseFrame !== null) cancelAnimationFrame(mouseFrame);
    mouseFrame = null;
    if (pendingMouse) send(pendingMouse);
    pendingMouse = null;
  };
  const countClick = (event: PointerEvent, button: MouseInput["button"]) => {
    const last = lastTap;
    const count =
      last &&
      last.button === button &&
      event.timeStamp - last.time < MULTI_CLICK_MS &&
      Math.hypot(event.clientX - last.x, event.clientY - last.y) < MULTI_CLICK_SLOP_PX
        ? last.count + 1
        : 1;
    lastTap = { time: event.timeStamp, x: event.clientX, y: event.clientY, count, button };
    return count;
  };
  const mouseInput = (
    event: PointerEvent,
    point: { x: number; y: number },
    action: MouseInput["action"],
    button: MouseInput["button"],
    buttons = event.buttons,
    clickCount = mouseClicks[button],
  ): MouseInput => ({
    type: "mouse",
    action,
    x: point.x,
    y: point.y,
    button,
    buttons,
    clickCount,
    modifiers: previewStreamModifiers(event),
  });
  const endDrag = (event: PointerEvent) => {
    flushMouse();
    const point = pagePoint(event.clientX, event.clientY, true);
    if (point) send(mouseInput(event, point, "up", "left", 0));
  };
  const onPointerDown = (event: PointerEvent) => {
    if (control?.controller !== "you") return;
    if (desktop && event.pointerType === "touch") {
      fingers.set(event.pointerId, event);
      if (fingers.size > 1) {
        event.preventDefault();
        // The first finger's own gesture ends here, letting go of anything it dragged.
        const ended = touch;
        touch = null;
        clearHold();
        flushWheel();
        if (ended?.gesture === "drag") endDrag(ended.last);
        pinch = pinchSpan();
        return;
      }
    }
    if (!event.isPrimary) return;
    event.preventDefault();
    if (event.pointerType !== "touch") {
      const point = pagePoint(event.clientX, event.clientY, false);
      if (!point) return;
      canvas.setPointerCapture(event.pointerId);
      input.focus({ preventScroll: true });
      flushMouse();
      flushWheel();
      mouseButtons = event.buttons & 7;
      const button = mouseButton(event.button);
      mouseClicks[button] = countClick(event, button);
      send(mouseInput(event, point, "down", button));
      return;
    }
    const point = pagePoint(event.clientX, event.clientY, false);
    const started: NonNullable<typeof touch> = {
      start: event,
      last: event,
      startedInPage: point !== null,
      gesture: "tap",
    };
    touch = started;
    if (!point) {
      probe = null;
      return;
    }
    if (desktop) {
      holdTimer = setTimeout(() => {
        holdTimer = null;
        if (touch !== started || started.gesture !== "tap") return;
        started.gesture = "hold";
        post({ type: "hold" });
      }, HOLD_MS);
      return;
    }
    const cached = probeCache;
    const reuse =
      cached !== null &&
      performance.now() - cached.time < PROBE_REUSE_MS &&
      Math.hypot(event.clientX - cached.clientX, event.clientY - cached.clientY) <= PROBE_REUSE_PX;
    probe = {
      x: point.x,
      y: point.y,
      clientX: event.clientX,
      clientY: event.clientY,
      editable: reuse ? cached.editable : null,
      end: "touching",
    };
    send({ type: "probe", x: point.x, y: point.y });
  };
  const onPointerMove = (event: PointerEvent) => {
    if (control?.controller !== "you") return;
    if (event.pointerType !== "touch") {
      const point = pagePoint(event.clientX, event.clientY, mouseButtons !== 0);
      if (!point) return;
      // Chorded presses and releases arrive as pointermove while another button is held.
      const changed = mouseButtons ^ (event.buttons & 7);
      if (mouseButtons !== 0 && changed !== 0) {
        flushMouse();
        flushWheel();
        for (const bit of [1, 2, 4]) {
          if (!(changed & bit)) continue;
          const button = bit === 1 ? "left" : bit === 2 ? "right" : "middle";
          const down = (event.buttons & bit) !== 0;
          mouseButtons ^= bit;
          if (down) mouseClicks[button] = countClick(event, button);
          send(mouseInput(event, point, down ? "down" : "up", button, mouseButtons));
        }
      }
      const button =
        mouseButtons & 1
          ? "left"
          : mouseButtons & 2
            ? "right"
            : mouseButtons & 4
              ? "middle"
              : "none";
      pendingMouse = mouseInput(event, point, "move", button, event.buttons, 0);
      mouseFrame ??= requestAnimationFrame(flushMouse);
      return;
    }
    if (fingers.has(event.pointerId)) fingers.set(event.pointerId, event);
    if (pinch) {
      movePinch();
      return;
    }
    if (!touch || touch.start.pointerId !== event.pointerId) return;
    // A drag from the bands beside the desktop's picture is not a drag on the desktop.
    if (desktop && !touch.startedInPage) return;
    if (
      (touch.gesture === "tap" || touch.gesture === "hold") &&
      Math.hypot(event.clientX - touch.start.clientX, event.clientY - touch.start.clientY) <
        TAP_SLOP_PX
    ) {
      return;
    }
    clearHold();
    const point = pagePoint(event.clientX, event.clientY, true);
    if (touch.gesture === "hold") {
      // Moving a held finger drags with the left button, from where the finger went down.
      touch.gesture = "drag";
      const from = pagePoint(touch.start.clientX, touch.start.clientY, true);
      if (from) {
        send(mouseInput(touch.start, from, "move", "none", 0, 0));
        send(mouseInput(touch.start, from, "down", "left", 1, 1));
      }
    }
    if (touch.gesture === "drag") {
      if (point) {
        pendingMouse = mouseInput(event, point, "move", "left", 1, 0);
        mouseFrame ??= requestAnimationFrame(flushMouse);
      }
    } else {
      touch.gesture = "pan";
      if (point) {
        queueWheel(
          point,
          (touch.last.clientX - event.clientX) * point.scale,
          (touch.last.clientY - event.clientY) * point.scale,
          heldModifiers(event),
        );
      }
    }
    touch.last = event;
  };
  const releaseMouse = (event: PointerEvent, cancelled: boolean) => {
    let buttons = mouseButtons;
    if (buttons === 0) return;
    mouseButtons = cancelled ? 0 : event.buttons & 7;
    flushMouse();
    flushWheel();
    const point = pagePoint(event.clientX, event.clientY, true);
    if (!point) return;
    for (const bit of [1, 2, 4]) {
      if (!(buttons & bit) || (mouseButtons & bit) !== 0) continue;
      buttons &= ~bit;
      const button = bit === 1 ? "left" : bit === 2 ? "right" : "middle";
      send(mouseInput(event, point, "up", button, buttons));
    }
  };
  const onPointerEnd = (event: PointerEvent) => {
    const cancelled = event.type === "pointercancel";
    if (event.pointerType !== "touch") {
      releaseMouse(event, cancelled);
      return;
    }
    if (fingers.delete(event.pointerId) && pinch) {
      pinch = pinchSpan();
      if (!pinch) fitCap();
      return;
    }
    const ended = touch;
    if (!ended || ended.start.pointerId !== event.pointerId) return;
    touch = null;
    clearHold();
    if (ended.gesture === "drag") {
      endDrag(event);
      return;
    }
    const answered = probe;
    // A release can land past the slop with no pointermove before it.
    const moved =
      Math.hypot(event.clientX - ended.start.clientX, event.clientY - ended.start.clientY) >=
      TAP_SLOP_PX;
    if (cancelled || ended.gesture === "pan" || moved || !ended.startedInPage) {
      if (answered) answered.end = "panned";
      return;
    }
    const point = pagePoint(event.clientX, event.clientY, false);
    if (!point) return;
    if (answered?.editable === true) input.focus({ preventScroll: true });
    else if (answered?.editable === false) input.blur();
    if (answered) answered.end = answered.editable === null ? "late" : "acted";
    flushWheel();
    // A long press that never moved is a right click.
    const button = ended.gesture === "hold" ? "right" : "left";
    const clickCount = countClick(event, button);
    const at = { x: point.x, y: point.y, modifiers: heldModifiers(event) };
    send({ type: "mouse", action: "move", ...at, button: "none", buttons: 0, clickCount: 0 });
    send({
      type: "mouse",
      action: "down",
      ...at,
      button,
      buttons: button === "left" ? 1 : 2,
      clickCount,
    });
    send({ type: "mouse", action: "up", ...at, button, buttons: 0, clickCount });
  };
  const onWheel = (event: WheelEvent) => {
    const point = pagePoint(event.clientX, event.clientY, false);
    if (!point) return;
    event.preventDefault();
    const unit =
      event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? WHEEL_LINE_PX
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? (viewport?.height ?? 0)
          : 1;
    queueWheel(point, event.deltaX * unit, event.deltaY * unit, heldModifiers(event));
  };
  const preventDefault = (event: Event) => event.preventDefault();

  const onKey = (action: "down" | "up", event: KeyboardEvent) => {
    if (control?.controller !== "you") return;
    if (
      event.isComposing ||
      event.keyCode === 229 ||
      event.key === "Process" ||
      event.key === "Unidentified"
    ) {
      return;
    }
    const shortcut = event.ctrlKey || event.metaKey;
    // A page gets this device's clipboard as text. The desktop gets the keys, so its own paste
    // shortcut pastes its own clipboard, and this device's goes there only through Paste.
    if (!desktop) {
      if (shortcut && event.key.toLowerCase() === "v") return;
      if (event.shiftKey && event.key === "Insert") return;
    }
    // Enter carries "\r" like Puppeteer's key table, so forms submit and textareas break lines.
    const text = shortcut
      ? undefined
      : [...event.key].length === 1
        ? event.key
        : event.key === "Enter"
          ? "\r"
          : undefined;
    // A scroll or a move still waiting for its frame came first.
    flushWheel();
    flushMouse();
    send({
      type: "key",
      action,
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      ...(action === "down" && text !== undefined ? { text } : {}),
      modifiers: previewStreamModifiers(event),
    });
    // Some Android keyboards edit the textarea even when keydown is prevented.
    keySent =
      action === "down" &&
      !shortcut &&
      (text !== undefined || event.key === "Backspace" || event.key === "Delete");
    if (!shortcut || desktop || previewStreamShortcutEditsInput(event)) event.preventDefault();
  };
  const resetInput = () => {
    input.value = SENTINEL;
    input.setSelectionRange(SENTINEL.length, SENTINEL.length);
  };
  const pressKey = (key: "Backspace" | "Delete", keyCode: number) => {
    for (const action of ["down", "up"] as const) {
      send({ type: "key", action, key, code: key, keyCode, modifiers: 0 });
    }
  };
  const onInput = (event: Event) => {
    if (event instanceof InputEvent && event.isComposing) return;
    const inputType = event instanceof InputEvent ? event.inputType : "";
    if (keySent) keySent = false;
    else if (inputType === "deleteContentBackward") pressKey("Backspace", 8);
    else if (inputType === "deleteContentForward") pressKey("Delete", 46);
    else {
      const value = input.value;
      const text = value.startsWith(SENTINEL) ? value.slice(SENTINEL.length) : value;
      if (text) send({ type: "text", text });
    }
    resetInput();
  };
  const onCompositionEnd = (event: CompositionEvent) => {
    const text = event.data.startsWith(SENTINEL) ? event.data.slice(SENTINEL.length) : event.data;
    if (text) send({ type: "text", text });
    resetInput();
  };
  const onBlur = () => {
    probe = null;
    if (!desktop) return;
    // A key's or a finger's release can go missing with focus, so the host lets go of everything.
    // A move or a scroll still waiting for its frame would reach the host after it let go.
    if (mouseFrame !== null) cancelAnimationFrame(mouseFrame);
    if (wheelFrame !== null) cancelAnimationFrame(wheelFrame);
    mouseFrame = wheelFrame = pendingMouse = pendingWheel = touch = null;
    // A finger left on record would make every later touch the second of a pinch.
    fingers.clear();
    if (pinch) {
      pinch = null;
      fitCap();
    }
    mouseButtons = 0;
    clearHold();
    send({ type: "releaseControl" });
  };

  if (interactive) {
    window.addEventListener("blur", onBlur);
    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", onPointerEnd);
    canvas.addEventListener("pointercancel", onPointerEnd);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("mousedown", preventDefault);
    canvas.addEventListener("contextmenu", preventDefault);
    // A press that moved focus to the button would close the keyboard before the click toggles it.
    // From a hardware keyboard the button takes focus as usual, and its click starts typing.
    keyboardButton.addEventListener("mousedown", preventDefault);
    keyboardButton.addEventListener("click", () => {
      if (document.activeElement === input) input.blur();
      else input.focus({ preventScroll: true });
    });
    input.addEventListener("keydown", (event) => onKey("down", event));
    input.addEventListener("keyup", (event) => onKey("up", event));
    input.addEventListener("input", onInput);
    input.addEventListener("compositionend", onCompositionEnd);
    input.addEventListener("focus", resetInput);
    input.addEventListener("blur", onBlur);
    // Copying the input would put its sentinel on this device's clipboard.
    input.addEventListener("copy", preventDefault);
    input.addEventListener("cut", preventDefault);
    // The system's own paste gestures must not hand this device's clipboard to the desktop.
    if (desktop) input.addEventListener("paste", preventDefault);
    resetInput();
  }

  // WebKit reports no support on a video that has not loaded yet; check the prototype.
  const videoPrototype: PresentationVideo = HTMLVideoElement.prototype;
  const pictureInPictureSupported =
    interactive &&
    !desktop &&
    typeof canvas.captureStream === "function" &&
    typeof CanvasCaptureMediaStreamTrack === "function" &&
    ((document.pictureInPictureEnabled === true &&
      typeof videoPrototype.requestPictureInPicture === "function") ||
      typeof videoPrototype.webkitSetPresentationMode === "function");
  // WebKit revokes activation after return; start picture in picture before awaiting. Prepare paused video before the tap.
  let video: PresentationVideo | null = null;
  let track: CanvasCaptureMediaStreamTrack | null = null;
  const pictureInPictureActive = () =>
    video !== null &&
    (document.pictureInPictureElement === video ||
      video.webkitPresentationMode === "picture-in-picture");
  const reportPictureInPicture = (detail?: string) =>
    post({
      type: "pictureInPicture",
      supported: pictureInPictureSupported,
      active: pictureInPictureActive(),
      ...(detail ? { detail } : {}),
    });
  // Called after each paint. A frame drawn before the player attached is lost, so retry.
  const sendPictureInPictureFrame = () => {
    if (video && (video.readyState === HTMLMediaElement.HAVE_NOTHING || pictureInPictureActive())) {
      track?.requestFrame();
    }
  };
  if (pictureInPictureSupported) {
    const stream = canvas.captureStream(0);
    const [captured] = stream.getVideoTracks();
    const element: PresentationVideo = document.createElement("video");
    element.muted = true;
    element.playsInline = true;
    // Under the canvas at full size: WebKit pauses muted video it considers off screen.
    element.srcObject = stream;
    for (const name of [
      "enterpictureinpicture",
      "leavepictureinpicture",
      "webkitpresentationmodechanged",
    ]) {
      element.addEventListener(name, () => {
        if (!pictureInPictureActive()) element.pause();
        reportPictureInPicture();
      });
    }
    container.prepend(element);
    canvas.style.background = configuration.background;
    video = element;
    track = captured instanceof CanvasCaptureMediaStreamTrack ? captured : null;
  }
  const togglePictureInPicture = () => {
    const element = video;
    if (!element) return;
    if (pictureInPictureActive()) {
      if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {});
      else element.webkitSetPresentationMode?.("inline");
      return;
    }
    if (element.readyState === HTMLMediaElement.HAVE_NOTHING) {
      reportPictureInPicture(configuration.labels.pictureInPictureNotReady);
      return;
    }
    // The page may have changed since the video's last frame. WebKit captures only on a draw.
    track?.requestFrame();
    canvas.getContext("2d")?.drawImage(canvas, 0, 0);
    const fail = (error: unknown) => {
      element.pause();
      reportPictureInPicture(
        error instanceof Error ? error.message : configuration.labels.pictureInPictureUnavailable,
      );
    };
    if (document.pictureInPictureEnabled) {
      const entering = element.requestPictureInPicture();
      void Promise.all([entering, element.play()]).catch(fail);
    } else {
      element.webkitSetPresentationMode?.("picture-in-picture");
      void element.play().catch(fail);
    }
  };

  activeViewer = {
    stop: () => {
      stopped = true;
      observer.disconnect();
      window.removeEventListener("blur", onBlur);
      visualViewport?.removeEventListener("resize", followVisualViewport);
      visualViewport?.removeEventListener("scroll", followVisualViewport);
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      if (wheelFrame !== null) cancelAnimationFrame(wheelFrame);
      if (mouseFrame !== null) cancelAnimationFrame(mouseFrame);
      if (agentCursorTimer !== null) clearTimeout(agentCursorTimer);
      clearHold();
      painter.stop();
      // The host lets go of any key or button this viewer still holds.
      if (desktop) send({ type: "releaseControl" });
      client?.stop();
      client = null;
      track?.stop();
      if (video) video.srcObject = null;
    },
    command: (message) => {
      probe = null;
      // The desktop takes nothing, a paste included, before the control its first frame applies.
      if (desktop && control?.controller !== "you") return;
      send(message);
    },
    togglePictureInPicture,
  };
  window.addEventListener("pagehide", stop, { once: true });
  reportStatus("connecting");
  if (interactive) reportPictureInPicture();
}
