import { createPreviewFramePainter } from "@t3tools/client-runtime/preview/server-browser-stream";
import type {
  DesktopPopoutBrowserInputEvent,
  DesktopPopoutInputModifier,
} from "@t3tools/contracts";
import { type ClipboardEvent, type KeyboardEvent, type MouseEvent, useEffect, useRef } from "react";

import { cn, isMacPlatform } from "~/lib/utils";

import { useBrowserSurfaceStore } from "./browserSurfaceStore";

const SPECIAL_KEY_CODES: Readonly<Record<string, string>> = {
  " ": "Space",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  Enter: "Return",
};

function electronKeyCodeOf(key: string): string | null {
  if (key === "Unidentified" || key === "Process" || key === "Dead") return null;
  return SPECIAL_KEY_CODES[key] ?? key;
}

function modifiersOf(event: {
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  readonly buttons?: number;
  readonly repeat?: boolean;
}): DesktopPopoutInputModifier[] {
  const modifiers: DesktopPopoutInputModifier[] = [];
  if (event.shiftKey) modifiers.push("shift");
  if (event.ctrlKey) modifiers.push("control");
  if (event.altKey) modifiers.push("alt");
  if (event.metaKey) modifiers.push("meta");
  const buttons = event.buttons ?? 0;
  if (buttons & 1) modifiers.push("leftbuttondown");
  if (buttons & 4) modifiers.push("middlebuttondown");
  if (buttons & 2) modifiers.push("rightbuttondown");
  if (event.repeat) modifiers.push("isautorepeat");
  return modifiers;
}

function mouseButtonOf(button: number): "left" | "middle" | "right" | undefined {
  if (button === 0) return "left";
  if (button === 1) return "middle";
  if (button === 2) return "right";
  return undefined;
}

function containedBox(
  boxWidth: number,
  boxHeight: number,
  sourceWidth: number,
  sourceHeight: number,
): {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
} {
  if (boxWidth <= 0 || boxHeight <= 0 || sourceWidth <= 0 || sourceHeight <= 0) {
    return { left: 0, top: 0, width: Math.max(1, boxWidth), height: Math.max(1, boxHeight) };
  }
  const scale = Math.min(boxWidth / sourceWidth, boxHeight / sourceHeight);
  const width = sourceWidth * scale;
  const height = sourceHeight * scale;
  return {
    left: (boxWidth - width) / 2,
    top: (boxHeight - height) / 2,
    width,
    height,
  };
}

function mapGuestPoint(
  canvas: HTMLCanvasElement,
  tabId: string,
  clientX: number,
  clientY: number,
): { readonly x: number; readonly y: number } | null {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const content = useBrowserSurfaceStore.getState().byTabId[tabId]?.content ?? null;
  const guestWidth =
    content && content.scale > 0
      ? content.width / content.scale
      : Math.max(1, canvas.width || rect.width);
  const guestHeight =
    content && content.scale > 0
      ? content.height / content.scale
      : Math.max(1, canvas.height || rect.height);
  const box = containedBox(
    rect.width,
    rect.height,
    canvas.width > 0 ? canvas.width : guestWidth,
    canvas.height > 0 ? canvas.height : guestHeight,
  );
  const relX = (clientX - rect.left - box.left) / Math.max(1, box.width);
  const relY = (clientY - rect.top - box.top) / Math.max(1, box.height);
  return {
    x: Math.max(0, Math.min(guestWidth, relX * guestWidth)),
    y: Math.max(0, Math.min(guestHeight, relY * guestHeight)),
  };
}

