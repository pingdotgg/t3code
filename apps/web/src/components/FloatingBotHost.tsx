import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import {
  FLOATING_BOT_CONTENT_INSETS,
  FLOATING_BOT_DEFAULT_CONTENT_SIZE,
  type FloatingBotGesture,
  type FloatingBotGlassFrame,
  type FloatingBotInteractiveRect,
  type FloatingBotResizeEdge,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { type NavigateOptions, RouterContextProvider, useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { AlertCircleIcon, XIcon } from "lucide-react";
import {
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { createBotThread, openBotPane, toggleBotPane, useBotPaneStore } from "../botPane";
import { isElectron } from "../env";
import {
  closeFloatingBot,
  commitFloatingBotResize,
  destroyFloatingBotSurface,
  ensureFloatingBotSurface,
  focusedFloatingBotWindow,
  markFloatingBotClosed,
  readFloatingBotContentSize,
  setFloatingBotExpanded,
  toggleFloatingBot,
  useFloatingBotStore,
  type FloatingBotSurface,
} from "../floatingBotStore";
import { SideThreadPanelContext } from "../hooks/useSideThreadTrigger";
import { useStableCallback } from "../hooks/useStableCallback";
import { resolveShortcutCommand } from "../keybindings";
import {
  botToggleAcceleratorFromKeybindings,
  buildFloatingBotGlassFrame,
  computeFloatingBotOpenVisuals,
  emptyFloatingBotGlassFrame,
  floatingBotPressMovesPanel,
  floatingBotTargetContentSize,
  NO_FLOATING_BOT_FEED_FADE,
  stepSpring,
  type FloatingBotFeedFade,
  type FloatingBotMeasuredElement,
  type FloatingBotPressTarget,
  type SpringState,
} from "../lib/floatingBotSpring";
import { observeResize } from "../lib/observeResize";
import { isElementOfAnyWindow, OwnerWindowContext } from "../lib/ownerWindow";
import { cn } from "../lib/utils";
import { startWorkspaceFocusIn } from "../lib/workspaceFocus";
import type { AppRouter } from "../router";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { botTargetAtom } from "../state/bot";
import type { ChatFileAttachment } from "../types";
import { useQuietThreadShell } from "../state/entities";
import { primaryServerKeybindingsAtom } from "../state/server";
import { useThreadPopout } from "../threadPopoutStore";
import { AttachmentFilePreviewDialog } from "./chat/ComposerAttachmentStrip";
import { ExpandedImageDialog } from "./chat/ExpandedImageDialog";
import { expandedImageKey, type ExpandedImagePreview } from "./chat/ExpandedImagePreview";
import type { ComposerPromptEditorHandle } from "./ComposerPromptEditorTiptap";
import { ConfirmDialogHost } from "./ConfirmDialogHost";
import { PoppedOutThreadState } from "./ThreadPopoutHost";
import { FloatingBotComposer } from "./floatingBot/FloatingBotComposer";
import {
  FLOATING_BOT_DOCK_SELECTOR,
  FloatingBotCloseButton,
  FloatingBotDockBar,
  FloatingBotMenu,
  type FloatingBotDockDragHandlers,
} from "./floatingBot/FloatingBotDock";
import { FloatingBotFeed } from "./floatingBot/FloatingBotFeed";
import { FloatingBotPendingRequests } from "./floatingBot/FloatingBotPendingRequests";
import { BotQuestionCards } from "./botWork/BotQuestions";
import type { FloatingBotOptimisticMessage } from "./floatingBot/floatingBotTimeline";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { PortalContainerContext } from "./ui/portal-container";
import { SharedTooltipProvider } from "./ui/shared-tooltip";
import { Spinner } from "./ui/spinner";

const DRAG_THRESHOLD_PX = 3;
const DRAG_BAR_HEIGHT_PX = 28;
const CLICK_THROUGH_APPROACH_PAD_PX = 16;

const FLOATING_OPEN_POPUP_SELECTOR = [
  '[role="dialog"][aria-modal="true"]',
  "dialog[open]",
  '[data-slot="alert-dialog-popup"][data-open]',
  '[data-slot="dialog-popup"][data-open]',
  '[data-slot="menu-popup"][data-open]',
  '[data-slot="select-popup"][data-open]',
  '[data-slot="popover-popup"][data-open]',
  '[data-slot="combobox-popup"][data-open]',
  '[data-slot="autocomplete-popup"][data-open]',
  '[data-context-menu="true"]',
].join(",");

const DOCK_CONTROL_SELECTOR =
  "button, a, input, textarea, label, [contenteditable='true'], [role='menuitem'], [role='button'], [role='radio']";
const PRESS_CONTROL_SELECTOR = `[data-floating-bot-resize], video, ${DOCK_CONTROL_SELECTOR}`;
const IN_PAGE_PADDING = { x: 12, y: 6 } as const;
// Keep in step with `.floating-bot-box-outline` in index.css: the backdrop fills that outline.
const BOX_OUTLINE_INSET_PX = 6;
const BOX_OUTLINE_RADIUS_PX = 30;
const PANEL_PADDING = `${FLOATING_BOT_CONTENT_INSETS.top}px ${FLOATING_BOT_CONTENT_INSETS.right}px ${FLOATING_BOT_CONTENT_INSETS.bottom}px ${FLOATING_BOT_CONTENT_INSETS.left}px`;
// Each handle is 10px thick: 8px outside the islands' box, so it spans the outline 6px out, and
// 2px over the box's edge. On the east the feed's scrollbar lies between the box and the outline,
// so that edge has a handle from the outline out and a 2px one inside the box, which stays on
// screen when the box meets the screen's right edge.
const RESIZE_HANDLES: ReadonlyArray<{
  readonly edge: FloatingBotResizeEdge;
  readonly className: string;
}> = [
  { edge: "n", className: "inset-x-2.5 -top-2 h-2.5 cursor-ns-resize" },
  { edge: "s", className: "inset-x-2.5 -bottom-2 h-2.5 cursor-ns-resize" },
  { edge: "w", className: "inset-y-2.5 -left-2 w-2.5 cursor-ew-resize" },
  { edge: "e", className: "inset-y-2.5 -right-3.75 w-2.5 cursor-ew-resize" },
  { edge: "e", className: "inset-y-2.5 right-0 w-0.5 cursor-ew-resize" },
  { edge: "nw", className: "-top-2 -left-2 size-4.5 cursor-nwse-resize" },
  { edge: "ne", className: "-top-2 -right-2 size-4.5 cursor-nesw-resize" },
  { edge: "sw", className: "-bottom-2 -left-2 size-4.5 cursor-nesw-resize" },
  { edge: "se", className: "-right-2 -bottom-2 size-4.5 cursor-nwse-resize" },
];

function isNonEmptyEditableElement(el: Element | null): boolean {
  if (el === null) return false;
  if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
    return (el as HTMLTextAreaElement | HTMLInputElement).value.length > 0;
  }
  // The dock's editor: an empty one leaves Cmd+Arrow to the height toggle, as an empty field does.
  return el.closest("[contenteditable='true']") !== null && (el.textContent ?? "").length > 0;
}

function hasOpenPopup(doc: Document): boolean {
  return Array.from(doc.querySelectorAll(FLOATING_OPEN_POPUP_SELECTOR)).some(
    (node) => node.closest("[inert], [hidden]") === null,
  );
}

function createFloatingBotRouter(router: AppRouter): AppRouter {
  const navigate = (options: NavigateOptions) => {
    void window.desktopBridge?.revealWindow();
    return router.navigate(options);
  };
  return Object.create(router, { navigate: { value: navigate } });
}

/** The local previews an unsent message's bubble shows; the browser keeps each until revoked. */
function revokeOptimisticPreviews(messages: ReadonlyArray<FloatingBotOptimisticMessage>): void {
  for (const message of messages) {
    for (const attachment of message.attachments) {
      if ("previewUrl" in attachment && attachment.previewUrl?.startsWith("blob:")) {
        URL.revokeObjectURL(attachment.previewUrl);
      }
    }
  }
}

function pressTargetAt(
  target: Element,
  stack: HTMLElement | null,
  box: DOMRect | undefined,
  clientX: number,
  clientY: number,
): FloatingBotPressTarget {
  if (
    box === undefined ||
    stack?.contains(target) !== true ||
    target.closest(PRESS_CONTROL_SELECTOR) !== null ||
    clientX < box.left ||
    clientX >= box.right ||
    clientY < box.top ||
    clientY > box.bottom
  ) {
    return "other";
  }
  const island = target.closest("[data-floating-glass-rect]");
  if (island === null) return "air";
  return island.matches(FLOATING_BOT_DOCK_SELECTOR) ? "other" : "message";
}

function isGlassRole(value: string | null): value is FloatingBotMeasuredElement["role"] {
  return value === "bubble" || value === "pending" || value === "composer";
}

function isClientPointInsideBox(
  clientX: number,
  clientY: number,
  box: FloatingBotInteractiveRect | null,
  padding: number,
): boolean {
  return (
    box !== null &&
    box.width > 0 &&
    box.height > 0 &&
    clientX >= box.x - padding &&
    clientX <= box.x + box.width + padding &&
    clientY >= box.y - padding &&
    clientY <= box.y + box.height + padding
  );
}

export function FloatingBotHost() {
  const router = useRouter();
  const target = useAtomValue(botTargetAtom);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const surface = useFloatingBotStore((state) => state.surface);
  const open = useFloatingBotStore((state) => state.open);
  const mounted = useFloatingBotStore((state) => state.mounted);
  const hasTarget = target !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers Electron global shortcut listener and cleans up pre-warmed NSPanel on unmount
  useEffect(() => {
    if (!isElectron) return;
    const stopToggle = window.desktopBridge?.onBotShortcut?.((shortcutTarget) => {
      if (shortcutTarget === "floating") {
        if (useFloatingBotStore.getState().open && focusedFloatingBotWindow() === undefined) {
          void window.desktopBridge?.showFloatingBot?.();
          return;
        }
        void toggleFloatingBot();
        return;
      }
      toggleBotPane(router);
      // A pop-out had the focus, so the pane is in the main window behind it.
      if (!document.hasFocus()) void window.desktopBridge?.revealWindow();
    });
    return () => {
      stopToggle?.();
      destroyFloatingBotSurface();
    };
  }, [router]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pre-warms the hidden NSPanel once a bot machine is available so Alt+` opens immediately
  useEffect(() => {
    if (!isElectron || !hasTarget) return;
    void ensureFloatingBotSurface();
  }, [hasTarget]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps Electron's global Alt+` shortcut aligned with the user's resolved bot.toggle keybinding and unregisters when no bot machine exists
  useEffect(() => {
    if (!isElectron || typeof window.desktopBridge?.setFloatingBotShortcut !== "function") return;
    const accelerator = hasTarget ? botToggleAcceleratorFromKeybindings(keybindings) : null;
    void window.desktopBridge.setFloatingBotShortcut(accelerator);
  }, [hasTarget, keybindings]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes and hides the native panel when its last configured bot machine disconnects
  useEffect(() => {
    if (hasTarget) return;
    closeFloatingBot();
    markFloatingBotClosed();
    if (isElectron) {
      window.desktopBridge?.setFloatingBotFrame?.(
        emptyFloatingBotGlassFrame(document.documentElement.classList.contains("dark")),
      );
      window.desktopBridge?.setFloatingBotIgnoreMouseEvents?.(false);
      void window.desktopBridge?.hideFloatingBot?.();
    }
  }, [hasTarget]);

  if (target === null) return null;
  if (isElectron) {
    return surface === null ? null : <FloatingBotPortalWindow surface={surface} target={target} />;
  }
  return open || mounted ? <FloatingBotInPageOverlay target={target} /> : null;
}

function FloatingBotPortalWindow({
  surface,
  target,
}: {
  readonly surface: FloatingBotSurface;
  readonly target: BotTarget;
}) {
  const router = useRouter();
  const open = useFloatingBotStore((state) => state.open);
  const mounted = useFloatingBotStore((state) => state.mounted);
  const [floatingRouter] = useState(() => createFloatingBotRouter(router));
  const shouldRenderShell = open || mounted;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- enables area focus management inside the floating bot's separate document
  useEffect(() => startWorkspaceFocusIn(surface.window.document), [surface.window]);

  return createPortal(
    <RouterContextProvider router={floatingRouter}>
      <OwnerWindowContext value={surface.window}>
        <PortalContainerContext value={surface.popups}>
          <SideThreadPanelContext value={false}>
            <ConfirmDialogHost />
            <SharedTooltipProvider>
              {shouldRenderShell ? (
                <FloatingBotAirFloatShell
                  target={target}
                  ownerWindow={surface.window}
                  popupContainer={surface.popups}
                  desktopPanel
                  onCloseSettled={markFloatingBotClosed}
                />
              ) : null}
            </SharedTooltipProvider>
          </SideThreadPanelContext>
        </PortalContainerContext>
      </OwnerWindowContext>
    </RouterContextProvider>,
    surface.root,
  );
}

function FloatingBotInPageOverlay({ target }: { readonly target: BotTarget }) {
  const router = useRouter();
  const [floatingRouter] = useState(() => createFloatingBotRouter(router));
  const expanded = useFloatingBotStore((state) => state.expanded);
  const content = floatingBotTargetContentSize(FLOATING_BOT_DEFAULT_CONTENT_SIZE, expanded);

  return createPortal(
    <RouterContextProvider router={floatingRouter}>
      <SideThreadPanelContext value={false}>
        <div className="pointer-events-none fixed inset-x-0 bottom-3 z-50 flex justify-center">
          <div
            className="relative"
            style={{
              width: `${content.width + IN_PAGE_PADDING.x * 2}px`,
              maxWidth: "calc(100vw - 1.5rem)",
              height: `${content.height + IN_PAGE_PADDING.y * 2}px`,
              maxHeight: "calc(100dvh - 1.5rem)",
            }}
          >
            <FloatingBotAirFloatShell
              target={target}
              ownerWindow={window}
              popupContainer={document.body}
              desktopPanel={false}
              onCloseSettled={markFloatingBotClosed}
            />
          </div>
        </div>
      </SideThreadPanelContext>
    </RouterContextProvider>,
    document.body,
  );
}

interface PanelDragSession {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  dragging: boolean;
}

function FloatingBotAirFloatShell({
  target,
  ownerWindow,
  popupContainer,
  desktopPanel,
  onCloseSettled,
}: {
  readonly target: BotTarget;
  readonly ownerWindow: Window;
  readonly popupContainer: HTMLElement;
  readonly desktopPanel: boolean;
  readonly onCloseSettled?: () => void;
}) {
  const gt = useGT();
  const router = useRouter();
  const open = useFloatingBotStore((state) => state.open);
  const expanded = useFloatingBotStore((state) => state.expanded);
  const nativeGlassKind = useFloatingBotStore((state) => state.nativeGlassKind);
  const threadRef = scopeThreadRef(target.environmentId, target.threadId);
  const threadKey = scopedThreadKey(threadRef);
  const poppedOut = useThreadPopout(threadRef) !== undefined;
  const shell = useQuietThreadShell(threadRef);
  const status = shell === null ? null : resolveThreadListStatus(shell);

  const stackRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const focusGainedAtRef = useRef(Number.NEGATIVE_INFINITY);
  const pressedSinceFocusRef = useRef(false);
  const pressMovesPanelAt = useStableCallback((target: Element, clientX: number, clientY: number) =>
    floatingBotPressMovesPanel(
      pressTargetAt(
        target,
        stackRef.current,
        boxRef.current?.getBoundingClientRect(),
        clientX,
        clientY,
      ),
      {
        focused: ownerWindow.document.hasFocus(),
        msSinceFocus: performance.now() - focusGainedAtRef.current,
        pressedSinceFocus: pressedSinceFocusRef.current,
      },
    ),
  );
  const editorRef = useRef<ComposerPromptEditorHandle | null>(null);
  const optimisticMessagesRef = useRef<ReadonlyArray<FloatingBotOptimisticMessage>>([]);

  const openSpringRef = useRef<SpringState>({ x: 0, v: 0, target: 0 });
  const rafIdRef = useRef<number | null>(null);
  const geometryRafIdRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number | null>(null);
  const lastGlassFrameRef = useRef<FloatingBotGlassFrame | null>(null);
  const lastIgnoreMouseRef = useRef<boolean | null>(null);
  const pointerRef = useRef<{
    readonly x: number;
    readonly y: number;
    readonly buttons: number;
  } | null>(null);
  const feedFadeRef = useRef<FloatingBotFeedFade>(NO_FLOATING_BOT_FEED_FADE);
  const pointerSessionRef = useRef<PanelDragSession | null>(null);
  const gestureRef = useRef<FloatingBotGesture | null>(null);
  const resizeStartSizeRef = useRef<ReturnType<typeof readFloatingBotContentSize>>(
    Promise.resolve(null),
  );
  const errorTimerRef = useRef<number | null>(null);

  const [hudError, setHudError] = useState<string | null>(null);
  const [expandedImage, setExpandedImage] = useState<ExpandedImagePreview | null>(null);
  const [openedFile, setOpenedFile] = useState<ChatFileAttachment | null>(null);
  const [optimisticByThread, setOptimisticByThread] = useState<
    Readonly<Record<string, ReadonlyArray<FloatingBotOptimisticMessage>>>
  >({});
  const optimisticMessages = optimisticByThread[threadKey] ?? [];

  const clearHudError = useStableCallback(() => {
    if (errorTimerRef.current !== null) {
      ownerWindow.clearTimeout(errorTimerRef.current);
      errorTimerRef.current = null;
    }
    setHudError(null);
  });

  const showHudError = useStableCallback((message: string) => {
    setHudError(message);
    if (errorTimerRef.current !== null) ownerWindow.clearTimeout(errorTimerRef.current);
    errorTimerRef.current = ownerWindow.setTimeout(() => {
      errorTimerRef.current = null;
      setHudError(null);
    }, 5000);
  });

  const endGesture = useStableCallback(() => {
    const gesture = gestureRef.current;
    if (gesture === null) return;
    gestureRef.current = null;
    stackRef.current?.removeAttribute("data-moving");
    window.desktopBridge?.setFloatingBotGesture?.(null);
    if (gesture !== "move") void commitFloatingBotResize(resizeStartSizeRef.current);
  });

  const readIsDark = () => ownerWindow.document.documentElement.classList.contains("dark");
  const readReducedMotion = () =>
    ownerWindow.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

  // Returns whether the box's attribute changed.
  const markPointerInside = useStableCallback((inside: boolean) => {
    if (!inside) stackRef.current?.removeAttribute("data-press-moves");
    const boxElement = boxRef.current;
    if (boxElement === null || boxElement.hasAttribute("data-pointer-inside") === inside) {
      return false;
    }
    boxElement.toggleAttribute("data-pointer-inside", inside);
    return true;
  });

  const syncGlassFrameNow = useStableCallback((openValue: number) => {
    const stack = stackRef.current;
    if (stack === null) return;
    const visuals = computeFloatingBotOpenVisuals(openValue, readReducedMotion());
    stack.style.transform = `translate3d(0, ${visuals.translateY.toFixed(2)}px, 0) scale(${visuals.scale.toFixed(4)})`;
    stack.style.opacity = visuals.opacity.toFixed(4);
    stack.style.pointerEvents = desktopPanel && visuals.opacity > 0.05 ? "auto" : "none";

    if (!desktopPanel) return;

    if (visuals.opacity <= 0.005) {
      const prev = lastGlassFrameRef.current;
      if (
        prev === null ||
        prev.rects.length > 0 ||
        prev.feedRects.length > 0 ||
        prev.interactiveRect !== null
      ) {
        const emptyFrame = emptyFloatingBotGlassFrame(readIsDark());
        lastGlassFrameRef.current = emptyFrame;
        window.desktopBridge?.setFloatingBotFrame?.(emptyFrame);
      }
      return;
    }

    const elements: FloatingBotMeasuredElement[] = [];
    const nodes = stack.querySelectorAll<HTMLElement>("[data-floating-glass-rect]");
    for (const node of nodes) {
      const role = node.getAttribute("data-floating-glass-rect");
      if (!isGlassRole(role)) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0.5 || rect.height <= 0.5) continue;
      const rawRadius = Number(node.getAttribute("data-floating-glass-radius") ?? "16");
      const cornerRadius = Number.isFinite(rawRadius) ? rawRadius : 16;
      elements.push({
        role,
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
        cornerRadius,
      });
    }

    const feedBounds = stack
      .querySelector("[data-floating-bot-feed-viewport]")
      ?.getBoundingClientRect();
    const feedClip =
      feedBounds !== undefined && feedBounds.height > 0
        ? {
            top: feedBounds.top,
            bottom: feedBounds.bottom,
            fade: feedFadeRef.current,
          }
        : null;

    const boxElement = boxRef.current;
    const box = boxElement?.getBoundingClientRect();
    const pointer = pointerRef.current;
    // A scroll, a new bubble or a height toggle moves the content under a resting pointer, and
    // that sends no pointermove.
    if (
      box !== undefined &&
      pointer !== null &&
      pointer.buttons === 0 &&
      gestureRef.current === null &&
      pointerSessionRef.current === null
    ) {
      markPointerInside(
        isClientPointInsideBox(
          pointer.x,
          pointer.y,
          { x: box.left, y: box.top, width: box.width, height: box.height },
          CLICK_THROUGH_APPROACH_PAD_PX,
        ),
      );
      const target = ownerWindow.document.elementFromPoint(pointer.x, pointer.y);
      stack.toggleAttribute(
        "data-press-moves",
        target !== null && pressMovesPanelAt(target, pointer.x, pointer.y),
      );
    }
    const frame = buildFloatingBotGlassFrame({
      elements,
      feedClip,
      box:
        box === undefined
          ? null
          : { x: box.left, y: box.top, width: box.width, height: box.height },
      backdrop:
        box === undefined || boxElement?.hasAttribute("data-pointer-inside") !== true
          ? null
          : {
              x: box.left - BOX_OUTLINE_INSET_PX,
              y: box.top - BOX_OUTLINE_INSET_PX,
              width: box.width + BOX_OUTLINE_INSET_PX * 2,
              height: box.height + BOX_OUTLINE_INSET_PX * 2,
              cornerRadius: BOX_OUTLINE_RADIUS_PX,
            },
      openOpacity: visuals.opacity,
      isDark: readIsDark(),
    });
    lastGlassFrameRef.current = frame;
    window.desktopBridge?.setFloatingBotFrame?.(frame);
  });

  const scheduleGeometrySync = useStableCallback(() => {
    if (!desktopPanel || openSpringRef.current.x <= 0.005) return;
    if (geometryRafIdRef.current !== null || rafIdRef.current !== null) return;
    geometryRafIdRef.current = ownerWindow.requestAnimationFrame(() => {
      geometryRafIdRef.current = null;
      syncGlassFrameNow(openSpringRef.current.x);
    });
  });

  const setPointerInside = useStableCallback((inside: boolean) => {
    if (markPointerInside(inside)) scheduleGeometrySync();
  });

  const syncGeometryNow = useStableCallback(() => {
    if (!desktopPanel || openSpringRef.current.x <= 0.005) return;
    syncGlassFrameNow(openSpringRef.current.x);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies Frame 0 hidden opacity before first paint so bubbles never flash before spring-in
  useLayoutEffect(() => {
    syncGlassFrameNow(openSpringRef.current.x);
  }, [syncGlassFrameNow]);

  const kickSpringLoop = useStableCallback(() => {
    if (rafIdRef.current !== null) return;
    if (geometryRafIdRef.current !== null) {
      ownerWindow.cancelAnimationFrame(geometryRafIdRef.current);
      geometryRafIdRef.current = null;
    }
    lastFrameTimeRef.current = null;
    if (desktopPanel && openSpringRef.current.target > 0 && lastIgnoreMouseRef.current === true) {
      lastIgnoreMouseRef.current = false;
      window.desktopBridge?.setFloatingBotIgnoreMouseEvents?.(false);
    }

    const step = (timestamp: number) => {
      const prev = lastFrameTimeRef.current;
      lastFrameTimeRef.current = timestamp;
      const dt = prev === null ? 1 / 120 : (timestamp - prev) / 1000;
      const spring = openSpringRef.current;

      let settled = false;
      if (readReducedMotion()) {
        spring.x = spring.target;
        spring.v = 0;
        settled = true;
      } else {
        settled = stepSpring(spring, dt, 1.0, 0.22);
      }

      syncGlassFrameNow(spring.x);

      if (settled) {
        rafIdRef.current = null;
        if (spring.target === 0 && spring.x === 0 && !useFloatingBotStore.getState().open) {
          pointerSessionRef.current = null;
          endGesture();
          if (desktopPanel) {
            window.desktopBridge?.setFloatingBotIgnoreMouseEvents?.(false);
            lastIgnoreMouseRef.current = false;
            void window.desktopBridge?.hideFloatingBot?.();
          }
          onCloseSettled?.();
        }
        return;
      }
      rafIdRef.current = ownerWindow.requestAnimationFrame(step);
    };

    rafIdRef.current = ownerWindow.requestAnimationFrame(step);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives interruptible 120fps RK4 open/close spring and focuses the detached composer on open
  useEffect(() => {
    lastIgnoreMouseRef.current = null;
    if (!open) {
      pointerSessionRef.current = null;
      pointerRef.current = null;
      endGesture();
      setPointerInside(false);
    }
    openSpringRef.current.target = open ? 1 : 0;
    kickSpringLoop();
    if (open) {
      const focusTimer = ownerWindow.setTimeout(() => {
        editorRef.current?.focus();
      }, 32);
      return () => ownerWindow.clearTimeout(focusTimer);
    }
    return undefined;
  }, [open, ownerWindow, kickSpringLoop, endGesture, setPointerInside]);

  const shellReady = shell !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the composer once a freshly bootstrapped bot thread mounts its textarea
  useEffect(() => {
    if (!open || !shellReady) return;
    editorRef.current?.focus();
  }, [open, shellReady]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets top-fade geometry state and inline HUD error when switching bot machines
  useEffect(() => {
    if (threadKey.length === 0) return;
    feedFadeRef.current = NO_FLOATING_BOT_FEED_FADE;
    clearHudError();
    scheduleGeometrySync();
  }, [threadKey, clearHudError, scheduleGeometrySync]);

  const geometryTrigger = `${expanded ? "1" : "0"}:${nativeGlassKind}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-measures multi-bubble glass rects when window height toggles or native glass attaches
  useEffect(() => {
    if (geometryTrigger.length > 0 && openSpringRef.current.x > 0) {
      scheduleGeometrySync();
    }
  }, [geometryTrigger, scheduleGeometrySync]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels active rAF loops, timers, drag tracking, and hides the native panel cleanly on abrupt unmount
  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        ownerWindow.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      if (geometryRafIdRef.current !== null) {
        ownerWindow.cancelAnimationFrame(geometryRafIdRef.current);
        geometryRafIdRef.current = null;
      }
      if (errorTimerRef.current !== null) {
        ownerWindow.clearTimeout(errorTimerRef.current);
        errorTimerRef.current = null;
      }
      pointerSessionRef.current = null;
      endGesture();
      if (desktopPanel) {
        window.desktopBridge?.setFloatingBotFrame?.(
          emptyFloatingBotGlassFrame(
            ownerWindow.document.documentElement.classList.contains("dark"),
          ),
        );
        window.desktopBridge?.setFloatingBotIgnoreMouseEvents?.(false);
        void window.desktopBridge?.hideFloatingBot?.();
      }
    };
  }, [ownerWindow, desktopPanel, endGesture]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps native NSGlassEffectView appearance and bubble rects synced across theme changes and window resizes
  useEffect(() => {
    if (!desktopPanel) return;
    const stack = stackRef.current;
    const themeObserver = new MutationObserver(() => {
      if (openSpringRef.current.x > 0) scheduleGeometrySync();
    });
    themeObserver.observe(ownerWindow.document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme-id"],
    });
    const stopResize = stack ? observeResize(stack, scheduleGeometrySync) : null;
    // A window whose top edge moved also moves the box without resizing it, and puts a resting
    // pointer at other client coordinates than the last pointermove gave.
    const onWindowResize = () => {
      pointerRef.current = null;
      scheduleGeometrySync();
    };
    ownerWindow.addEventListener("resize", onWindowResize);
    const domObserver = stack
      ? new MutationObserver(() => {
          if (openSpringRef.current.x > 0) scheduleGeometrySync();
        })
      : null;
    if (domObserver && stack) {
      domObserver.observe(stack, { childList: true, subtree: true });
    }
    return () => {
      themeObserver.disconnect();
      domObserver?.disconnect();
      stopResize?.();
      ownerWindow.removeEventListener("resize", onWindowResize);
    };
  }, [desktopPanel, ownerWindow, scheduleGeometrySync]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles bot.toggle, Esc, Cmd+ArrowUp height toggle, focus sync, and popup click-through
  useEffect(() => {
    const doc = ownerWindow.document;
    const isBotToggleEvent = (event: KeyboardEvent): boolean => {
      const isModifiedDeadKey =
        !event.isComposing &&
        event.key === "Dead" &&
        (event.altKey || event.metaKey || event.ctrlKey);
      if (event.repeat || event.isComposing || (event.keyCode === 229 && !isModifiedDeadKey)) {
        return false;
      }
      const resolved = resolveShortcutCommand(
        event,
        appAtomRegistry.get(primaryServerKeybindingsAtom),
        {
          matchCommand: (candidate) => candidate === "bot.toggle",
        },
      );
      return resolved === "bot.toggle";
    };

    const onCaptureKeyDown = (event: KeyboardEvent) => {
      if (!useFloatingBotStore.getState().open) return;
      const targetEl = isElementOfAnyWindow(event.target) ? event.target : null;
      const insideStack = targetEl !== null && stackRef.current?.contains(targetEl) === true;
      if (!desktopPanel && !insideStack) return;

      if (isBotToggleEvent(event)) {
        event.preventDefault();
        event.stopPropagation();
        closeFloatingBot();
        return;
      }

      if (
        !event.repeat &&
        !event.isComposing &&
        event.keyCode !== 229 &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        (event.key === "ArrowUp" || event.key === "ArrowDown") &&
        !isNonEmptyEditableElement(targetEl)
      ) {
        event.preventDefault();
        setFloatingBotExpanded(event.key === "ArrowUp");
      }
    };

    const onBubbleKeyDown = (event: KeyboardEvent) => {
      if (!useFloatingBotStore.getState().open) return;
      if (event.repeat || event.isComposing || event.keyCode === 229) return;
      const targetEl = isElementOfAnyWindow(event.target) ? event.target : null;
      const insideStack = targetEl !== null && stackRef.current?.contains(targetEl) === true;
      if (!desktopPanel && !insideStack) return;

      if (event.key === "Escape") {
        if (hasOpenPopup(doc) || event.defaultPrevented) return;
        event.preventDefault();
        closeFloatingBot();
      }
    };

    const setIgnoreMouse = (ignore: boolean) => {
      if (!ignore && lastIgnoreMouseRef.current === false) return;
      lastIgnoreMouseRef.current = ignore;
      window.desktopBridge?.setFloatingBotIgnoreMouseEvents?.(ignore);
    };

    const clearStaleGesture = () => {
      pointerSessionRef.current = null;
      endGesture();
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!desktopPanel || !useFloatingBotStore.getState().open) return;
      pointerRef.current = { x: event.clientX, y: event.clientY, buttons: event.buttons };
      if (event.buttons === 0) clearStaleGesture();
      const held = gestureRef.current !== null || pointerSessionRef.current !== null;
      const inside = isClientPointInsideBox(
        event.clientX,
        event.clientY,
        lastGlassFrameRef.current?.interactiveRect ?? null,
        CLICK_THROUGH_APPROACH_PAD_PX,
      );
      setPointerInside(held || inside);
      // Settled on hover only: a press keeps the cursor it started with until the move begins.
      if (!held && event.buttons === 0) {
        stackRef.current?.toggleAttribute(
          "data-press-moves",
          isElementOfAnyWindow(event.target) &&
            pressMovesPanelAt(event.target, event.clientX, event.clientY),
        );
      }
      if (held || event.buttons !== 0) {
        setIgnoreMouse(false);
        return;
      }
      if (popupContainer.childElementCount > 0 && hasOpenPopup(doc)) {
        setIgnoreMouse(false);
        return;
      }
      if (rafIdRef.current !== null) {
        setIgnoreMouse(false);
        return;
      }
      if (lastGlassFrameRef.current === null) return;
      setIgnoreMouse(!inside);
    };

    const onWindowPointerUp = () => {
      if (desktopPanel) clearStaleGesture();
    };
    const onPointerLeave = () => {
      lastIgnoreMouseRef.current = null;
      pointerRef.current = null;
      setPointerInside(false);
    };
    const onWindowFocus = () => {
      focusGainedAtRef.current = performance.now();
      pressedSinceFocusRef.current = false;
      if (!desktopPanel || !useFloatingBotStore.getState().open) return;
      const active = doc.activeElement;
      if (active === null || active === doc.body || active === doc.documentElement) {
        editorRef.current?.focus();
      }
    };
    const onWindowBlur = () => {
      if (gestureRef.current === null) pointerSessionRef.current = null;
    };

    const popupObserver = desktopPanel
      ? new MutationObserver(() => {
          if (
            useFloatingBotStore.getState().open &&
            popupContainer.childElementCount > 0 &&
            hasOpenPopup(doc)
          ) {
            setIgnoreMouse(false);
          }
        })
      : null;
    popupObserver?.observe(popupContainer, { childList: true, subtree: true, attributes: true });

    ownerWindow.addEventListener("keydown", onCaptureKeyDown, true);
    ownerWindow.addEventListener("keydown", onBubbleKeyDown);
    ownerWindow.addEventListener("focus", onWindowFocus);
    ownerWindow.addEventListener("blur", onWindowBlur);
    if (desktopPanel) {
      ownerWindow.addEventListener("pointermove", onPointerMove);
      ownerWindow.addEventListener("pointerup", onWindowPointerUp);
      doc.documentElement.addEventListener("pointerleave", onPointerLeave);
    }
    return () => {
      popupObserver?.disconnect();
      ownerWindow.removeEventListener("keydown", onCaptureKeyDown, true);
      ownerWindow.removeEventListener("keydown", onBubbleKeyDown);
      ownerWindow.removeEventListener("focus", onWindowFocus);
      ownerWindow.removeEventListener("blur", onWindowBlur);
      if (desktopPanel) {
        ownerWindow.removeEventListener("pointermove", onPointerMove);
        ownerWindow.removeEventListener("pointerup", onWindowPointerUp);
        doc.documentElement.removeEventListener("pointerleave", onPointerLeave);
      }
    };
  }, [ownerWindow, popupContainer, desktopPanel, endGesture, setPointerInside, pressMovesPanelAt]);

  // A menu opened from the dock is its child in React, so its events arrive here, but it is not
  // inside the dock's element. Capturing the pointer for it would swallow the click on its item.
  const isDockSurface = (
    event: ReactPointerEvent<HTMLDivElement> | ReactMouseEvent<HTMLDivElement>,
  ) => {
    const targetEl = isElementOfAnyWindow(event.target) ? event.target : null;
    return (
      targetEl !== null &&
      event.currentTarget.contains(targetEl) &&
      targetEl.closest(DOCK_CONTROL_SELECTOR) === null
    );
  };

  // The air inside the box moves the panel like a dock's bare surface, and so does a message for
  // the press that brings the panel into focus. Controls keep their clicks, a focused panel's
  // messages their selection, and the feed its scrollbar, which lies outside the box.
  const pressMovesPanel = (event: ReactPointerEvent<HTMLDivElement>) =>
    isElementOfAnyWindow(event.target) &&
    event.currentTarget.contains(event.target) &&
    pressMovesPanelAt(event.target, event.clientX, event.clientY);

  const startPanelDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (desktopPanel && lastIgnoreMouseRef.current !== false) {
      lastIgnoreMouseRef.current = false;
      window.desktopBridge?.setFloatingBotIgnoreMouseEvents?.(false);
    }
    pointerSessionRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dragging: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleDockPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button === 0 && isDockSurface(event)) startPanelDrag(event);
  };

  const handleStackPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const moves = pressMovesPanel(event);
    pressedSinceFocusRef.current = true;
    // A hand set before the focus can still show over the text this press selects.
    if (!moves) stackRef.current?.removeAttribute("data-press-moves");
    if (event.button !== 0 || !moves) return;
    startPanelDrag(event);
    // The cancelled press keeps the composer's focus, so it would also keep a bubble's selection.
    const selection = ownerWindow.getSelection();
    const focused = ownerWindow.document.activeElement;
    if (
      selection !== null &&
      !selection.isCollapsed &&
      focused?.matches("textarea, input, [contenteditable='true']") !== true
    ) {
      selection.removeAllRanges();
    }
  };

  const handlePanelDragMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const session = pointerSessionRef.current;
    if (session === null || session.pointerId !== event.pointerId || session.dragging) return;
    if (!desktopPanel) return;
    const distance = Math.hypot(event.clientX - session.startX, event.clientY - session.startY);
    if (distance < DRAG_THRESHOLD_PX) return;
    session.dragging = true;
    gestureRef.current = "move";
    stackRef.current?.setAttribute("data-moving", "");
    window.desktopBridge?.setFloatingBotGesture?.("move");
  };

  const finishPanelDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const session = pointerSessionRef.current;
    if (session === null || session.pointerId !== event.pointerId) return;
    pointerSessionRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (session.dragging) endGesture();
  };

  const handleResizePointerDown =
    (edge: FloatingBotResizeEdge) => (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      resizeStartSizeRef.current = readFloatingBotContentSize();
      gestureRef.current = edge;
      window.desktopBridge?.setFloatingBotGesture?.(edge);
      event.currentTarget.setPointerCapture(event.pointerId);
    };

  const finishResizePointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (gestureRef.current === null || gestureRef.current === "move") return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    endGesture();
  };

  const handleDockDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!isDockSurface(event)) return;
    setFloatingBotExpanded(!useFloatingBotStore.getState().expanded);
  };
  const dockDragHandlers: FloatingBotDockDragHandlers = {
    onPointerDown: handleDockPointerDown,
    onPointerMove: handlePanelDragMove,
    onPointerUp: finishPanelDrag,
    onPointerCancel: finishPanelDrag,
    onLostPointerCapture: finishPanelDrag,
    onDoubleClick: handleDockDoubleClick,
  };

  const openInMainApp = () => {
    closeFloatingBot();
    void window.desktopBridge?.revealWindow();
    openBotPane(router);
  };

  const toggleExpanded = () => {
    setFloatingBotExpanded(!useFloatingBotStore.getState().expanded);
  };

  // The panel is small, so a preview fills the panel; closing it hands the keys back to the dock.
  const closePreview = useStableCallback(() => {
    setExpandedImage(null);
    setOpenedFile(null);
    ownerWindow.setTimeout(() => editorRef.current?.focus(), 0);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the blob previews of the messages sent from this panel when it goes away
  useEffect(
    () => () => {
      revokeOptimisticPreviews(optimisticMessagesRef.current);
      optimisticMessagesRef.current = [];
    },
    [],
  );

  const releaseOptimisticMessages = (messageIds: ReadonlySet<string>) => {
    revokeOptimisticPreviews(
      optimisticMessagesRef.current.filter((message) => messageIds.has(message.id)),
    );
    optimisticMessagesRef.current = optimisticMessagesRef.current.filter(
      (message) => !messageIds.has(message.id),
    );
  };

  const addOptimisticMessage = useStableCallback(
    (targetThreadKey: string, message: FloatingBotOptimisticMessage) => {
      optimisticMessagesRef.current = [...optimisticMessagesRef.current, message];
      setOptimisticByThread((current) => ({
        ...current,
        [targetThreadKey]: [...(current[targetThreadKey] ?? []), message],
      }));
    },
  );

  const removeOptimisticMessage = useStableCallback(
    (targetThreadKey: string, messageId: string) => {
      releaseOptimisticMessages(new Set([messageId]));
      setOptimisticByThread((current) => {
        const existing = current[targetThreadKey];
        if (!existing) return current;
        const next = existing.filter((item) => item.id !== messageId);
        if (next.length === existing.length) return current;
        return {
          ...current,
          [targetThreadKey]: next,
        };
      });
    },
  );

  const pruneOptimisticMessages = useStableCallback((messageIds: ReadonlyArray<string>) => {
    const committed = new Set(messageIds);
    // A sent bubble keeps showing its local previews, so they are released with the panel.
    setOptimisticByThread((current) => {
      const existing = current[threadKey];
      if (!existing || existing.length === 0) return current;
      const next = existing.filter((item) => !committed.has(item.id));
      if (next.length === existing.length) return current;
      return {
        ...current,
        [threadKey]: next,
      };
    });
  });

  const menu = (
    <FloatingBotMenu
      threadRef={threadRef}
      environmentId={target.environmentId}
      status={status}
      expanded={expanded}
      onToggleExpanded={toggleExpanded}
      onOpenMain={openInMainApp}
    />
  );
  const closeButton = <FloatingBotCloseButton onClose={closeFloatingBot} />;
  const dockBar = (
    <FloatingBotDockBar
      draggable={desktopPanel}
      dragHandlers={dockDragHandlers}
      menu={menu}
      closeButton={closeButton}
    />
  );

  return (
    <div
      className={cn(
        "relative select-none",
        desktopPanel
          ? "absolute inset-0 overflow-hidden bg-transparent"
          : "pointer-events-none h-full w-full",
      )}
      inert={!open || undefined}
    >
      <div
        ref={stackRef}
        role="dialog"
        aria-label={gt`Floating bot`}
        data-slot="floating-bot-air-stack"
        data-floating-bot-surface=""
        data-expanded={expanded ? "true" : "false"}
        data-native-glass={nativeGlassKind}
        onPointerDown={handleStackPointerDown}
        onPointerMove={handlePanelDragMove}
        onPointerUp={finishPanelDrag}
        onPointerCancel={finishPanelDrag}
        onLostPointerCapture={finishPanelDrag}
        className={cn(
          "relative isolate flex h-full w-full flex-col gap-1.5 text-foreground outline-none will-change-[transform,opacity]",
          !desktopPanel && "px-3 py-1.5",
        )}
        style={desktopPanel ? { padding: PANEL_PADDING } : undefined}
      >
        {desktopPanel ? (
          <div
            ref={boxRef}
            aria-hidden
            className="pointer-events-none absolute"
            style={{ inset: PANEL_PADDING }}
          >
            <div className="floating-bot-box-outline" />
            {RESIZE_HANDLES.map(({ edge, className }) => (
              <div
                key={className}
                data-floating-bot-resize={edge}
                onPointerDown={handleResizePointerDown(edge)}
                onPointerUp={finishResizePointer}
                onPointerCancel={finishResizePointer}
                onLostPointerCapture={finishResizePointer}
                className={cn("pointer-events-auto absolute z-10", className)}
              />
            ))}
          </div>
        ) : null}
        {desktopPanel ? (
          // Its surface is the box's air, so the stack's press handler moves the panel from it.
          <div
            data-slot="floating-bot-drag-bar"
            className="floating-bot-glass-island floating-bot-drag-bar absolute z-5 flex items-center rounded-full px-2.5"
            style={{
              top: FLOATING_BOT_CONTENT_INSETS.top,
              left: FLOATING_BOT_CONTENT_INSETS.left,
              right: FLOATING_BOT_CONTENT_INSETS.right,
              height: DRAG_BAR_HEIGHT_PX,
            }}
          >
            <FloatingBotCloseButton onClose={closeFloatingBot} tooltipSide="bottom" />
            <span
              aria-hidden
              className="absolute left-1/2 h-1 w-8 -translate-x-1/2 rounded-full bg-muted-foreground/35"
            />
          </div>
        ) : null}
        {poppedOut ? (
          <>
            <div
              data-floating-glass-rect="bubble"
              data-floating-glass-radius="16"
              className="floating-bot-glass-island pointer-events-auto flex flex-1 items-center justify-center rounded-2xl p-3"
            >
              <PoppedOutThreadState threadRef={threadRef} />
            </div>
            {dockBar}
          </>
        ) : shell === null ? (
          <>
            <FloatingBotBootstrapState target={target} threadRef={threadRef} />
            {dockBar}
          </>
        ) : (
          <FloatingBotFeed
            key={`feed:${threadKey}`}
            threadRef={threadRef}
            open={open}
            desktopPanel={desktopPanel}
            keepPlace
            optimisticMessages={optimisticMessages}
            working={status === "working" || status === "preparing"}
            onPruneOptimisticMessages={pruneOptimisticMessages}
            onExpandImage={setExpandedImage}
            onOpenFile={setOpenedFile}
            fadeRef={feedFadeRef}
            onGeometryChange={scheduleGeometrySync}
            onGeometryFrame={syncGeometryNow}
            startInset={desktopPanel ? DRAG_BAR_HEIGHT_PX : 0}
            dock={
              <>
                {hudError !== null ? (
                  <div
                    role="alert"
                    data-floating-glass-rect="pending"
                    data-floating-glass-radius="12"
                    className="floating-bot-glass-island floating-bot-bubble-error pointer-events-auto flex shrink-0 items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-2xs text-error-foreground"
                  >
                    <AlertCircleIcon aria-hidden className="size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 wrap-anywhere">{hudError}</span>
                    <button
                      type="button"
                      aria-label={gt`Dismiss error`}
                      onClick={clearHudError}
                      className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-md opacity-75 hover:bg-foreground/10 hover:opacity-100"
                    >
                      <XIcon className="size-3" />
                    </button>
                  </div>
                ) : null}
                <FloatingBotPendingRequests threadRef={threadRef} onError={showHudError} />
                <BotQuestionCards botRef={threadRef} floating />
                <FloatingBotComposer
                  threadRef={threadRef}
                  status={status}
                  editorRef={editorRef}
                  draggable={desktopPanel}
                  dragHandlers={dockDragHandlers}
                  menu={menu}
                  closeButton={closeButton}
                  onOptimisticMessage={addOptimisticMessage}
                  onRemoveOptimisticMessage={removeOptimisticMessage}
                  onExpandImage={setExpandedImage}
                  onOpenFile={setOpenedFile}
                  onError={showHudError}
                  onGeometryChange={scheduleGeometrySync}
                />
              </>
            }
          />
        )}
      </div>
      {expandedImage !== null ? (
        <ExpandedImageDialog
          key={expandedImageKey(expandedImage)}
          preview={expandedImage}
          onClose={closePreview}
        />
      ) : null}
      {openedFile !== null ? (
        <AttachmentFilePreviewDialog
          key={openedFile.id}
          name={openedFile.name}
          mimeType={openedFile.mimeType}
          sizeBytes={openedFile.sizeBytes}
          asset={{ environmentId: target.environmentId, attachmentId: openedFile.id }}
          onClose={closePreview}
        />
      ) : null}
    </div>
  );
}

function FloatingBotBootstrapState({
  target,
  threadRef,
}: {
  readonly target: BotTarget;
  readonly threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const messages = useMessages();
  const threadKey = scopedThreadKey(threadRef);
  const failure = useBotPaneStore((state) =>
    state.creation?.threadKey === threadKey ? state.creation.failure : null,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ensures the bot thread exists on its machine the first time the floating bot mounts
  useEffect(() => {
    createBotThread(target);
  }, [target]);

  return (
    <div
      data-floating-glass-rect="bubble"
      data-floating-glass-radius="16"
      className="floating-bot-glass-island pointer-events-auto mt-auto rounded-2xl p-3"
    >
      {failure === null ? (
        <div className="flex items-center justify-center py-4">
          <Spinner size="sm" tone="muted" />
        </div>
      ) : (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyTitle>
              <T>Could not start the bot</T>
            </EmptyTitle>
            <EmptyDescription>
              {failure.kind === "no-model" ? (
                <T>This machine has no model to run it. Set up a provider in Settings.</T>
              ) : (
                (thrownErrorMessage(failure.error, messages) ?? gt`An error occurred.`)
              )}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="flex-row justify-center">
            <Button size="xs" onClick={() => createBotThread(target)}>
              <T>Try again</T>
            </Button>
          </EmptyContent>
        </Empty>
      )}
    </div>
  );
}
