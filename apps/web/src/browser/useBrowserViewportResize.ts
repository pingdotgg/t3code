import type { PreviewViewportSetting, PreviewViewportSize } from "@t3tools/contracts/preview";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { useStableCallback } from "../hooks/useStableCallback";
import { type BrowserViewportTarget, commitBrowserViewportChange } from "./browserViewportActions";
import {
  browserViewportSettingKey,
  resizeBrowserViewportFromRail,
  resizeFreeformViewport,
  resolveBrowserDeviceViewportArea,
  resolveBrowserDeviceViewportLayout,
  resolveBrowserViewportLayout,
  type BrowserViewportResizeDirection,
} from "./browserViewportLayout";
import { isPressMove } from "~/lib/pressPointer";

interface ViewportDrag extends PreviewViewportSize {
  readonly sourceKey: string;
  readonly direction: BrowserViewportResizeDirection;
  // Keys of commits in flight when this edit was made; their acknowledgements keep the edit.
  readonly ackKeys?: readonly string[] | undefined;
}

const matchesSource = (drag: ViewportDrag, key: string) =>
  drag.sourceKey === key || drag.ackKeys?.includes(key) === true;

const KEYBOARD_RESIZE_COMMIT_DELAY_MS = 150;

export function useBrowserViewportResize(options: {
  readonly target: BrowserViewportTarget;
  readonly viewport: PreviewViewportSetting;
  readonly zoomFactor: number;
  readonly containerSize: PreviewViewportSize;
  readonly deviceToolbarVisible: boolean;
  readonly aspectRatio: number | null;
}) {
  const { target, viewport, zoomFactor, containerSize, deviceToolbarVisible, aspectRatio } =
    options;
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const dragVersionRef = useRef(0);
  const keyboardCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const keyboardViewportRef = useRef<ViewportDrag | null>(null);
  const pointerDragRef = useRef<ViewportDrag | null>(null);
  const inFlightCommitKeysRef = useRef<readonly string[]>([]);
  const [dragViewport, setDragViewport] = useState<ViewportDrag | null>(null);
  const sourceViewportKey = browserViewportSettingKey(viewport);
  const isCurrentDrag = useStableCallback((drag: ViewportDrag) =>
    matchesSource(drag, sourceViewportKey),
  );
  const activeDrag =
    dragViewport && matchesSource(dragViewport, sourceViewportKey) ? dragViewport : null;
  const effectiveViewport = activeDrag
    ? ({
        _tag: "freeform",
        width: activeDrag.width,
        height: activeDrag.height,
      } as const satisfies PreviewViewportSetting)
    : viewport;
  const normalizedZoomFactor = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  const viewportContainerSize = deviceToolbarVisible
    ? resolveBrowserDeviceViewportArea(containerSize)
    : containerSize;
  const layout =
    deviceToolbarVisible && effectiveViewport._tag !== "fill"
      ? resolveBrowserDeviceViewportLayout(containerSize, effectiveViewport, zoomFactor)
      : resolveBrowserViewportLayout(containerSize, effectiveViewport, zoomFactor);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the drag and the keyboard commit timer when the component unmounts
  useEffect(
    () => () => {
      dragVersionRef.current += 1;
      dragCleanupRef.current?.();
      if (keyboardCommitTimerRef.current !== null) {
        clearTimeout(keyboardCommitTimerRef.current);
      }
      keyboardCommitTimerRef.current = null;
      keyboardViewportRef.current = null;
    },
    [],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the pending keyboard commit and releases an active pointer drag once the source viewport changes externally
  useLayoutEffect(() => {
    const pending = keyboardViewportRef.current;
    if (pending && !matchesSource(pending, sourceViewportKey)) {
      if (keyboardCommitTimerRef.current !== null) {
        clearTimeout(keyboardCommitTimerRef.current);
        keyboardCommitTimerRef.current = null;
      }
      keyboardViewportRef.current = null;
    }
    const pointerDrag = pointerDragRef.current;
    if (pointerDrag && !matchesSource(pointerDrag, sourceViewportKey)) {
      dragCleanupRef.current?.();
      dragVersionRef.current += 1;
      setDragViewport(null);
    }
  }, [sourceViewportKey]);

  const commitViewportChange = (next: PreviewViewportSetting) => {
    dragVersionRef.current += 1;
    dragCleanupRef.current?.();
    if (keyboardCommitTimerRef.current !== null) {
      clearTimeout(keyboardCommitTimerRef.current);
      keyboardCommitTimerRef.current = null;
    }
    keyboardViewportRef.current = null;
    setDragViewport(null);
    return commitBrowserViewportChange(target, next);
  };

  const clearDrag = () => setDragViewport(null);
  const commitDrag = (next: PreviewViewportSetting) => {
    const version = ++dragVersionRef.current;
    const commitKey = browserViewportSettingKey(next);
    inFlightCommitKeysRef.current = [...inFlightCommitKeysRef.current, commitKey];
    const clearIfCurrent = () => {
      const inFlight = inFlightCommitKeysRef.current;
      const index = inFlight.indexOf(commitKey);
      if (index !== -1) inFlightCommitKeysRef.current = inFlight.toSpliced(index, 1);
      if (dragVersionRef.current === version) clearDrag();
    };
    void commitBrowserViewportChange(target, next).then(clearIfCurrent, clearIfCurrent);
  };

  const handleResizeKeyDown = (
    direction: BrowserViewportResizeDirection,
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ) => {
    if (effectiveViewport._tag === "fill") return;
    const controlsWidth = direction.includes("east") || direction.includes("west");
    const controlsHeight = direction.includes("north") || direction.includes("south");
    const step = (event.shiftKey ? 50 : 10) * normalizedZoomFactor;
    const delta =
      event.key === "ArrowLeft" && controlsWidth
        ? { x: -step, y: 0 }
        : event.key === "ArrowRight" && controlsWidth
          ? { x: step, y: 0 }
          : event.key === "ArrowUp" && controlsHeight
            ? { x: 0, y: -step }
            : event.key === "ArrowDown" && controlsHeight
              ? { x: 0, y: step }
              : null;
    if (!delta) return;
    event.preventDefault();
    event.stopPropagation();
    const pending = keyboardViewportRef.current;
    const base = pending && matchesSource(pending, sourceViewportKey) ? pending : effectiveViewport;
    const next = resizeFreeformViewport(
      base,
      delta,
      zoomFactor,
      direction,
      aspectRatio ?? undefined,
    );
    if (next.width === base.width && next.height === base.height) return;
    const keyboardViewport = {
      sourceKey: sourceViewportKey,
      ackKeys: inFlightCommitKeysRef.current,
      ...next,
      direction,
    };
    keyboardViewportRef.current = keyboardViewport;
    // An in-flight commit settling must not clear this newer edit.
    dragVersionRef.current += 1;
    setDragViewport(keyboardViewport);
    if (keyboardCommitTimerRef.current !== null) {
      clearTimeout(keyboardCommitTimerRef.current);
    }
    keyboardCommitTimerRef.current = setTimeout(() => {
      keyboardCommitTimerRef.current = null;
      const latest = keyboardViewportRef.current;
      if (!latest || !isCurrentDrag(latest)) return;
      keyboardViewportRef.current = null;
      commitDrag({ _tag: "freeform", width: latest.width, height: latest.height });
    }, KEYBOARD_RESIZE_COMMIT_DELAY_MS);
  };

  const handleResizePointerDown = (
    direction: BrowserViewportResizeDirection,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    if (effectiveViewport._tag === "fill") return;
    event.preventDefault();
    event.stopPropagation();
    if (keyboardCommitTimerRef.current !== null) {
      clearTimeout(keyboardCommitTimerRef.current);
      keyboardCommitTimerRef.current = null;
    }
    keyboardViewportRef.current = null;
    dragCleanupRef.current?.();
    dragVersionRef.current += 1;
    const { pointerId, pointerType } = event;
    const target = event.currentTarget;
    const ownerWindow = target.ownerDocument.defaultView ?? window;
    const startX = event.clientX;
    const startY = event.clientY;
    const startWidth = effectiveViewport.width;
    const startHeight = effectiveViewport.height;
    const dragZoomFactor = normalizedZoomFactor * layout.viewportScale;
    let latest = { width: startWidth, height: startHeight };
    const ackKeys = inFlightCommitKeysRef.current;
    const initialDrag: ViewportDrag = {
      sourceKey: sourceViewportKey,
      ackKeys,
      width: startWidth,
      height: startHeight,
      direction,
    };
    pointerDragRef.current = initialDrag;
    setDragViewport(initialDrag);
    try {
      target.setPointerCapture(pointerId);
    } catch {}

    const sourceChanged = () =>
      pointerDragRef.current !== initialDrag || !isCurrentDrag(initialDrag);
    const move = (moveEvent: PointerEvent) => {
      if (!isPressMove({ pointerId, pointerType }, moveEvent)) return;
      if (sourceChanged()) {
        cleanup();
        dragVersionRef.current += 1;
        clearDrag();
        return;
      }
      moveEvent.preventDefault();
      const { width, height } = resizeBrowserViewportFromRail(
        { width: startWidth, height: startHeight },
        {
          x: moveEvent.clientX - startX,
          y: moveEvent.clientY - startY,
        },
        viewportContainerSize,
        dragZoomFactor,
        direction,
        aspectRatio ?? undefined,
      );
      latest = { width, height };
      setDragViewport({ sourceKey: sourceViewportKey, ackKeys, width, height, direction });
    };
    function cleanup() {
      ownerWindow.removeEventListener("pointermove", move);
      ownerWindow.removeEventListener("pointerup", finish);
      ownerWindow.removeEventListener("pointercancel", cancel);
      dragCleanupRef.current = null;
      pointerDragRef.current = null;
      try {
        target.releasePointerCapture(pointerId);
      } catch {
        // The browser may already have released capture on pointerup.
      }
    }
    function finish(upEvent: PointerEvent) {
      if (upEvent.pointerId !== pointerId) return;
      const canceled = sourceChanged();
      cleanup();
      if (canceled || (latest.width === startWidth && latest.height === startHeight)) {
        clearDrag();
        return;
      }
      commitDrag({
        _tag: "freeform",
        width: latest.width,
        height: latest.height,
      });
    }
    function cancel(cancelEvent: PointerEvent) {
      if (cancelEvent.pointerId !== pointerId) return;
      cleanup();
      dragVersionRef.current += 1;
      clearDrag();
    }
    dragCleanupRef.current = cleanup;
    ownerWindow.addEventListener("pointermove", move, { passive: false });
    ownerWindow.addEventListener("pointerup", finish);
    ownerWindow.addEventListener("pointercancel", cancel);
  };

  return {
    activeDrag,
    commitViewportChange,
    effectiveViewport,
    handleResizeKeyDown,
    handleResizePointerDown,
    layout,
  };
}
