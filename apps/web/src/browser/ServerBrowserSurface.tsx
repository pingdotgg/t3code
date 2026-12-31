import {
  createPreviewFramePainter,
  createPreviewStreamClient,
  previewStreamControlLabel,
  previewStreamModifiers,
  previewStreamShortcutEditsInput,
  type PreviewStreamClient,
  type PreviewStreamControl,
  type PreviewStreamDownload,
  type PreviewStreamFileChooser,
  uploadPreviewStreamFiles,
  type PreviewStreamInput,
  type PreviewStreamMouseButton,
  type PreviewStreamPointer,
  type PreviewStreamSelectMenu,
  type PreviewStreamViewport,
  previewStreamHostSetupMessage,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PreviewStreamHostSetup, PreviewViewportSetting } from "@t3tools/contracts/preview";
import {
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type M, getMessages, msg, T, useGT, useMessages } from "gt-react";

import { AgentCursorMark } from "~/components/preview/AgentBrowserCursor";
import { CommandBlock } from "~/components/CommandBlock";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem } from "~/components/ui/menu";
import { toastManager } from "~/components/ui/toast";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn, isMacPlatform } from "~/lib/utils";
import { refreshPreviewStreamAccess, usePreviewStreamAccess } from "~/state/previewStream";
import { observeResize } from "~/lib/observeResize";
import { observePixelRatio, readPixelRatio } from "~/lib/pixelRatio";
import { hasCommandForKeyDown } from "~/shortcuts/dispatcher";

export interface ServerBrowserHandle {
  readonly navigate: (url: string) => void;
  readonly history: (delta: -1 | 1) => void;
  readonly reload: (options?: { readonly ignoreCache?: boolean }) => void;
  readonly stopLoading: () => void;
  readonly viewport: (setting: PreviewViewportSetting) => void;
  readonly canvas: () => HTMLCanvasElement | null;
  /** Raises a touch device's keyboard where no tap can tell that text is wanted. */
  readonly focusKeyboard: () => void;
}

const RESIZE_THROTTLE_MS = 150;
// Shrink hysteresis avoids reconnecting the WS/CDP stream on small layout jitter.
const CAP_SHRINK_HYSTERESIS = 0.85;
// Reuse nearby probes when a slow link would return the tap's answer after it ends.
const PROBE_REUSE_PX = 24;
const PROBE_REUSE_MS = 10_000;
// Android keyboards report Backspace as text deletion, so keep a deletable sentinel.
const INPUT_SENTINEL = "\u200b";
const BACKSPACE = { key: "Backspace", code: "Backspace", keyCode: 8 } as const;
const DELETE = { key: "Delete", code: "Delete", keyCode: 46 } as const;
const COPY = { key: "c", code: "KeyC", keyCode: 67 } as const;
const CUT = { key: "x", code: "KeyX", keyCode: 88 } as const;
const CTRL = 2;
const MAX_UNAUTHORIZED_REFUSALS = 3;
const TAP_SLOP_PX = 8;
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_SLOP_PX = 4;
const WHEEL_LINE_PX = 16;
// The server answers a new viewer with a still within seconds, so silence means Chromium is not painting.
const NO_FRAME_TIMEOUT_MS = 10_000;

const getServerDocumentHidden = () => false;

type MouseInput = Extract<PreviewStreamInput, { type: "mouse" }>;
type WheelInput = Extract<PreviewStreamInput, { type: "wheel" }>;

