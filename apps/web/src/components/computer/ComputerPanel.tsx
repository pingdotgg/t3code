import {
  connectSurfaceMediaStream,
  openSurfaceMediaInputChannel,
  type SurfaceMediaInputChannel,
} from "@t3tools/client-runtime/surface/surfaceMediaStream";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  formatCleanAppName,
  type PreviewAnnotationPayload,
  type ScopedThreadRef,
  type SurfaceMediaConfig,
  type SurfaceMediaStatus,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ActivityIcon,
  AlertTriangleIcon,
  CrosshairIcon,
  HandIcon,
  MonitorIcon,
  PlayIcon,
  SendHorizontalIcon,
  SettingsIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
  type WheelEvent,
} from "react";
import { isMacPlatform } from "@t3tools/shared/keybindings";

import { readComposerImageBytes } from "~/components/chat/composerAttachmentFiles";
import { type ComposerImageAttachment, useComposerDraftStore } from "~/composerDraftStore";
import { randomUUID } from "~/lib/utils";
import { computerEnvironment, useComputerSnapshot } from "~/state/computer";
import { useEnvironmentScope } from "~/state/session";
import {
  buildSurfaceMediaInputUrl,
  buildSurfaceMediaStreamUrl,
  clearSurfaceAuthRetryTimer,
  createSurfaceAuthRetryState,
  drawSurfaceFrameToCanvas,
  scheduleSurfaceAuthRefresh,
  useDocumentVisible,
  useSurfaceMediaAccess,
} from "~/state/surfaceMedia";
import { useAtomCommand } from "~/state/use-atom-command";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";

const COMPUTER_STREAM_ID = "computer:local";
const POINTER_MOVE_THROTTLE_MS = 16;
const TEXT_COALESCE_MS = 24;

const MODIFIER_ONLY_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Dead"]);

const sameMediaStatus = (a: SurfaceMediaStatus | null, b: SurfaceMediaStatus): boolean =>
  a !== null &&
  a.state === b.state &&
  a.detail === b.detail &&
  a.activeApp === b.activeApp &&
  a.activeWindowTitle === b.activeWindowTitle;

interface AnnotationBox {
  readonly xPct: number;
  readonly yPct: number;
  readonly wPct: number;
  readonly hPct: number;
  readonly logicalX: number;
  readonly logicalY: number;
  readonly logicalW: number;
  readonly logicalH: number;
}