export function PopoutBrowserCanvas(props: {
  readonly tabId: string;
  readonly visible: boolean;
  readonly className?: string;
}) {
  const { tabId, visible, className } = props;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const sendInput = (input: DesktopPopoutBrowserInputEvent) => {
    void window.desktopBridge?.popoutWindows?.sendBrowserInput(tabId, input);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the popout canvas to the desktop guest frame stream while visible
  useEffect(() => {
    const canvas = canvasRef.current;
    const bridge = window.desktopBridge?.popoutWindows;
    if (!canvas || !bridge || !visible) return;
    const painter = createPreviewFramePainter(canvas);
    const unsubscribe = bridge.onBrowserFrame((frame) => {
      if (frame.tabId !== tabId) return;
      const bytes = frame.jpeg.buffer.slice(
        frame.jpeg.byteOffset,
        frame.jpeg.byteOffset + frame.jpeg.byteLength,
      ) as ArrayBuffer;
      painter.paint(bytes);
    });
    void bridge.setBrowserStream(tabId, true);
    return () => {
      painter.stop();
      unsubscribe();
      void bridge.setBrowserStream(tabId, false);
    };
  }, [tabId, visible]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- non-passive wheel listener forwards scroll events to the guest webContents without scrolling the host
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !visible) return;
    const onWheel = (event: WheelEvent) => {
      const point = mapGuestPoint(canvas, tabId, event.clientX, event.clientY);
      if (!point) return;
      event.preventDefault();
      void window.desktopBridge?.popoutWindows?.sendBrowserInput(tabId, {
        type: "wheel",
        x: point.x,
        y: point.y,
        deltaX: -event.deltaX,
        deltaY: -event.deltaY,
        modifiers: modifiersOf(event),
      });
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [tabId, visible]);

  const sendMouse = (
    action: "mouseDown" | "mouseUp" | "mouseMove" | "mouseEnter" | "mouseLeave",
    event: MouseEvent<HTMLCanvasElement>,
  ) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const point = mapGuestPoint(canvas, tabId, event.clientX, event.clientY);
    if (!point) return;
    if (action === "mouseDown") canvas.focus({ preventScroll: true });
    const button =
      action === "mouseDown" || action === "mouseUp" ? mouseButtonOf(event.button) : undefined;
    sendInput({
      type: "mouse",
      action,
      x: point.x,
      y: point.y,
      ...(button ? { button, clickCount: Math.max(1, event.detail || 1) } : {}),
      modifiers: modifiersOf(event),
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLCanvasElement>) => {
    const primaryMod = isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey;
    const lower = event.key.toLowerCase();
    if (primaryMod && !event.altKey && !event.shiftKey) {
      if (lower === "c" || lower === "x" || lower === "a") {
        event.preventDefault();
        event.stopPropagation();
        sendInput({
          type: "edit",
          command: lower === "c" ? "copy" : lower === "x" ? "cut" : "selectAll",
        });
        return;
      }
      if (lower === "v") {
        event.stopPropagation();
        return;
      }
    }
    const keyCode = electronKeyCodeOf(event.key);
    if (!keyCode) return;
    const modifiers = modifiersOf(event);
    sendInput({ type: "key", action: "rawKeyDown", keyCode, modifiers });
    if (!event.ctrlKey && !event.metaKey && !event.altKey) {
      if (event.key === "Enter") {
        sendInput({ type: "key", action: "char", keyCode: "\r", modifiers });
      } else if (event.key.length === 1) {
        sendInput({ type: "key", action: "char", keyCode: event.key, modifiers });
      }
    }
    event.preventDefault();
    event.stopPropagation();
  };

  const handleKeyUp = (event: KeyboardEvent<HTMLCanvasElement>) => {
    const keyCode = electronKeyCodeOf(event.key);
    if (!keyCode) return;
    sendInput({ type: "key", action: "keyUp", keyCode, modifiers: modifiersOf(event) });
    event.preventDefault();
    event.stopPropagation();
  };

  const handlePaste = (event: ClipboardEvent<HTMLCanvasElement>) => {
    const text = event.clipboardData.getData("text/plain");
    if (text.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    sendInput({ type: "paste", text });
  };

  return (
    <canvas
      ref={canvasRef}
      tabIndex={0}
      data-popout-browser-canvas={tabId}
      className={cn("block h-full w-full bg-muted/35 object-contain outline-none", className)}
      onMouseDown={(event) => sendMouse("mouseDown", event)}
      onMouseUp={(event) => sendMouse("mouseUp", event)}
      onMouseMove={(event) => sendMouse("mouseMove", event)}
      onMouseEnter={(event) => sendMouse("mouseEnter", event)}
      onMouseLeave={(event) => sendMouse("mouseLeave", event)}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onPaste={handlePaste}
    />
  );
}