interface PagePoint {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

interface TouchGesture {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  lastX: number;
  lastY: number;
  readonly startedInPage: boolean;
  panning: boolean;
}

interface TouchProbe {
  readonly x: number;
  readonly y: number;
  editable: boolean | null;
  answered: boolean;
  tapped: boolean;
}

interface DialogIdentity {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly tabId: string;
  readonly dialogId: string;
}

function sameDialogIdentity(left: DialogIdentity | null, right: DialogIdentity | null): boolean {
  if (!left || !right) return false;
  return (
    left.environmentId === right.environmentId &&
    left.threadId === right.threadId &&
    left.tabId === right.tabId &&
    left.dialogId === right.dialogId
  );
}

function sameUnidentifiedDialog(
  previous: PreviewStreamControl["dialog"],
  next: PreviewStreamControl["dialog"],
): boolean {
  if (!previous || !next) return false;
  return (
    previous.dialogId === undefined &&
    previous.authChallengeId === undefined &&
    next.dialogId === undefined &&
    next.authChallengeId === undefined &&
    previous.type === next.type &&
    previous.message === next.message &&
    previous.defaultValue === next.defaultValue
  );
}

const buttonOf = (button: number): PreviewStreamMouseButton =>
  button === 0 ? "left" : button === 1 ? "middle" : button === 2 ? "right" : "none";

const pressedButtonOf = (buttons: number): PreviewStreamMouseButton =>
  buttons & 1 ? "left" : buttons & 2 ? "right" : buttons & 4 ? "middle" : "none";

// Mouse thumb buttons: `button === 3` is Back, `button === 4` is Forward.
const historyDeltaOf = (button: number): -1 | 1 | null =>
  button === 3 ? -1 : button === 4 ? 1 : null;

/** Browsers may refuse a write that arrives after the key press; a toast button is a fresh gesture. */
async function copyPageText(text: string) {
  const m = await getMessages();
  try {
    await writeTextToClipboard(text);
  } catch {
    const id = toastManager.add({
      type: "info",
      title: m(msg("The page copied text")),
      actionProps: {
        children: m(msg({ context: "verb, copies text to the clipboard" })`Copy`),
        onClick: () => {
          toastManager.close(id);
          void writeTextToClipboard(text).catch(() => undefined);
        },
      },
    });
  }
}

function offerDownload(download: PreviewStreamDownload, m: M) {
  const id = toastManager.add({
    type: "info",
    title: m(msg`Downloaded ${{ fileName: download.fileName }}`),
    actionProps: {
      children: m(msg({ context: "verb, saves a downloaded file" })`Save`),
      onClick: () => {
        toastManager.close(id);
        const anchor = document.createElement("a");
        anchor.href = download.url;
        anchor.download = download.fileName;
        anchor.click();
      },
    },
  });
}

/** A thread's browser tab, or the environment's own desktop on the same stream wire. */
type ServerBrowserSource =
  | { readonly threadId: string; readonly tabId: string; readonly desktop?: false }
  | { readonly desktop: true; readonly threadId?: undefined; readonly tabId?: undefined };

export function ServerBrowserSurface(
  props: ServerBrowserSource & {
    readonly environmentId: EnvironmentId;
    readonly visible: boolean;
    readonly followSize?: boolean;
    readonly controlPosition?: "top" | "bottom";
    readonly onFirstFrame?: () => void;
    readonly onNoFrames?: () => void;
    readonly onViewport?: (viewport: PreviewStreamViewport) => void;
    readonly onControlBarHeight?: (height: number) => void;
    readonly onControl?: (control: PreviewStreamControl | null) => void;
    readonly onPopup?: (tabId: string) => void;
    /** A desktop session is over; its stream never reconnects by itself. */
    readonly onEnded?: (reason: "superseded" | "dropped") => void;
    /** Replaces the take and release control button. */
    readonly controlAction?: ReactNode;
    readonly className?: string;
    readonly pdfUrl?: string | null;
    readonly ref?: Ref<ServerBrowserHandle>;
  },
) {
  const {
    environmentId,
    threadId,
    tabId,
    desktop = false,
    visible,
    // A desktop keeps its own screen size.
    followSize = !desktop,
    controlPosition = "top",
    onFirstFrame,
    onNoFrames,
    onViewport,
    onControlBarHeight,
    onControl,
    onPopup,
    onEnded,
    controlAction,
    className,
    pdfUrl = null,
    ref,
  } = props;
  const gt = useGT();
  const resolve = useMessages();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const controlBarRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const keySentRef = useRef(false);
  const clientRef = useRef<PreviewStreamClient | null>(null);
  const viewportRef = useRef<PreviewStreamViewport | null>(null);
  const sizeRef = useRef<{ width: number; height: number } | null>(null);
  const hasFrameRef = useRef(false);
  const controlRef = useRef<PreviewStreamControl | null>(null);
  // Persists across reconnects so an open dialog keeps its draft only for the same instance.
  const dialogIdentityRef = useRef<DialogIdentity | null>(null);
  const [control, setControl] = useState<PreviewStreamControl | null>(null);
  const [promptText, setPromptText] = useState("");
  const [password, setPassword] = useState("");
  const [fileChooser, setFileChooser] = useState<PreviewStreamFileChooser | null>(null);
  const [agentCursor, setAgentCursor] = useState<AgentCursorPlacement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectMenu, setSelectMenu] = useState<PreviewStreamSelectMenu | null>(null);
  const [uploadingChooser, setUploadingChooser] = useState<PreviewStreamFileChooser | null>(null);
  const fileChooserBusy = fileChooser !== null && uploadingChooser === fileChooser;
  const answerFileChooser = (files: ReadonlyArray<File>) => {
    const chooser = fileChooser;
    if (!chooser || fileChooserBusy) return;
    setUploadingChooser(chooser);
    // A rejected upload leaves the page's chooser open, so keep offering it until one succeeds.
    void uploadPreviewStreamFiles(chooser, files)
      .then(
        () => setFileChooser((current) => (current === chooser ? null : current)),
        (cause: unknown) =>
          toastManager.add({
            type: "error",
            title: gt`Could not send the files to the page`,
            description: thrownErrorMessage(cause, resolve) ?? undefined,
          }),
      )
      .finally(() => setUploadingChooser((current) => (current === chooser ? null : current)));
  };
  const unauthorizedRef = useRef(0);
  const [accessDenied, setAccessDenied] = useState(false);
  const connectedRef = useRef(false);
  const noFrameTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A thread pop-out is seen, and paints, while the page that draws it is hidden.
  const view = useOwnerWindow();
  const documentHidden = useSyncExternalStore(
    (onStoreChange) => {
      view.document.addEventListener("visibilitychange", onStoreChange);
      return () => view.document.removeEventListener("visibilitychange", onStoreChange);
    },
    () => view.document.hidden,
    getServerDocumentHidden,
  );
  const access = usePreviewStreamAccess(environmentId, {
    retry: visible && !accessDenied,
    desktop,
  });
  const [hostSetup, setHostSetup] = useState<PreviewStreamHostSetup | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const pendingMoveRef = useRef<MouseInput | null>(null);
  const pendingWheelRef = useRef<WheelInput | null>(null);
  const inputFrameRef = useRef<number | null>(null);
  const mouseButtonsRef = useRef(0);
  const mouseClicksRef = useRef({ left: 1, middle: 1, right: 1, none: 1 });
  const lastMousePointRef = useRef<{ x: number; y: number } | null>(null);
  const pressedKeysRef = useRef(new Map<string, { key: string; code: string; keyCode: number }>());
  const lastClickRef = useRef<{
    button: PreviewStreamMouseButton;
    time: number;
    x: number;
    y: number;
    count: number;
  } | null>(null);
  const touchRef = useRef<TouchGesture | null>(null);
  const probeRef = useRef<TouchProbe | null>(null);
  const lastProbeRef = useRef<{ x: number; y: number; editable: boolean; at: number } | null>(null);
  const downloadReady = useEffectEvent((download: PreviewStreamDownload) =>
    offerDownload(download, resolve),
  );
  const firstFrame = useEffectEvent(() => onFirstFrame?.());
  const [framesStalled, setFramesStalled] = useState(false);
  // A desktop's control is of no use before its first picture, so its status waits for one.
  const [desktopShown, setDesktopShown] = useState(false);
  const syncNoFrameTimer = useEffectEvent((paused: boolean) => {
    if (noFrameTimerRef.current !== null) clearTimeout(noFrameTimerRef.current);
    noFrameTimerRef.current = null;
    if (paused || !connectedRef.current || hasFrameRef.current) return;
    noFrameTimerRef.current = setTimeout(() => {
      noFrameTimerRef.current = null;
      setFramesStalled(true);
      onNoFrames?.();
    }, NO_FRAME_TIMEOUT_MS);
  });
  const viewportChanged = useEffectEvent((viewport: PreviewStreamViewport) =>
    onViewport?.(viewport),
  );
  const controlBarResized = useEffectEvent((height: number) => onControlBarHeight?.(height));
  const controlChanged = useEffectEvent((next: PreviewStreamControl | null) => onControl?.(next));
  const popupOpened = useEffectEvent((popupTabId: string) => onPopup?.(popupTabId));
  const ended = useEffectEvent((reason: "superseded" | "dropped") => onEnded?.(reason));
  // A ref, not state: a new cap goes to the open stream, since reconnecting drops control.
  // Bumping the generation reconnects with it when the stream cannot take it in place.
  const capRef = useRef<{ width: number; height: number } | null>(null);
  const [capGeneration, setCapGeneration] = useState(0);