export function ComputerPanel({
  environmentId,
  threadRef,
  visible,
  onSendAnnotation,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly visible: boolean;
  readonly onSendAnnotation?: (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => void;
}) {
  const gt = useGT();
  const snapshot = useComputerSnapshot(environmentId);
  const mediaAccess = useSurfaceMediaAccess(environmentId, { retry: visible });
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const docVisible = useDocumentVisible();

  const controlComputer = useAtomCommand(computerEnvironment.control, { reportFailure: false });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const inputChannelRef = useRef<SurfaceMediaInputChannel | null>(null);
  const pendingWheelRef = useRef<{ x: number; y: number; deltaX: number; deltaY: number } | null>(
    null,
  );
  const wheelRafRef = useRef<number | null>(null);
  const pendingTextRef = useRef("");
  const textFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const optimisticControlRef = useRef(false);
  const lastFrameEnvRef = useRef<EnvironmentId | null>(null);
  const pointerHeldButtonRef = useRef<"left" | "right" | "middle" | null>(null);
  const lastDragMoveAtRef = useRef(0);
  const streamAuthRetryRef = useRef(createSurfaceAuthRetryState());
  const inputAuthRetryRef = useRef(createSurfaceAuthRetryState());
  const [mediaConfigEntry, setMediaConfigEntry] = useState<{
    readonly envId: EnvironmentId;
    readonly value: SurfaceMediaConfig;
  } | null>(null);
  const [mediaStatusEntry, setMediaStatusEntry] = useState<{
    readonly envId: EnvironmentId;
    readonly value: SurfaceMediaStatus;
  } | null>(null);
  const [frameEnvId, setFrameEnvId] = useState<EnvironmentId | null>(null);
  const [showJournal, setShowJournal] = useState(false);
  const [busyControl, setBusyControl] = useState(false);
  const [annotating, setAnnotating] = useState(false);
  const [dragOrigin, setDragOrigin] = useState<{
    readonly xPct: number;
    readonly yPct: number;
    readonly logicalX: number;
    readonly logicalY: number;
  } | null>(null);
  const [annotationBox, setAnnotationBox] = useState<AnnotationBox | null>(null);
  const [annotationNote, setAnnotationNote] = useState("");
  const [attachingAnnotation, setAttachingAnnotation] = useState(false);

  const mediaConfig = mediaConfigEntry?.envId === environmentId ? mediaConfigEntry.value : null;
  const mediaStatus = mediaStatusEntry?.envId === environmentId ? mediaStatusEntry.value : null;
  const hasFrame = frameEnvId === environmentId;

  const enabled = snapshot?.enabled === true;
  const host = snapshot?.host;
  const control = snapshot?.control;
  const hasPendingApproval = (snapshot?.pendingApprovals.length ?? 0) > 0;
  const journal = snapshot?.recentJournal ?? [];
  const openWindows = snapshot?.windows ?? [];
  const hasActiveTarget = Boolean(control?.activeApp || control?.activeWindowId);
  const isPausedOrHuman = control?.controller === "you" || control?.pausedByHandoff === true;
  const isIdle =
    control?.controller === "unclaimed" &&
    !control?.pausedByHandoff &&
    !hasPendingApproval &&
    !hasActiveTarget;

  // Connect to dedicated binary `/api/surface-media/stream` ONLY when visible and an app is actively targeted.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes the browser fetch stream and canvas sink with visibility, active target, and auth access.
  useEffect(() => {
    if (!visible || !docVisible || !enabled || !hasActiveTarget || !mediaAccess) {
      return;
    }
    if (streamAuthRetryRef.current.key !== environmentId) {
      streamAuthRetryRef.current.key = environmentId;
      streamAuthRetryRef.current.count = 0;
    }
    const streamUrl = buildSurfaceMediaStreamUrl(mediaAccess, COMPUTER_STREAM_ID);
    const disconnect = connectSurfaceMediaStream(
      streamUrl,
      {
        onConfig: (config) => {
          streamAuthRetryRef.current.count = 0;
          setMediaConfigEntry({ envId: environmentId, value: config });
        },
        onFrame: (frame) => {
          streamAuthRetryRef.current.count = 0;
          if (drawSurfaceFrameToCanvas(canvasRef.current, ctxRef, frame)) {
            if (lastFrameEnvRef.current !== environmentId) {
              lastFrameEnvRef.current = environmentId;
              setFrameEnvId(environmentId);
            }
          }
        },
        onStatus: (status) => {
          setMediaStatusEntry((prev) =>
            prev?.envId === environmentId && sameMediaStatus(prev.value, status)
              ? prev
              : { envId: environmentId, value: status },
          );
        },
        onEnd: (detail) => {
          if (lastFrameEnvRef.current === environmentId) lastFrameEnvRef.current = null;
          setFrameEnvId((prev) => (prev === environmentId ? null : prev));
          setMediaStatusEntry({
            envId: environmentId,
            value: { state: "unavailable", detail },
          });
        },
        onUnauthorized: () => scheduleSurfaceAuthRefresh(streamAuthRetryRef.current, environmentId),
        onError: (err) => {
          if (lastFrameEnvRef.current === environmentId) lastFrameEnvRef.current = null;
          setFrameEnvId((prev) => (prev === environmentId ? null : prev));
          setMediaStatusEntry({
            envId: environmentId,
            value: { state: "unavailable", detail: err.message },
          });
        },
      },
      { credentials: mediaAccess.credentials ? "include" : "omit" },
    );
    return () => {
      clearSurfaceAuthRetryTimer(streamAuthRetryRef.current);
      disconnect();
      if (lastFrameEnvRef.current === environmentId) lastFrameEnvRef.current = null;
      setFrameEnvId((prev) => (prev === environmentId ? null : prev));
    };
  }, [docVisible, enabled, environmentId, hasActiveTarget, mediaAccess, visible]);

  // Keep the interactive input WebSocket warm whenever an active app is visible so clicking
  // "Take control" or clicking directly on the canvas delivers input with zero dropped events.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes the dedicated human-takeover WebSocket with viewer visibility and active target.
  useEffect(() => {
    if (!visible || !docVisible || !enabled || !canOperate || !hasActiveTarget || !mediaAccess) {
      inputChannelRef.current?.close();
      inputChannelRef.current = null;
      return;
    }
    if (inputAuthRetryRef.current.key !== environmentId) {
      inputAuthRetryRef.current.key = environmentId;
      inputAuthRetryRef.current.count = 0;
    }
    const wsUrl = buildSurfaceMediaInputUrl(mediaAccess, COMPUTER_STREAM_ID);
    const channel = openSurfaceMediaInputChannel(wsUrl, {
      onUnauthorized: () => scheduleSurfaceAuthRefresh(inputAuthRetryRef.current, environmentId),
    });
    inputChannelRef.current = channel;
    return () => {
      clearSurfaceAuthRetryTimer(inputAuthRetryRef.current);
      if (wheelRafRef.current !== null) {
        cancelAnimationFrame(wheelRafRef.current);
        wheelRafRef.current = null;
      }
      if (textFlushTimerRef.current !== null) {
        clearTimeout(textFlushTimerRef.current);
        textFlushTimerRef.current = null;
      }
      pendingTextRef.current = "";
      pendingWheelRef.current = null;
      pointerHeldButtonRef.current = null;
      optimisticControlRef.current = false;
      channel.close();
      if (inputChannelRef.current === channel) {
        inputChannelRef.current = null;
      }
    };
  }, [canOperate, docVisible, enabled, environmentId, hasActiveTarget, mediaAccess, visible]);

  const mapCanvasCoords = (event: MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const logicalWidth = mediaConfig?.logicalWidth ?? mediaConfig?.width ?? canvas.width;
    const logicalHeight = mediaConfig?.logicalHeight ?? mediaConfig?.height ?? canvas.height;
    const x = Math.max(
      0,
      Math.min(logicalWidth, Math.round(((event.clientX - rect.left) / rect.width) * logicalWidth)),
    );
    const y = Math.max(
      0,
      Math.min(
        logicalHeight,
        Math.round(((event.clientY - rect.top) / rect.height) * logicalHeight),
      ),
    );
    return { x, y };
  };

  const flushPendingText = () => {
    if (textFlushTimerRef.current !== null) {
      clearTimeout(textFlushTimerRef.current);
      textFlushTimerRef.current = null;
    }
    const text = pendingTextRef.current;
    if (text.length > 0) {
      pendingTextRef.current = "";
      inputChannelRef.current?.send({ kind: "text", text });
    }
  };

  const queueTypedText = (text: string) => {
    if (text.length === 0) return;
    pendingTextRef.current += text;
    if (textFlushTimerRef.current === null) {
      textFlushTimerRef.current = setTimeout(() => {
        flushPendingText();
      }, TEXT_COALESCE_MS);
    }
  };

  const handleControl = async (
    action: "take" | "release" | "stop" | "watch" | "dismiss",
    options?: { readonly app?: string; readonly windowId?: string },
  ) => {
    if (busyControl) return;
    flushPendingText();
    if (action === "take") {
      optimisticControlRef.current = true;
    } else if (action === "release" || action === "stop" || action === "dismiss") {
      optimisticControlRef.current = false;
    }
    setBusyControl(true);
    const result = await controlComputer({
      environmentId,
      input: {
        action,
        ...(options?.app ? { app: options.app } : {}),
        ...(options?.windowId ? { windowId: options.windowId } : {}),
      },
    });
    setBusyControl(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not update computer control`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  const mapCanvasPointer = (event: MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const xPct = Math.max(0, Math.min(100, ((event.clientX - rect.left) / rect.width) * 100));
    const yPct = Math.max(0, Math.min(100, ((event.clientY - rect.top) / rect.height) * 100));
    const logicalWidth = mediaConfig?.logicalWidth ?? mediaConfig?.width ?? canvas.width;
    const logicalHeight = mediaConfig?.logicalHeight ?? mediaConfig?.height ?? canvas.height;
    return {
      xPct,
      yPct,
      logicalX: Math.round((xPct / 100) * logicalWidth),
      logicalY: Math.round((yPct / 100) * logicalHeight),
    };
  };

  const buildAnnotationBox = (
    start: {
      readonly xPct: number;
      readonly yPct: number;
      readonly logicalX: number;
      readonly logicalY: number;
    },
    end: {
      readonly xPct: number;
      readonly yPct: number;
      readonly logicalX: number;
      readonly logicalY: number;
    },
  ): AnnotationBox => {
    const xPct = Math.min(start.xPct, end.xPct);
    const yPct = Math.min(start.yPct, end.yPct);
    const wPct = Math.abs(end.xPct - start.xPct);
    const hPct = Math.abs(end.yPct - start.yPct);
    const logicalX = Math.min(start.logicalX, end.logicalX);
    const logicalY = Math.min(start.logicalY, end.logicalY);
    const logicalW = Math.abs(end.logicalX - start.logicalX);
    const logicalH = Math.abs(end.logicalY - start.logicalY);
    return { xPct, yPct, wPct, hPct, logicalX, logicalY, logicalW, logicalH };
  };

  const handleAttachAnnotation = async (mode: "attach" | "send" = "attach") => {
    const canvas = canvasRef.current;
    if (!canvas || !annotationBox || !threadRef || attachingAnnotation) return;
    setAttachingAnnotation(true);
    try {
      const appName = formatCleanAppName(mediaStatus?.activeApp ?? control?.activeApp ?? "Desktop");
      const windowTitle = mediaStatus?.activeWindowTitle ?? control?.activeWindowTitle;
      const srcW = canvas.width;
      const srcH = canvas.height;
      const boxX = Math.round((annotationBox.xPct / 100) * srcW);
      const boxY = Math.round((annotationBox.yPct / 100) * srcH);
      const boxW = Math.max(24, Math.round((annotationBox.wPct / 100) * srcW));
      const boxH = Math.max(24, Math.round((annotationBox.hPct / 100) * srcH));
      const pad = Math.round(Math.min(srcW, srcH) * 0.08);
      const cropX = Math.max(0, boxX - pad);
      const cropY = Math.max(0, boxY - pad);
      const cropRight = Math.min(srcW, boxX + boxW + pad);
      const cropBottom = Math.min(srcH, boxY + boxH + pad);
      const cropW = Math.max(1, cropRight - cropX);
      const cropH = Math.max(1, cropBottom - cropY);

      const out = document.createElement("canvas");
      out.width = cropW;
      out.height = cropH;
      const ctx = out.getContext("2d");
      if (ctx) {
        ctx.drawImage(canvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
        ctx.fillStyle = "rgba(59, 130, 246, 0.12)";
        ctx.fillRect(boxX - cropX, boxY - cropY, boxW, boxH);
        ctx.strokeStyle = "#3b82f6";
        ctx.lineWidth = Math.max(2, Math.round(Math.min(cropW, cropH) / 140));
        ctx.strokeRect(boxX - cropX, boxY - cropY, boxW, boxH);
      }
      const dataUrl = out.toDataURL("image/png");
      const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, "image/png"));
      if (blob) {
        const id = `comp-ann-${randomUUID().slice(0, 8)}`;
        const safeApp =
          appName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .slice(0, 24) || "app";
        const file = new File([blob], `${safeApp}-annotation.png`, { type: "image/png" });
        await readComposerImageBytes(file);
        const trimmedNote = annotationNote.trim();
        const annotation: PreviewAnnotationPayload = {
          id,
          pageUrl: `app://${encodeURIComponent(appName)}`,
          pageTitle: windowTitle ? `${appName}: ${windowTitle}` : appName,
          comment: trimmedNote || appName,
          elements: [],
          regions: [
            {
              id: `region-${randomUUID().slice(0, 8)}`,
              rect: {
                x: annotationBox.logicalX,
                y: annotationBox.logicalY,
                width: Math.max(1, annotationBox.logicalW),
                height: Math.max(1, annotationBox.logicalH),
              },
            },
          ],
          strokes: [],
          styleChanges: [],
          screenshot: {
            dataUrl,
            width: cropW,
            height: cropH,
            cropRect: { x: cropX, y: cropY, width: cropW, height: cropH },
          },
          createdAt: new Date().toISOString(),
        };
        const image: ComposerImageAttachment = {
          type: "image",
          id,
          name: file.name,
          mimeType: "image/png",
          sizeBytes: file.size,
          previewUrl: dataUrl,
          file,
        };
        const store = useComposerDraftStore.getState();
        store.addPreviewAnnotation(threadRef, annotation);
        store.addImage(threadRef, image);
        if (mode === "send" && canOperate && onSendAnnotation) {
          onSendAnnotation(annotation, image);
        } else {
          toastManager.add({
            type: "success",
            title: gt`Annotation attached for ${{ app: appName }}`,
          });
        }
      }
      setAnnotating(false);
      setDragOrigin(null);
      setAnnotationBox(null);
      setAnnotationNote("");
    } catch {
      toastManager.add({
        type: "error",
        title: gt`Could not attach annotation`,
      });
    }
    setAttachingAnnotation(false);
  };

  const handleCanvasMouseDown = (event: MouseEvent<HTMLCanvasElement>) => {
    if (annotating) {
      event.preventDefault();
      const pt = mapCanvasPointer(event);
      if (!pt) return;
      setDragOrigin(pt);
      setAnnotationBox({
        xPct: pt.xPct,
        yPct: pt.yPct,
        wPct: 0,
        hPct: 0,
        logicalX: pt.logicalX,
        logicalY: pt.logicalY,
        logicalW: 0,
        logicalH: 0,
      });
      return;
    }
    if (!canOperate) return;
    canvasRef.current?.focus();
    optimisticControlRef.current = true;
    const coords = mapCanvasCoords(event);
    if (!coords) return;
    flushPendingText();
    const button: "left" | "right" | "middle" =
      event.button === 2 ? "right" : event.button === 1 ? "middle" : "left";
    pointerHeldButtonRef.current = button;
    lastDragMoveAtRef.current = 0;
    inputChannelRef.current?.send({
      kind: "pointerDown",
      x: coords.x,
      y: coords.y,
      button,
      ...(event.detail >= 2 ? { clicks: Math.min(3, event.detail) } : {}),
    });
  };

  const handleCanvasMouseMove = (event: MouseEvent<HTMLCanvasElement>) => {
    if (annotating) {
      if (!dragOrigin) return;
      const pt = mapCanvasPointer(event);
      if (!pt) return;
      setAnnotationBox(buildAnnotationBox(dragOrigin, pt));
      return;
    }
    if (pointerHeldButtonRef.current === null || !canOperate) return;
    const now = performance.now();
    if (now - lastDragMoveAtRef.current < POINTER_MOVE_THROTTLE_MS) return;
    lastDragMoveAtRef.current = now;
    const coords = mapCanvasCoords(event);
    if (!coords) return;
    inputChannelRef.current?.send({
      kind: "pointerMove",
      x: coords.x,
      y: coords.y,
    });
  };

  const handleCanvasMouseUp = (event: MouseEvent<HTMLCanvasElement>) => {
    if (annotating) {
      if (!dragOrigin) return;
      const pt = mapCanvasPointer(event);
      const box = pt ? buildAnnotationBox(dragOrigin, pt) : annotationBox;
      setDragOrigin(null);
      if (box && box.wPct < 1.5 && box.hPct < 1.5) {
        // Single click creates a focused 8% marker box around the clicked point.
        setAnnotationBox({
          xPct: Math.max(0, box.xPct - 4),
          yPct: Math.max(0, box.yPct - 4),
          wPct: 8,
          hPct: 8,
          logicalX: Math.max(0, box.logicalX - 32),
          logicalY: Math.max(0, box.logicalY - 32),
          logicalW: 64,
          logicalH: 64,
        });
      } else if (box) {
        setAnnotationBox(box);
      }
      return;
    }
    const heldButton = pointerHeldButtonRef.current;
    pointerHeldButtonRef.current = null;
    if (heldButton === null || !canOperate) return;
    const coords = mapCanvasCoords(event);
    if (!coords) return;
    inputChannelRef.current?.send({
      kind: "pointerUp",
      x: coords.x,
      y: coords.y,
      button: heldButton,
    });
  };

  const handleCanvasWheel = (event: WheelEvent<HTMLCanvasElement>) => {
    if (!canOperate || (control?.controller !== "you" && !optimisticControlRef.current)) return;
    const coords = mapCanvasCoords(event);
    if (!coords) return;
    flushPendingText();
    const prev = pendingWheelRef.current;
    pendingWheelRef.current = {
      x: coords.x,
      y: coords.y,
      deltaX: (prev?.deltaX ?? 0) + Math.round(event.deltaX),
      deltaY: (prev?.deltaY ?? 0) + Math.round(event.deltaY),
    };
    if (wheelRafRef.current === null) {
      wheelRafRef.current = requestAnimationFrame(() => {
        wheelRafRef.current = null;
        const queued = pendingWheelRef.current;
        pendingWheelRef.current = null;
        if (queued !== null) {
          inputChannelRef.current?.send({
            kind: "wheel",
            x: queued.x,
            y: queued.y,
            deltaX: queued.deltaX,
            deltaY: queued.deltaY,
          });
        }
      });
    }
  };

  const handleCanvasPaste = (event: ClipboardEvent<HTMLCanvasElement>) => {
    if (!canOperate || (control?.controller !== "you" && !optimisticControlRef.current)) return;
    event.preventDefault();
    event.stopPropagation();
    flushPendingText();
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (text.length > 0) {
      inputChannelRef.current?.send({ kind: "text", text });
      return;
    }
    inputChannelRef.current?.send({
      kind: "key",
      key: "v",
      modifiers: [isMacPlatform(navigator.platform) ? "cmd" : "ctrl"],
    });
  };

  const handleCanvasKeyDown = (event: KeyboardEvent<HTMLCanvasElement>) => {
    if (!canOperate || (control?.controller !== "you" && !optimisticControlRef.current)) return;
    if (event.nativeEvent.isComposing || MODIFIER_ONLY_KEYS.has(event.key)) return;
    if (event.key === "Escape" && (event.altKey || event.ctrlKey)) {
      event.preventDefault();
      event.stopPropagation();
      flushPendingText();
      canvasRef.current?.blur();
      return;
    }
    const isMac = isMacPlatform(navigator.platform);
    const isPasteChord =
      event.key.toLowerCase() === "v" &&
      !event.shiftKey &&
      !event.altKey &&
      (isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);
    if (isPasteChord) {
      // Allow the browser's native paste event to fire so handleCanvasPaste reads local clipboard text.
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const isOptionComposedSymbol =
      isMac && event.altKey && !event.metaKey && !event.ctrlKey && !/^[a-zA-Z0-9]$/.test(event.key);
    if (
      event.key.length === 1 &&
      !event.metaKey &&
      !event.ctrlKey &&
      (!event.altKey || isOptionComposedSymbol)
    ) {
      queueTypedText(event.key);
      return;
    }
    flushPendingText();
    const modifiers: Array<"cmd" | "ctrl" | "alt" | "shift"> = [];
    if (event.metaKey) modifiers.push("cmd");
    if (event.ctrlKey) modifiers.push("ctrl");
    if (event.altKey) modifiers.push("alt");
    if (event.shiftKey) modifiers.push("shift");
    inputChannelRef.current?.send({
      kind: "key",
      key: event.key === " " ? "Space" : event.key,
      ...(modifiers.length > 0 ? { modifiers } : {}),
    });
  };

  if (snapshot === null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <div className="flex size-10 items-center justify-center rounded-xl border border-border/80 bg-card">
          <MonitorIcon className="size-5 text-muted-foreground" />
        </div>
        <p className="max-w-xs text-xs text-muted-foreground">{gt`Connecting to computer…`}</p>
      </div>
    );
  }

  if (!enabled) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <div className="flex size-10 items-center justify-center rounded-xl border border-border/80 bg-card">
          <MonitorIcon className="size-5 text-muted-foreground" />
        </div>
        <div className="space-y-1">
          <h3 className="text-sm font-medium text-foreground">{gt`Computer Use is off`}</h3>
          <p className="max-w-xs text-xs text-muted-foreground">
            {gt`Turn it on in Settings → Control to let agents view and control desktop apps.`}
          </p>
        </div>
        <Button size="xs" variant="outline" render={<Link to="/settings/computer" />}>
          <SettingsIcon className="size-3.5" />
          <span>{gt`Open Control Settings`}</span>
        </Button>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Shared Takeover Bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/80 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Badge
            size="sm"
            variant={
              hasPendingApproval || control?.controller === "you" || control?.pausedByHandoff
                ? "warning"
                : control?.controller === "agent"
                  ? "info"
                  : "secondary"
            }
          >
            {hasPendingApproval
              ? gt`Needs approval`
              : control?.pausedByHandoff
                ? gt`Paused`
                : control?.controller === "agent"
                  ? gt`Agent driving`
                  : control?.controller === "you"
                    ? gt`You're in control`
                    : hasActiveTarget
                      ? gt`Watching`
                      : gt`Standby`}
          </Badge>
          {canOperate && openWindows.length > 0 ? (
            <Select
              value={control?.activeWindowId ?? ""}
              disabled={busyControl}
              onValueChange={(nextWindowId) => {
                if (!nextWindowId) return;
                const matched = openWindows.find((win) => win.windowId === nextWindowId);
                if (matched) {
                  void handleControl("watch", {
                    windowId: matched.windowId,
                    app: matched.appName,
                  });
                }
              }}
            >
              <SelectTrigger
                size="sm"
                className="min-w-0 max-w-64"
                aria-label={gt`Switch active app window`}
              >
                <SelectValue>
                  <span className="truncate text-xs">
                    {hasActiveTarget
                      ? `${formatCleanAppName(mediaStatus?.activeApp ?? control?.activeApp ?? gt`Desktop`)}${
                          (mediaStatus?.activeWindowTitle ?? control?.activeWindowTitle)
                            ? ` · ${mediaStatus?.activeWindowTitle ?? control?.activeWindowTitle}`
                            : ""
                        }`
                      : gt`Select app window`}
                  </span>
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {openWindows.map((win) => (
                  <SelectItem hideIndicator key={win.windowId} value={win.windowId}>
                    <span className="truncate">
                      {formatCleanAppName(win.appName)}
                      {win.title ? ` · ${win.title}` : ""}
                    </span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : (
            <>
              <span className="truncate text-xs font-medium text-foreground">
                {hasActiveTarget
                  ? formatCleanAppName(mediaStatus?.activeApp ?? control?.activeApp ?? gt`Desktop`)
                  : gt`No active app`}
              </span>
              {hasActiveTarget && (mediaStatus?.activeWindowTitle ?? control?.activeWindowTitle) ? (
                <span className="hidden min-w-0 flex-1 truncate text-xs text-muted-foreground sm:inline">
                  · {mediaStatus?.activeWindowTitle ?? control?.activeWindowTitle}
                </span>
              ) : null}
            </>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {hasActiveTarget && hasFrame && threadRef ? (
            <Button
              size="xs"
              variant={annotating ? "default" : "outline"}
              onClick={() => {
                setAnnotating((prev) => {
                  const next = !prev;
                  if (!next) {
                    setDragOrigin(null);
                    setAnnotationBox(null);
                    setAnnotationNote("");
                  }
                  return next;
                });
              }}
            >
              <CrosshairIcon className="size-3.5" />
              <span>{annotating ? gt`Cancel` : gt`Annotate`}</span>
            </Button>
          ) : null}
          {isPausedOrHuman ? (
            <Button
              size="xs"
              variant="outline"
              disabled={!canOperate || busyControl}
              onClick={() => void handleControl("release")}
            >
              <PlayIcon className="size-3.5" />
              <span>{control?.pausedByHandoff ? gt`Resume` : gt`Hand back`}</span>
            </Button>
          ) : hasActiveTarget ? (
            <Button
              size="xs"
              variant="outline"
              disabled={!canOperate || busyControl}
              onClick={() => {
                canvasRef.current?.focus();
                void handleControl("take");
              }}
            >
              <HandIcon className="size-3.5" />
              <span>{gt`Take control`}</span>
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={!canOperate || busyControl || isIdle}
            onClick={() => void handleControl("stop")}
          >
            <SquareIcon className="size-3.5" />
            <span>{gt`Stop`}</span>
          </Button>
          {hasActiveTarget && canOperate ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busyControl}
              onClick={() => void handleControl("dismiss")}
              aria-label={gt`Close live app view`}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : null}
          <Button
            size="xs"
            variant={showJournal ? "secondary" : "ghost"}
            onClick={() => setShowJournal((prev) => !prev)}
            aria-label={gt`Toggle activity journal`}
            aria-pressed={showJournal}
          >
            <ActivityIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Main Live Canvas or Standby View */}
      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-muted/25">
        {hasActiveTarget ? (
          <>
            <div
              className={
                control?.controller === "you" && !annotating
                  ? "relative inline-flex max-h-full max-w-full items-center justify-center rounded ring-2 ring-primary/60"
                  : "relative inline-flex max-h-full max-w-full items-center justify-center"
              }
            >
              <canvas
                ref={canvasRef}
                tabIndex={0}
                role="application"
                data-keybinding-capture=""
                aria-label={gt`Live computer view (Alt+Escape to leave focus)`}
                onMouseDown={handleCanvasMouseDown}
                onMouseMove={handleCanvasMouseMove}
                onMouseUp={handleCanvasMouseUp}
                onMouseLeave={(event) => {
                  if (pointerHeldButtonRef.current !== null) {
                    handleCanvasMouseUp(event);
                  }
                }}
                onContextMenu={(event) => event.preventDefault()}
                onWheel={handleCanvasWheel}
                onKeyDown={handleCanvasKeyDown}
                onPaste={handleCanvasPaste}
                className={
                  annotating
                    ? "block max-h-full max-w-full cursor-crosshair object-contain outline-none"
                    : "block max-h-full max-w-full cursor-pointer object-contain outline-none"
                }
              />
              {annotating && annotationBox ? (
                <div
                  className="pointer-events-none absolute rounded border-2 border-primary bg-primary/15"
                  style={{
                    left: `${annotationBox.xPct}%`,
                    top: `${annotationBox.yPct}%`,
                    width: `${annotationBox.wPct}%`,
                    height: `${annotationBox.hPct}%`,
                  }}
                />
              ) : null}
            </div>

            {annotating ? (
              <div className="absolute inset-x-4 bottom-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/95 p-2.5 shadow-md">
                {annotationBox && !dragOrigin ? (
                  <>
                    <Input
                      size="sm"
                      className="min-w-44 flex-1"
                      autoFocus
                      value={annotationNote}
                      onChange={(event) => setAnnotationNote(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          const sendNow =
                            (event.metaKey || event.ctrlKey) &&
                            canOperate &&
                            Boolean(onSendAnnotation);
                          void handleAttachAnnotation(sendNow ? "send" : "attach");
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          setAnnotating(false);
                          setAnnotationBox(null);
                          setAnnotationNote("");
                        }
                      }}
                      placeholder={gt`Add a note for the agent…`}
                      aria-label={gt`Annotation note`}
                    />
                    <div className="flex items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          setAnnotationBox(null);
                          setAnnotationNote("");
                        }}
                      >
                        {gt`Redraw`}
                      </Button>
                      <Button
                        size="xs"
                        variant={canOperate && onSendAnnotation ? "outline" : "default"}
                        disabled={attachingAnnotation}
                        onClick={() => void handleAttachAnnotation("attach")}
                      >
                        {gt`Attach`}
                      </Button>
                      {canOperate && onSendAnnotation ? (
                        <Button
                          size="xs"
                          variant="default"
                          disabled={attachingAnnotation}
                          onClick={() => void handleAttachAnnotation("send")}
                        >
                          <SendHorizontalIcon className="size-3.5" />
                          <span>{gt`Send`}</span>
                        </Button>
                      ) : null}
                    </div>
                  </>
                ) : (
                  <span className="text-xs text-muted-foreground">
                    {gt`Click or drag a region on the app to annotate and attach it to your prompt.`}
                  </span>
                )}
              </div>
            ) : null}

            {mediaStatus?.state === "occluded" ? (
              <div className="absolute inset-x-4 bottom-4 flex items-start gap-2 rounded-lg border border-warning/40 bg-background/95 p-3 shadow-sm">
                <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" />
                <div className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{gt`Window is covered. `}</span>
                  {mediaStatus.detail}
                </div>
              </div>
            ) : null}

            {!hasFrame || mediaStatus?.state === "unavailable" ? (
              <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background/75 p-6 text-center">
                <MonitorIcon className="size-6 text-muted-foreground/60" />
                <p className="max-w-xs text-xs text-muted-foreground">
                  {mediaStatus?.detail ?? host?.failure ?? gt`Waiting for a window to appear…`}
                </p>
              </div>
            ) : null}
          </>
        ) : (
          <div className="flex max-w-sm flex-col items-center justify-center gap-3 p-6 text-center">
            <div className="flex size-10 items-center justify-center rounded-xl border border-border/80 bg-card">
              <MonitorIcon className="size-5 text-muted-foreground" />
            </div>
            <div className="space-y-1">
              <h3 className="text-sm font-medium text-foreground">
                {isPausedOrHuman ? gt`Computer Use is paused` : gt`Standing by`}
              </h3>
              <p className="text-xs text-muted-foreground">
                {isPausedOrHuman
                  ? (control?.handoffReason ??
                    gt`Resume here or approve when the agent asks to continue.`)
                  : gt`Apps appear here only while an agent uses them, so nothing runs in the background.`}
              </p>
            </div>
            {isPausedOrHuman && canOperate ? (
              <Button
                size="xs"
                variant="default"
                disabled={busyControl}
                onClick={() => void handleControl("release")}
              >
                <PlayIcon className="size-3.5" />
                <span>{gt`Resume Computer Use`}</span>
              </Button>
            ) : null}
            {canOperate && openWindows.length > 0 ? (
              <div className="flex flex-wrap items-center justify-center gap-1.5 pt-1">
                {openWindows.slice(0, 6).map((win) => (
                  <Button
                    key={win.windowId}
                    size="xs"
                    variant="outline"
                    disabled={busyControl}
                    onClick={() =>
                      void handleControl("watch", { windowId: win.windowId, app: win.appName })
                    }
                  >
                    <span>{gt`Watch ${{ app: win.appName }}`}</span>
                  </Button>
                ))}
              </div>
            ) : null}
          </div>
        )}
      </div>

      {showJournal ? (
        <div className="max-h-48 shrink-0 overflow-y-auto border-t border-border/80 bg-card/60 px-3 py-2">
          <div className="mb-1.5 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
            {gt`Action journal`}
          </div>
          {journal.length === 0 ? (
            <p className="text-xs text-muted-foreground">{gt`No actions recorded yet.`}</p>
          ) : (
            <div className="space-y-1">
              {journal.slice(0, 15).map((entry) => (
                <div key={entry.id} className="flex items-center justify-between gap-2 text-xs">
                  <span className="truncate text-foreground">
                    {entry.targetLabel ?? entry.target} · {entry.summary}
                  </span>
                  <Badge variant={entry.ok ? "success" : "destructive"} size="sm">
                    {entry.ok ? gt`OK` : gt`Blocked`}
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