  // Keep clearInput stable: a new identity reconnects the stream.
  const send = (input: PreviewStreamInput) => {
    // A desktop grants control before its first picture; nothing goes to a screen not shown yet.
    if (desktop && !hasFrameRef.current) return;
    clientRef.current?.send(input);
  };

  const clearInput = () => {
    if (inputFrameRef.current !== null) view.cancelAnimationFrame(inputFrameRef.current);
    inputFrameRef.current = null;
    pendingMoveRef.current = pendingWheelRef.current = null;
    mouseButtonsRef.current = 0;
    mouseClicksRef.current = { left: 1, middle: 1, right: 1, none: 1 };
    lastMousePointRef.current = null;
    lastClickRef.current = null;
    touchRef.current = probeRef.current = lastProbeRef.current = null;
    pressedKeysRef.current.clear();
    keySentRef.current = false;
    if (inputRef.current) inputRef.current.value = INPUT_SENTINEL;
    inputRef.current?.blur();
  };

  const flushInput = () => {
    if (inputFrameRef.current !== null) view.cancelAnimationFrame(inputFrameRef.current);
    inputFrameRef.current = null;
    const move = pendingMoveRef.current;
    const wheel = pendingWheelRef.current;
    pendingMoveRef.current = null;
    pendingWheelRef.current = null;
    if (move) send(move);
    if (wheel) send(wheel);
  };

  const releaseHeldKeys = () => {
    if (controlRef.current?.controller === "you" && desktop) {
      // A scroll still waiting for its frame would reach the host after it let go.
      if (inputFrameRef.current !== null) view.cancelAnimationFrame(inputFrameRef.current);
      inputFrameRef.current = null;
      pendingMoveRef.current = pendingWheelRef.current = null;
      // The host lets go of everything it still holds, such as a key whose release went to
      // another window. No release is made up for it: one for an Apple viewer's Option, whose
      // own was lost to a dead key, would be a tap of Alt.
      send({ type: "releaseControl" });
    } else if (controlRef.current?.controller === "you") {
      for (const { key, code, keyCode } of pressedKeysRef.current.values()) {
        send({ type: "key", action: "up", key, code, keyCode, modifiers: 0 });
      }
    }
    pressedKeysRef.current.clear();
  };

  const releaseHeldInput = () => {
    if (controlRef.current?.controller !== "you") return;
    let buttons = mouseButtonsRef.current;
    if (buttons !== 0) {
      flushInput();
      const point = lastMousePointRef.current ?? { x: 0, y: 0 };
      mouseButtonsRef.current = 0;
      for (const bit of [1, 2, 4]) {
        if (!(buttons & bit)) continue;
        buttons ^= bit;
        const button = pressedButtonOf(bit);
        send({
          type: "mouse",
          action: "up",
          x: point.x,
          y: point.y,
          button,
          buttons,
          clickCount: mouseClicksRef.current[button],
          modifiers: 0,
        });
      }
    }
    releaseHeldKeys();
  };

  const scheduleFlush = () => {
    if (inputFrameRef.current === null)
      inputFrameRef.current = view.requestAnimationFrame(flushInput);
  };

  const queueWheel = (point: PagePoint, deltaX: number, deltaY: number, modifiers: number) => {
    // A scroll with another key held is another scroll, such as a zoom, not more of this one.
    if (pendingWheelRef.current && pendingWheelRef.current.modifiers !== modifiers) flushInput();
    const pending = pendingWheelRef.current;
    pendingWheelRef.current = {
      type: "wheel",
      x: point.x,
      y: point.y,
      deltaX: (pending?.deltaX ?? 0) + deltaX,
      deltaY: (pending?.deltaY ?? 0) + deltaY,
      modifiers,
    };
    scheduleFlush();
  };

  const pagePoint = (clientX: number, clientY: number, clamp: boolean): PagePoint | null => {
    const canvas = canvasRef.current;
    const viewport = viewportRef.current;
    if (!canvas || !viewport || !hasFrameRef.current || controlRef.current?.controller !== "you")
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

  const countClick = (button: PreviewStreamMouseButton, x: number, y: number, time: number) => {
    const last = lastClickRef.current;
    const count =
      last &&
      last.button === button &&
      time - last.time < MULTI_CLICK_MS &&
      Math.hypot(x - last.x, y - last.y) < MULTI_CLICK_SLOP_PX
        ? last.count + 1
        : 1;
    lastClickRef.current = { button, time, x, y, count };
    return count;
  };

  const focusInput = () => inputRef.current?.focus({ preventScroll: true });
  const focusAuthUsername = useStableCallback((field: HTMLInputElement | null) => {
    if (field && document.activeElement === inputRef.current) {
      field.focus({ preventScroll: true });
    }
  });

  useImperativeHandle(
    ref,
    () => ({
      navigate: (url) => send({ type: "navigate", url }),
      history: (delta) => send({ type: "history", delta }),
      reload: (options) =>
        send({ type: "reload", ...(options?.ignoreCache ? { ignoreCache: true } : {}) }),
      stopLoading: () => send({ type: "stopLoading" }),
      viewport: (setting) => send({ type: "viewport", setting }),
      canvas: () => (!pdfUrl && hasFrameRef.current ? canvasRef.current : null),
      focusKeyboard: () => inputRef.current?.focus({ preventScroll: true }),
    }),
    [pdfUrl, send],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the canvas container's size, sends resizes to the stream and updates the frame cap
  useEffect(() => {
    const element = canvasRef.current?.parentElement;
    const view = element?.ownerDocument.defaultView;
    if (!element || !view) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let capTimer: ReturnType<typeof setTimeout> | null = null;
    const updateCap = () => {
      capTimer = null;
      const size = sizeRef.current;
      if (!size) return;
      const ratio = readPixelRatio(view);
      const width = Math.max(1, Math.round(size.width * ratio));
      const height = Math.max(1, Math.round(size.height * ratio));
      const current = capRef.current;
      const nextWidth =
        current === null || width > current.width || width <= current.width * CAP_SHRINK_HYSTERESIS
          ? width
          : current.width;
      const nextHeight =
        current === null ||
        height > current.height ||
        height <= current.height * CAP_SHRINK_HYSTERESIS
          ? height
          : current.height;
      if (current?.width === nextWidth && current.height === nextHeight) return;
      capRef.current = { width: nextWidth, height: nextHeight };
      if (!clientRef.current?.setFrameCap(nextWidth, nextHeight)) {
        setCapGeneration((generation) => generation + 1);
      }
    };
    const measure = () => {
      timer = null;
      const rect = element.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return;
      const size = { width: Math.round(rect.width), height: Math.round(rect.height) };
      const previous = sizeRef.current;
      if (previous?.width === size.width && previous.height === size.height) return;
      sizeRef.current = size;
      if (followSize) clientRef.current?.send({ type: "resize", ...size });
      // Updating the cap restarts the screencast; wait until resizing settles.
      if (capTimer !== null) clearTimeout(capTimer);
      capTimer = setTimeout(updateCap, previous === null ? 0 : RESIZE_THROTTLE_MS * 2);
    };
    const stopObserving = observeResize(element, () => {
      if (timer !== null) return;
      timer = setTimeout(measure, sizeRef.current === null ? 0 : RESIZE_THROTTLE_MS);
    });
    const stopObservingRatio = observePixelRatio(view, () => {
      if (capTimer !== null) clearTimeout(capTimer);
      updateCap();
    });
    return () => {
      stopObserving();
      stopObservingRatio();
      if (timer !== null) clearTimeout(timer);
      if (capTimer !== null) clearTimeout(capTimer);
    };
  }, [followSize]);

  // The bar has no button until the stream reports control, so its height before that is not final.
  const measuresControlBar = onControlBarHeight !== undefined && control !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the control bar's rendered height for an owner that sizes itself around the page
  useEffect(() => {
    const bar = controlBarRef.current;
    if (!bar || !measuresControlBar) return;
    return observeResize(bar, () => controlBarResized(bar.getBoundingClientRect().height));
  }, [measuresControlBar]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the preview stream client and paints its frames onto the canvas while visible
  useEffect(() => {
    const canvas = canvasRef.current;
    const cap = capRef.current;
    if (
      !visible ||
      accessDenied ||
      hostSetup ||
      unavailable !== null ||
      !access ||
      capGeneration === 0 ||
      !cap ||
      !canvas
    )
      return;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const painter = createPreviewFramePainter(canvas, () => {
      if (hasFrameRef.current) return;
      hasFrameRef.current = true;
      if (desktop) setDesktopShown(true);
      syncNoFrameTimer(true);
      setFramesStalled(false);
      firstFrame();
    });
    const size = { maxWidth: cap.width, maxHeight: cap.height, paused: view.document.hidden };
    const client = createPreviewStreamClient(
      tabId === undefined
        ? { access, desktop: true, optionKey: isMacPlatform(view.navigator.platform), ...size }
        : { access, threadId, tabId, ...size },
      {
        onFrame: (jpeg) => {
          unauthorizedRef.current = 0;
          painter.paint(jpeg);
        },
        onProbe: (result) => {
          if (controlRef.current?.controller !== "you") return;
          lastProbeRef.current = { ...result, at: performance.now() };
          const probe = probeRef.current;
          if (!probe || probe.x !== result.x || probe.y !== result.y) return;
          probe.editable = result.editable;
          probe.answered = true;
          if (!probe.tapped) return;
          probeRef.current = null;
          if (result.editable) inputRef.current?.focus({ preventScroll: true });
          else inputRef.current?.blur();
        },
        onPointer: (pointer) => {
          const placed = placeAgentCursor(pointer, canvasRef.current, viewportRef.current);
          if (placed) setAgentCursor(placed);
        },
        onClipboard: (text) => void copyPageText(text),
        onDownload: (download) => downloadReady(download),
        onPopup: popupOpened,
        onFileChooser: setFileChooser,
        onSelectMenu: setSelectMenu,
        onViewport: (viewport) => {
          viewportRef.current = viewport;
          viewportChanged(viewport);
        },
        onControl: (next) => {
          const previous = controlRef.current;
          controlRef.current = next;
          setControl(next);
          controlChanged(next);
          const instanceId = next.dialog?.dialogId ?? next.dialog?.authChallengeId;
          const nextDialogIdentity: DialogIdentity | null =
            next.dialog && instanceId && tabId !== undefined
              ? {
                  environmentId,
                  threadId,
                  tabId,
                  dialogId: instanceId,
                }
              : null;
          const sameDialog =
            next.dialog === null
              ? dialogIdentityRef.current === null && (previous?.dialog ?? null) === null
              : nextDialogIdentity !== null
                ? sameDialogIdentity(dialogIdentityRef.current, nextDialogIdentity)
                : sameUnidentifiedDialog(previous?.dialog ?? null, next.dialog);
          if (!sameDialog) {
            dialogIdentityRef.current = nextDialogIdentity;
            setPromptText(next.dialog?.defaultValue ?? "");
            setPassword("");
          }
          if (next.controller !== "you") {
            setSelectMenu(null);
            clearInput();
          } else if (previous?.controller !== "you") {
            const size = sizeRef.current;
            if (followSize && size) client.send({ type: "resize", ...size });
          }
        },
        onConnectedChange: (connected) => {
          connectedRef.current = connected;
          if (connected) {
            syncNoFrameTimer(view.document.hidden);
            return;
          }
          syncNoFrameTimer(true);
          setFileChooser(null);
          controlRef.current = null;
          setControl(null);
          controlChanged(null);
          clearInput();
        },
        onHostSetup: setHostSetup,
        onUnavailable: setUnavailable,
        onEnded: ended,
        onUnauthorized: () => {
          const refusals = ++unauthorizedRef.current;
          if (refusals >= MAX_UNAUTHORIZED_REFUSALS) {
            inputRef.current?.blur();
            setAccessDenied(true);
            return;
          }
          refreshTimer = setTimeout(
            () => refreshPreviewStreamAccess(environmentId, desktop),
            refusals === 1 ? 0 : 1_000 * 2 ** (refusals - 1),
          );
        },
      },
    );
    clientRef.current = client;
    return () => {
      painter.stop();
      connectedRef.current = false;
      syncNoFrameTimer(true);
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      client.stop();
      if (clientRef.current === client) clientRef.current = null;
      controlRef.current = null;
      setControl(null);
      controlChanged(null);
      clearInput();
      // A desktop's next session starts over: this one's picture must not show, or be pointed
      // at, while the new one has yet to send its own.
      if (desktop) {
        hasFrameRef.current = false;
        setDesktopShown(false);
        viewportRef.current = null;
        canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
      }
    };
  }, [
    access,
    accessDenied,
    capGeneration,
    clearInput,
    desktop,
    environmentId,
    followSize,
    hostSetup,
    tabId,
    threadId,
    unavailable,
    view,
    visible,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pauses frame streaming while the document is hidden without detaching viewer presence
  useEffect(() => {
    if (documentHidden) {
      releaseHeldInput();
      clearInput();
    }
    clientRef.current?.setPaused(documentHidden);
    syncNoFrameTimer(documentHidden);
  }, [clearInput, documentHidden, releaseHeldInput]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers a non-passive wheel listener on the canvas so it can stop the panel scrolling
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // Registered natively: React's wheel listener is passive and cannot stop the panel scrolling.
    const onWheel = (event: WheelEvent) => {
      const point = pagePoint(event.clientX, event.clientY, false);
      if (!point) return;
      event.preventDefault();
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? WHEEL_LINE_PX
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? (viewportRef.current?.height ?? 0)
            : 1;
      queueWheel(point, event.deltaX * unit, event.deltaY * unit, previewStreamModifiers(event));
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [pagePoint, queueWheel]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the pending input animation frame when the component unmounts
  useEffect(
    () => () => {
      if (inputFrameRef.current !== null) view.cancelAnimationFrame(inputFrameRef.current);
    },
    [view],
  );

  const handlePointer = (event: PointerEvent<HTMLCanvasElement>) => {
    if (controlRef.current?.controller !== "you") return;
    // Thumb buttons drive this tab's history in handleMouseUp, never the page.
    if (historyDeltaOf(event.button) !== null) return;
    const { type, pointerId, clientX, clientY } = event;
    const cancelled = type === "pointercancel";
    const touch = touchRef.current;
    if (cancelled && touch?.pointerId === pointerId) {
      touchRef.current = probeRef.current = null;
      return;
    }
    if (event.pointerType === "touch" && !cancelled) {
      const point = pagePoint(clientX, clientY, type === "pointermove");
      if (type === "pointerdown") {
        if (!event.isPrimary) return;
        touchRef.current = {
          pointerId,
          startX: clientX,
          startY: clientY,
          lastX: clientX,
          lastY: clientY,
          startedInPage: point !== null,
          panning: false,
        };
        const last = lastProbeRef.current;
        const reusable =
          point &&
          last &&
          performance.now() - last.at < PROBE_REUSE_MS &&
          Math.hypot(point.x - last.x, point.y - last.y) < PROBE_REUSE_PX;
        probeRef.current = point
          ? {
              x: point.x,
              y: point.y,
              editable: reusable ? last.editable : null,
              answered: false,
              tapped: false,
            }
          : null;
        // A desktop has no page to ask which element a tap lands on.
        if (point && !desktop) send({ type: "probe", x: point.x, y: point.y });
        return;
      }
      if (!touch || touch.pointerId !== pointerId) return;
      const moved = Math.hypot(clientX - touch.startX, clientY - touch.startY) >= TAP_SLOP_PX;
      if (type === "pointermove") {
        if (!touch.panning && !moved) return;
        touch.panning = true;
        if (point)
          queueWheel(
            point,
            (touch.lastX - clientX) * point.scale,
            (touch.lastY - clientY) * point.scale,
            desktop ? previewStreamModifiers(event) : 0,
          );
        touch.lastX = clientX;
        touch.lastY = clientY;
        return;
      }
      touchRef.current = null;
      const probe = probeRef.current;
      // A release can land past the slop with no pointermove before it.
      if (touch.panning || moved || !touch.startedInPage) {
        probeRef.current = null;
        return;
      }
      if (!point) return;
      // iOS requires focus during the tap; late probe replies only raise Android's keyboard.
      if (probe?.editable === true) focusInput();
      else if (probe?.editable === false) inputRef.current?.blur();
      if (probe && !probe.answered) probe.tapped = true;
      else probeRef.current = null;
      flushInput();
      const clickCount = countClick("left", clientX, clientY, event.timeStamp);
      // A page's tap is plain. A desktop holds no key that is not reported with the click.
      const at = { x: point.x, y: point.y, modifiers: desktop ? previewStreamModifiers(event) : 0 };
      send({ type: "mouse", action: "move", ...at, button: "none", buttons: 0, clickCount: 0 });
      send({ type: "mouse", action: "down", ...at, button: "left", buttons: 1, clickCount });
      send({ type: "mouse", action: "up", ...at, button: "left", buttons: 0, clickCount });
      return;
    }
    const previous = mouseButtonsRef.current;
    if ((cancelled || type === "pointerup") && previous === 0) return;
    if (cancelled || type === "pointerup")
      mouseButtonsRef.current = cancelled ? 0 : event.buttons & 7;
    const point = pagePoint(
      clientX,
      clientY,
      type !== "pointerdown" &&
        (cancelled || type === "pointerup" || previous !== 0 || event.buttons !== 0),
    );
    if (!point) return;
    lastMousePointRef.current = { x: point.x, y: point.y };
    const at = { x: point.x, y: point.y, modifiers: previewStreamModifiers(event) };
    const mouse = (action: "down" | "up", button: PreviewStreamMouseButton, buttons: number) => {
      if (action === "down")
        mouseClicksRef.current[button] = countClick(button, clientX, clientY, event.timeStamp);
      send({
        type: "mouse",
        action,
        ...at,
        button,
        buttons,
        clickCount: mouseClicksRef.current[button],
      });
    };
    if (type === "pointerdown") {
      focusInput();
      event.currentTarget.setPointerCapture(pointerId);
      flushInput();
      mouseButtonsRef.current = event.buttons & 7;
      mouse("down", buttonOf(event.button), event.buttons);
    } else if (type === "pointerup") {
      flushInput();
      mouse("up", buttonOf(event.button), event.buttons);
    } else {
      // Chords arrive as pointermove. Cancellation releases every held button.
      const next = cancelled ? 0 : event.buttons & 7;
      const changed = previous ^ next;
      if (previous !== 0 && changed !== 0) {
        flushInput();
        let buttons = previous;
        for (const bit of [1, 2, 4]) {
          if (!(changed & bit)) continue;
          buttons ^= bit;
          mouse(next & bit ? "down" : "up", pressedButtonOf(bit), buttons);
        }
        mouseButtonsRef.current = next;
      }
      if (cancelled) return;
      pendingMoveRef.current = {
        type: "mouse",
        action: "move",
        ...at,
        button: pressedButtonOf(event.buttons),
        buttons: event.buttons,
        clickCount: 0,
      };
      scheduleFlush();
    }
  };

  // Chromium runs a thumb button's back/forward on mouseup in this document, which
  // would move the app's router. Cancel it and send the press to the preview, as
  // the toolbar does.
  const handleMouseUp = (event: MouseEvent<HTMLDivElement>) => {
    const delta = historyDeltaOf(event.button);
    if (delta === null) return;
    event.preventDefault();
    if (!desktop) send({ type: "history", delta });
  };

  const resetInput = (textarea: HTMLTextAreaElement) => {
    keySentRef.current = false;
    textarea.value = INPUT_SENTINEL;
    textarea.setSelectionRange(INPUT_SENTINEL.length, INPUT_SENTINEL.length);
  };

  const sendKeyPress = (
    key: typeof BACKSPACE | typeof DELETE | typeof COPY | typeof CUT,
    modifiers = 0,
  ) => {
    send({ type: "key", action: "down", ...key, modifiers });
    send({ type: "key", action: "up", ...key, modifiers });
  };

  // Edit menu Copy and Cut fire no key, so send the shortcut the server copies on.
  const handleClipboard = (key: typeof COPY | typeof CUT, event: ClipboardEvent) => {
    // Keep the sentinel off the clipboard.
    event.preventDefault();
    // A desktop holds no Control key for this bare tap, so it would type the letter over the
    // selection. Its copies stay on its own clipboard anyway; real key presses still reach it.
    if (desktop || controlRef.current?.controller !== "you") return;
    sendKeyPress(key, CTRL);
  };

  const handleKey = (action: "down" | "up", event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (controlRef.current?.controller !== "you") return;
    if (desktop && !hasFrameRef.current) return;
    keySentRef.current = false;
    if (
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      event.key === "Process" ||
      event.key === "Unidentified"
    ) {
      return;
    }
    if (event.key === "Escape" && event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      if (action === "down") event.currentTarget.blur();
      return;
    }
    const shortcut = event.ctrlKey || event.metaKey;
    // A page is pasted into from this device's clipboard, by the paste event these keys fire.
    // A desktop gets the keys instead and pastes its own, so nothing copied here leaks to it.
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
    const keyId = event.code || event.key;
    if (keyId) {
      if (action === "down") {
        pressedKeysRef.current.set(keyId, {
          key: event.key,
          code: event.code,
          keyCode: event.keyCode,
        });
      } else {
        pressedKeysRef.current.delete(keyId);
      }
    }
    // A scroll or a move still waiting for its frame came first.
    flushInput();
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
    keySentRef.current =
      action === "down" &&
      !shortcut &&
      (text !== undefined || event.key === "Backspace" || event.key === "Delete");
    // The key copies or cuts in the page, so stop the browser's own copy or cut repeating it.
    const copiesOrCuts =
      event.ctrlKey !== event.metaKey &&
      !event.altKey &&
      !event.shiftKey &&
      ["c", "x"].includes(event.key.toLowerCase());
    // The app skips its own shortcuts for a cancelled key, so leave a bound one alone.
    if (
      copiesOrCuts ||
      (previewStreamShortcutEditsInput(event) && !hasCommandForKeyDown(event.nativeEvent))
    ) {
      event.preventDefault();
    }
    // A page's shortcut may also run here; a desktop's must not, or Ctrl+S saves this app too.
    if (shortcut && !desktop) return;
    event.preventDefault();
    event.stopPropagation();
  };

  const handleInput = (event: FormEvent<HTMLTextAreaElement>) => {
    const native = event.nativeEvent;
    if (native instanceof InputEvent && native.isComposing) return;
    const textarea = event.currentTarget;
    const inputType = native instanceof InputEvent ? native.inputType : "";
    if (keySentRef.current) keySentRef.current = false;
    else if (inputType === "deleteContentBackward") sendKeyPress(BACKSPACE);
    else if (inputType === "deleteContentForward") sendKeyPress(DELETE);
    else {
      const text = textarea.value.replace(/^\u200b/, "");
      if (text) send({ type: "text", text });
    }
    resetInput(textarea);
  };

  return (
    <div
      className={cn("relative flex flex-col overflow-hidden", className)}
      data-server-browser-surface={tabId ?? "desktop"}
      onMouseUp={handleMouseUp}
    >
      <div
        ref={controlBarRef}
        className={cn(
          "visible relative z-20 flex shrink-0 items-center justify-between gap-2 border-border bg-background px-2 py-1",
          controlPosition === "bottom" ? "order-last border-t" : "border-b",
        )}
      >
        <span role="status" className="text-xs text-muted-foreground">
          {previewStreamControlLabel(desktop && !desktopShown ? null : control, resolve)}
        </span>
        {controlAction !== undefined ? (
          controlAction
        ) : control?.canOperate ? (
          <Button
            variant="outline"
            size="xs"
            disabled={control.controller === "another-viewer"}
            onClick={() =>
              send({ type: control.controller === "you" ? "releaseControl" : "takeControl" })
            }
          >
            {control.controller === "you" ? <T>Release control</T> : <T>Take control</T>}
          </Button>
        ) : null}
      </div>
      <div className="relative min-h-0 flex-1">
        {pdfUrl ? (
          <embed
            src={pdfUrl}
            type="application/pdf"
            title={gt`PDF document`}
            className="absolute inset-0 z-10 size-full border-0"
          />
        ) : null}
        <canvas
          ref={canvasRef}
          className="block size-full touch-none object-contain"
          onPointerDown={handlePointer}
          onPointerMove={handlePointer}
          onPointerUp={handlePointer}
          onPointerCancel={handlePointer}
          onMouseDown={(event) => event.preventDefault()}
          onContextMenu={(event) => event.preventDefault()}
        />
        {!pdfUrl && agentCursor && control?.controller !== "you" ? (
          <AgentCursorMark
            {...agentCursor}
            controller={control?.controller === "agent" ? "agent" : "none"}
          />
        ) : null}
        {/* Pin top-left to avoid focus scrolling; 16px prevents iOS focus zoom. */}
        <textarea
          ref={inputRef}
          aria-label={desktop ? gt`Remote desktop` : gt`Browser page`}
          aria-description={
            desktop
              ? gt`Press Shift+Escape to leave the remote desktop.`
              : gt`Press Shift+Escape to leave the browser page.`
          }
          // Capture-phase app shortcuts such as Mod+S stand down, so the desktop gets the key.
          data-keybinding-capture={desktop ? "" : undefined}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          disabled={pdfUrl !== null || control?.controller !== "you"}
          defaultValue={INPUT_SENTINEL}
          onFocus={(event) => resetInput(event.currentTarget)}
          onBlur={releaseHeldKeys}
          className="sr-only top-0 left-0 text-base"
          onKeyDown={(event) => handleKey("down", event)}
          onKeyUp={(event) => handleKey("up", event)}
          onInput={handleInput}
          onCompositionEnd={(event) => {
            const text = event.data.replace(/^\u200b/, "");
            if (text) send({ type: "text", text });
            resetInput(event.currentTarget);
          }}
          onCopy={(event) => handleClipboard(COPY, event)}
          onCut={(event) => handleClipboard(CUT, event)}
          onPaste={(event) => {
            event.preventDefault();
            // Reached from the Edit menu too, which no key handler stops.
            if (desktop) return;
            const text = event.clipboardData.getData("text/plain");
            if (text) send({ type: "text", text });
          }}
        />
        {selectMenu && control?.controller === "you" ? (
          <Menu open modal={false} onOpenChange={(open) => !open && setSelectMenu(null)}>
            <MenuPopup
              anchor={() => selectMenuAnchor(selectMenu, canvasRef.current, viewportRef.current)}
              align="start"
              sideOffset={0}
              finalFocus={inputRef}
              aria-label={gt`Page select options`}
            >
              <MenuRadioGroup
                value={selectMenu.selectedIndex}
                onValueChange={(index: number) => {
                  setSelectMenu(null);
                  send({ type: "selectMenu", id: selectMenu.id, index });
                }}
              >
                {selectMenu.options
                  .map((option, index) => ({ ...option, index }))
                  .map((option) => (
                    <MenuRadioItem
                      key={option.index}
                      value={option.index}
                      disabled={option.disabled}
                      closeOnClick
                    >
                      {option.label}
                    </MenuRadioItem>
                  ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        ) : null}
        {visible && framesStalled && !pdfUrl && control?.dialog?.type !== "auth" ? (
          <div className="absolute inset-0 flex items-center justify-center bg-background p-4 text-center">
            <p role="alert" className="max-w-sm text-sm text-muted-foreground">
              {desktop ? (
                <T>This machine's desktop is not sending a picture. Disconnect and try again.</T>
              ) : (
                <T>
                  The server's browser loaded this page but is not drawing it. Try reloading, or
                  open the page in a browser on this computer.
                </T>
              )}
            </p>
          </div>
        ) : null}
        {fileChooser && control?.controller === "you" ? (
          <div
            className="absolute inset-x-2 top-2 z-10 flex flex-col gap-2 rounded-lg border border-border bg-background p-3 shadow-lg"
            role="dialog"
            aria-label={gt`Choose files for the page`}
          >
            <p className="text-sm">
              {fileChooser.multiple ? (
                <T>The page asks for files.</T>
              ) : (
                <T>The page asks for a file.</T>
              )}
            </p>
            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              multiple={fileChooser.multiple}
              accept={fileChooser.accept}
              onChange={(event) => {
                const files = [...(event.currentTarget.files ?? [])];
                event.currentTarget.value = "";
                if (files.length > 0) answerFileChooser(files);
              }}
            />
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={fileChooserBusy}
                onClick={() => answerFileChooser([])}
              >
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                disabled={fileChooserBusy}
                onClick={() => fileInputRef.current?.click()}
              >
                {fileChooser.multiple ? <T>Choose files</T> : <T>Choose file</T>}
              </Button>
            </div>
          </div>
        ) : null}
        {control?.dialog ? (
          <div
            className="absolute inset-x-2 top-2 z-10 flex flex-col gap-2 rounded-lg border border-border bg-background p-3 shadow-lg"
            role="dialog"
            aria-label={gt`Browser dialog`}
          >
            <p className="break-words text-sm">{control.dialog.message}</p>
            {control.controller === "you" ? (
              <>
                {control.dialog.type === "prompt" ? (
                  <Input
                    aria-label={gt`Dialog response`}
                    value={promptText}
                    onChange={(event) => setPromptText(event.target.value)}
                  />
                ) : null}
                {control.dialog.type === "auth" ? (
                  <>
                    <Input
                      key={control.dialog.authChallengeId}
                      ref={focusAuthUsername}
                      aria-label={gt`Username`}
                      placeholder={gt`Username`}
                      autoComplete="off"
                      value={promptText}
                      onChange={(event) => setPromptText(event.target.value)}
                    />
                    <Input
                      aria-label={gt`Password`}
                      placeholder={gt`Password`}
                      type="password"
                      autoComplete="off"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                    />
                  </>
                ) : null}
                <div className="flex justify-end gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      send({
                        type: "dialog",
                        dialogId: control.dialog?.dialogId,
                        accept: false,
                        authChallengeId: control.dialog?.authChallengeId,
                      })
                    }
                  >
                    <T>Dismiss</T>
                  </Button>
                  <Button
                    size="sm"
                    onClick={() =>
                      send({
                        type: "dialog",
                        dialogId: control.dialog?.dialogId,
                        accept: true,
                        ...(control.dialog?.type === "prompt" ? { promptText } : {}),
                        ...(control.dialog?.type === "auth"
                          ? {
                              authChallengeId: control.dialog.authChallengeId,
                              username: promptText,
                              password,
                            }
                          : {}),
                      })
                    }
                  >
                    <T>Accept</T>
                  </Button>
                </div>
              </>
            ) : (
              <p className="text-xs text-muted-foreground">
                <T>Take control to respond.</T>
              </p>
            )}
          </div>
        ) : null}
      </div>
      {visible && hostSetup ? (
        <div className="visible absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-background p-4 text-center">
          <p role="alert" className="max-w-sm text-sm text-muted-foreground">
            {previewStreamHostSetupMessage(hostSetup, resolve)}
          </p>
          <CommandBlock command={hostSetup.command} className="w-full max-w-md text-left" />
          <Button variant="outline" size="sm" onClick={() => setHostSetup(null)}>
            <T>Try again</T>
          </Button>
        </div>
      ) : null}
      {visible && unavailable !== null ? (
        <div className="visible absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-background p-4 text-center">
          <p role="alert" className="max-w-sm text-sm text-muted-foreground">
            {unavailable}
          </p>
          <Button variant="outline" size="sm" onClick={() => setUnavailable(null)}>
            <T>Try again</T>
          </Button>
        </div>
      ) : null}
      {visible && accessDenied ? (
        // The page can be invisible beneath an empty or unreachable state; reconnect must remain reachable.
        <div className="visible absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-background p-3 text-center">
          <p role="alert" className="text-xs text-muted-foreground">
            {desktop ? (
              <T>Desktop connection was refused.</T>
            ) : (
              <T>Browser connection was refused.</T>
            )}
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              unauthorizedRef.current = 0;
              setAccessDenied(false);
              refreshPreviewStreamAccess(environmentId, desktop);
            }}
          >
            <T>Reconnect</T>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function selectMenuAnchor(
  menu: PreviewStreamSelectMenu,
  canvas: HTMLCanvasElement | null,
  viewport: PreviewStreamViewport | null,
) {
  if (!canvas || !viewport || canvas.width < 1 || canvas.height < 1) return null;
  return {
    getBoundingClientRect: () => {
      const rect = canvas.getBoundingClientRect();
      const fit = Math.min(rect.width / canvas.width, rect.height / canvas.height);
      const scaleX = (canvas.width * fit) / viewport.width;
      const scaleY = (canvas.height * fit) / viewport.height;
      return DOMRect.fromRect({
        x: rect.left + (rect.width - canvas.width * fit) / 2 + menu.x * scaleX,
        y: rect.top + (rect.height - canvas.height * fit) / 2 + menu.y * scaleY,
        width: menu.width * scaleX,
        height: menu.height * scaleY,
      });
    },
  };
}

interface AgentCursorPlacement {
  readonly phase: PreviewStreamPointer["phase"];
  readonly sequence: number;
  readonly left: number;
  readonly top: number;
}

function placeAgentCursor(
  pointer: PreviewStreamPointer,
  canvas: HTMLCanvasElement | null,
  viewport: PreviewStreamViewport | null,
): AgentCursorPlacement | null {
  if (!canvas || !viewport || canvas.width < 1 || canvas.height < 1) return null;
  const box = { width: canvas.clientWidth, height: canvas.clientHeight };
  const fit = Math.min(box.width / canvas.width, box.height / canvas.height);
  const width = canvas.width * fit;
  const height = canvas.height * fit;
  return {
    phase: pointer.phase,
    sequence: pointer.sequence,
    left: (box.width - width) / 2 + (pointer.x * width) / viewport.width,
    top: (box.height - height) / 2 + (pointer.y * height) / viewport.height,
  };
}
