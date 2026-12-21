import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  FLOATING_BOT_CONTENT_INSETS,
  FLOATING_BOT_DEFAULT_CONTENT_SIZE,
  type FloatingBotGesture,
  type FloatingBotGlassFrame,
  type FloatingBotInteractiveRect,
  type FloatingBotResizeEdge,
  type FloatingBotStash,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { type NavigateOptions, RouterContextProvider, useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { AlertCircleIcon, BotIcon, XIcon } from "lucide-react";
import {
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { createBotThread, openBotPane, toggleBotPane, useBotPaneStore } from "../botPane";
import { composerDraftHasUserContent, useComposerDraftStore } from "../composerDraftStore";
import { isElectron } from "../env";
import {
  closeFloatingBot,
  commitFloatingBotResize,
  destroyFloatingBotSurface,
  ensureFloatingBotSurface,
  focusedFloatingBotWindow,
  getFloatingBotHeadroom,
  markFloatingBotClosed,
  readFloatingBotContentSize,
  setFloatingBotComposerOnly,
  setFloatingBotExpanded,
  setFloatingBotWorkOpen,
  stashFloatingBot,
  subscribeFloatingBotHeadroom,
  toggleFloatingBot,
  toggleFloatingBotWork,
  unstashFloatingBot,
  useFloatingBotStore,
  type FloatingBotSurface,
} from "../floatingBotStore";
import { SideThreadPanelContext } from "../hooks/useSideThreadTrigger";
import { useStableCallback } from "../hooks/useStableCallback";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../keybindings";
import {
  botToggleAcceleratorFromKeybindings,
  buildFloatingBotGlassFrame,
  computeFloatingBotOpenVisuals,
  computeFloatingBotStashVisuals,
  emptyFloatingBotGlassFrame,
  floatingBotFitWaitMs,
  floatingBotPressMovesPanel,
  floatingBotTargetContentSize,
  isFloatingBotCloseShortcut,
  isFloatingBotHistoryInactive,
  NO_FLOATING_BOT_FEED_FADE,
  nextFloatingBotFit,
  resolveFloatingBotHistoryOpacity,
  resolveFloatingBotWorkLayout,
  stepSpring,
  type FloatingBotFeedFade,
  type FloatingBotFit,
  type FloatingBotHistoryActivity,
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
import { isInsideKeybindingCapture } from "../shortcuts/dispatcher";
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
  resolveStatusDotClass,
  type FloatingBotDockDragHandlers,
} from "./floatingBot/FloatingBotDock";
import { FloatingBotFeed } from "./floatingBot/FloatingBotFeed";
import { FloatingBotPendingRequests } from "./floatingBot/FloatingBotPendingRequests";
import {
  FloatingBotWorkSidebar,
  FloatingBotWorkToggleButton,
} from "./floatingBot/FloatingBotWorkSidebar";
import type { FloatingBotOptimisticMessage } from "./floatingBot/floatingBotTimeline";
import { useBotBubbleThemeStyle } from "./floatingBot/useBotBubbleThemeStyle";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { PortalContainerContext } from "./ui/portal-container";
import { SharedTooltipProvider } from "./ui/shared-tooltip";
import { Spinner } from "./ui/spinner";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { keybindingSearchAnchorId } from "./settings/settingsSearch";

const DRAG_THRESHOLD_PX = 3;
const DRAG_BAR_HEIGHT_PX = 28;
const COMPOSER_ONLY_GAP_PX = 6;
const UNFOLD_HEADROOM_FALLBACK_MS = 100;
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
// Keep in step with `.floating-bot-box-outline` in index.css: 20px dock corner + 6px inset = 26px.
const BOX_OUTLINE_INSET_PX = 6;
const BOX_OUTLINE_RADIUS_PX = 26;
const HISTORY_FADE_RESPONSE_SECONDS = 0.18;
const PANEL_PADDING = `${FLOATING_BOT_CONTENT_INSETS.top}px ${FLOATING_BOT_CONTENT_INSETS.right}px ${FLOATING_BOT_CONTENT_INSETS.bottom}px ${FLOATING_BOT_CONTENT_INSETS.left}px`;
// The panel lays the whole box out, but a window that shows only its bottom cuts its top off:
// what the box shows, its outline and its drag bar start that much lower.
const SHOWN_BOX_TOP = `calc(${FLOATING_BOT_CONTENT_INSETS.top}px + var(--floating-bot-cut, 0px))`;
const SHOWN_BOX_INSET = `${SHOWN_BOX_TOP} ${FLOATING_BOT_CONTENT_INSETS.right}px ${FLOATING_BOT_CONTENT_INSETS.bottom}px ${FLOATING_BOT_CONTENT_INSETS.left}px`;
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
const STASH_BUTTON_SIZE_PX = 40;
// Between the stash button and the screen edge the islands' box landed against.
const STASH_EDGE_GAP_PX = 6;

/** The stash button's center in the islands' box, as CSS lengths. */
function stashButtonCenter(stash: FloatingBotStash): { readonly x: string; readonly y: string } {
  const offset = `${STASH_EDGE_GAP_PX + STASH_BUTTON_SIZE_PX / 2}px`;
  return {
    x: stash.x === "left" ? offset : stash.x === "right" ? `calc(100% - ${offset})` : "50%",
    y: stash.y === "top" ? offset : stash.y === "bottom" ? `calc(100% - ${offset})` : "50%",
  };
}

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
  if (
    island.matches(FLOATING_BOT_DOCK_SELECTOR) ||
    island.getAttribute("data-floating-glass-rect") === "panel"
  ) {
    return "other";
  }
  return "message";
}

function isGlassRole(value: string | null): value is FloatingBotMeasuredElement["role"] {
  return value === "bubble" || value === "pending" || value === "composer" || value === "panel";
}

function resolveGlassCornerRadius(
  node: HTMLElement | null,
  fallback: number,
  ownerWindow: Window,
): number {
  if (node === null) return fallback;
  const computed = Number.parseFloat(ownerWindow.getComputedStyle(node).borderBottomLeftRadius);
  // Cap Tailwind v4's `rounded-full` (`calc(infinity * 1px)`) under AppKit's frame limit.
  return Number.isFinite(computed) && computed > 0 ? Math.min(computed, 999) : fallback;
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
  const gt = useGT();
  const router = useRouter();
  const target = useAtomValue(botTargetAtom);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const surface = useFloatingBotStore((state) => state.surface);
  const open = useFloatingBotStore((state) => state.open);
  const mounted = useFloatingBotStore((state) => state.mounted);
  const hasTarget = target !== null;
  const shortcutAccelerator = hasTarget ? botToggleAcceleratorFromKeybindings(keybindings) : null;
  const shortcutLabel = shortcutLabelForCommand(keybindings, "bot.toggle") ?? shortcutAccelerator;
  const shortcutGenerationRef = useRef(0);
  const lastFailedShortcutRef = useRef<string | null>(null);
  const failedShortcutToastIdRef = useRef<ReturnType<typeof toastManager.add> | null>(null);

  const dismissFailedShortcutToast = useStableCallback(() => {
    if (failedShortcutToastIdRef.current !== null) {
      toastManager.close(failedShortcutToastIdRef.current);
      failedShortcutToastIdRef.current = null;
    }
  });

  const notifyShortcutUnavailable = useStableCallback((accelerator: string) => {
    if (lastFailedShortcutRef.current === accelerator) return;
    lastFailedShortcutRef.current = accelerator;
    dismissFailedShortcutToast();
    const shortcut = shortcutLabel ?? accelerator;
    const toastId = toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: gt`Bot shortcut unavailable`,
        description: gt`${{ shortcut }} is already in use by another app, so the global bot shortcut could not be registered.`,
        timeout: 12_000,
        actionProps: {
          children: gt`Change shortcut`,
          onClick: () => {
            dismissFailedShortcutToast();
            void router.navigate({
              to: "/settings/keybindings",
              hash: keybindingSearchAnchorId("bot.toggle"),
            });
          },
        },
        data: {
          onClose: () => {
            if (failedShortcutToastIdRef.current === toastId) {
              failedShortcutToastIdRef.current = null;
            }
          },
        },
      }),
    );
    failedShortcutToastIdRef.current = toastId;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers Electron global shortcut listener and cleans up pre-warmed NSPanel on unmount
  useEffect(() => {
    if (!isElectron) return;
    const stopToggle = window.desktopBridge?.onBotShortcut?.((shortcutTarget) => {
      if (shortcutTarget === "floating" || shortcutTarget === "floating-elsewhere") {
        const { open, stash } = useFloatingBotStore.getState();
        if (
          open &&
          (stash !== null ||
            shortcutTarget === "floating-elsewhere" ||
            focusedFloatingBotWindow() === undefined)
        ) {
          unstashFloatingBot();
          void window.desktopBridge?.showFloatingBot?.();
          return;
        }
        void toggleFloatingBot();
        return;
      }
      if (isInsideKeybindingCapture(document.activeElement)) return;
      toggleBotPane(router);
      // A pop-out had the focus, so the pane is in the main window behind it.
      if (!document.hasFocus()) void window.desktopBridge?.revealWindow();
    });
    return () => {
      shortcutGenerationRef.current += 1;
      lastFailedShortcutRef.current = null;
      dismissFailedShortcutToast();
      stopToggle?.();
      destroyFloatingBotSurface();
    };
  }, [dismissFailedShortcutToast, router]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pre-warms the hidden NSPanel once a bot machine is available so Alt+` opens immediately
  useEffect(() => {
    if (!isElectron || !hasTarget) return;
    void ensureFloatingBotSurface();
  }, [hasTarget]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps Electron's global bot shortcut aligned with the user's resolved bot.toggle keybinding and warns when another app owns it
  useEffect(() => {
    if (!isElectron || typeof window.desktopBridge?.setFloatingBotShortcut !== "function") return;
    const generation = ++shortcutGenerationRef.current;
    void window.desktopBridge
      .setFloatingBotShortcut(shortcutAccelerator)
      .then((registered) => {
        if (generation !== shortcutGenerationRef.current) return;
        if (shortcutAccelerator === null || registered) {
          lastFailedShortcutRef.current = null;
          dismissFailedShortcutToast();
          return;
        }
        notifyShortcutUnavailable(shortcutAccelerator);
      })
      .catch(() => undefined);
  }, [dismissFailedShortcutToast, notifyShortcutUnavailable, shortcutAccelerator]);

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
  if (surface !== null) {
    return <FloatingBotPortalWindow surface={surface} target={target} />;
  }
  if (isElectron) return null;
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
  const workAutoWidened = useFloatingBotStore((state) => state.workAutoWidened);
  const workAutoHeightened = useFloatingBotStore((state) => state.workAutoHeightened);
  const content = floatingBotTargetContentSize(FLOATING_BOT_DEFAULT_CONTENT_SIZE, expanded, {
    workAutoWidened,
    workAutoHeightened,
  });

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
  /** The press began on the stash button, which opens the panel by a click or by a drag. */
  readonly onStashButton: boolean;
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
  const botBubbleThemeStyle = useBotBubbleThemeStyle();
  const open = useFloatingBotStore((state) => state.open);
  const expanded = useFloatingBotStore((state) => state.expanded);
  const composerOnly = useFloatingBotStore((state) => state.composerOnly);
  const workOpen = useFloatingBotStore((state) => state.workOpen);
  const isComposerOnly = desktopPanel && composerOnly;
  const nativeGlassKind = useFloatingBotStore((state) => state.nativeGlassKind);
  const stash = useFloatingBotStore((state) => state.stash);
  // What the stash spring last settled on. Both the panel and the button stay mounted between.
  const [stashView, setStashView] = useState<FloatingBotStash | null>(null);
  const buttonStash = stash ?? stashView;
  const panelMounted = stash === null || stashView === null;
  const threadRef = scopeThreadRef(target.environmentId, target.threadId);
  const threadKey = scopedThreadKey(threadRef);
  const poppedOut = useThreadPopout(threadRef) !== undefined;
  const shell = useQuietThreadShell(threadRef);
  const status = shell === null ? null : resolveThreadListStatus(shell);

  const stackRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const feedRevealRef = useRef<HTMLDivElement>(null);
  const stashButtonRef = useRef<HTMLButtonElement>(null);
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
  const stashSpringRef = useRef<SpringState>({ x: 0, v: 0, target: 0 });
  const unfoldSpringRef = useRef<SpringState>({
    x: isComposerOnly ? 0 : 1,
    v: 0,
    target: isComposerOnly ? 0 : 1,
  });
  const historyOpacitySpringRef = useRef<SpringState>({ x: 1, v: 0, target: 1 });
  const windowFocusedRef = useRef(true);
  const pointerPressedRef = useRef(false);
  const previewOpenRef = useRef(false);
  const prevComposerOnlyRef = useRef(isComposerOnly);
  const waitingForUnfoldHeadroomRef = useRef(false);
  const unfoldWaitTimerRef = useRef<number | null>(null);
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
  // Where the main process landed a throw while this page still held its move.
  const landedStashRef = useRef<FloatingBotStash | null>(null);
  const resizeStartSizeRef = useRef<ReturnType<typeof readFloatingBotContentSize>>(
    Promise.resolve(null),
  );
  const errorTimerRef = useRef<number | null>(null);

  const [hudError, setHudError] = useState<string | null>(null);
  const [expandedImage, setExpandedImage] = useState<ExpandedImagePreview | null>(null);
  const [openedFile, setOpenedFile] = useState<ChatFileAttachment | null>(null);
  const [jump, setJump] = useState<{ readonly itemId: string } | null>(null);
  const [panelWidth, setPanelWidth] = useState(() => {
    const state = useFloatingBotStore.getState();
    return floatingBotTargetContentSize(state.size, state.expanded, {
      workAutoWidened: state.workAutoWidened,
      workAutoHeightened: state.workAutoHeightened,
    }).width;
  });
  const [optimisticByThread, setOptimisticByThread] = useState<
    Readonly<Record<string, ReadonlyArray<FloatingBotOptimisticMessage>>>
  >({});
  const optimisticMessages = optimisticByThread[threadKey] ?? [];
  const workLayout = resolveFloatingBotWorkLayout(panelWidth, workOpen && !isComposerOnly);
  const narrowWorkOverlayRef = useRef(workLayout.narrowOverlay);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps narrow-overlay state readable inside imperative rAF glass sync and Escape handler
  useLayoutEffect(() => {
    narrowWorkOverlayRef.current = workLayout.narrowOverlay;
  }, [workLayout.narrowOverlay]);

  const fitRef = useRef<FloatingBotFit | null>(null);
  const fitTimerRef = useRef<number | null>(null);
  // Counts the waits for the window to follow the conversation that ran out; each refits it.
  const [fitWaitsDone, setFitWaitsDone] = useState(0);
  const draftHasContent = useComposerDraftStore((store) =>
    composerDraftHasUserContent(store.getComposerDraft(threadRef)),
  );
  const active =
    status === "working" ||
    status === "preparing" ||
    optimisticMessages.length > 0 ||
    draftHasContent;
  // Previews and the work sidebar need the whole box height, and a stash button sits against its edge.
  const holdsWholeBox =
    poppedOut ||
    expandedImage !== null ||
    openedFile !== null ||
    buttonStash !== null ||
    workLayout.sidebarVisible;

  /** How much of the box, from its bottom, the window shows; null for the whole box. */
  const fitWindowHeight = useStableCallback(
    (stack: HTMLElement, composerOnlyHeight: number | null): number | null => {
      if (!useFloatingBotStore.getState().open) return fitRef.current?.height ?? null;
      // A window resize can arrive before its headroom IPC, briefly collapsing the box to 0px.
      if (boxRef.current !== null && boxRef.current.offsetHeight <= 0) {
        return fitRef.current?.height ?? null;
      }
      const popupOpen = popupContainer.childElementCount > 0 && hasOpenPopup(ownerWindow.document);
      const resizing = gestureRef.current !== null && gestureRef.current !== "move";
      const input = isComposerOnly
        ? {
            contentHeight:
              composerOnlyHeight === null || holdsWholeBox || popupOpen ? null : composerOnlyHeight,
            active: false,
            loadingHistory: false,
            resizing,
            immediateGrow: true,
            now: performance.now(),
          }
        : (() => {
            const content = stack.querySelector<HTMLElement>("[data-floating-bot-feed-content]");
            return {
              contentHeight:
                content === null || holdsWholeBox || popupOpen ? null : content.offsetHeight,
              active,
              loadingHistory: content?.hasAttribute("data-loading-history") === true,
              resizing,
              now: performance.now(),
            };
          })();
      const fit = nextFloatingBotFit(fitRef.current, input);
      fitRef.current = fit;
      if (fitTimerRef.current !== null) ownerWindow.clearTimeout(fitTimerRef.current);
      const waitMs = floatingBotFitWaitMs(fit, input);
      fitTimerRef.current =
        waitMs === null
          ? null
          : ownerWindow.setTimeout(() => {
              fitTimerRef.current = null;
              setFitWaitsDone((count) => count + 1);
            }, waitMs);
      return fit.height;
    },
  );

  const clearUnfoldWait = useStableCallback(() => {
    waitingForUnfoldHeadroomRef.current = false;
    if (unfoldWaitTimerRef.current !== null) {
      ownerWindow.clearTimeout(unfoldWaitTimerRef.current);
      unfoldWaitTimerRef.current = null;
    }
  });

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

  const readIsDark = () => ownerWindow.document.documentElement.classList.contains("dark");
  const readReducedMotion = () =>
    ownerWindow.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

  const isLayoutSpringActive = useStableCallback(() => {
    const openSpring = openSpringRef.current;
    const stashSpring = stashSpringRef.current;
    return (
      openSpring.x !== openSpring.target ||
      openSpring.v !== 0 ||
      stashSpring.x !== stashSpring.target ||
      stashSpring.v !== 0
    );
  });

  const readHistoryActivity = (): FloatingBotHistoryActivity => ({
    desktopPanel,
    open: useFloatingBotStore.getState().open,
    windowFocused: windowFocusedRef.current,
    pointerInside: boxRef.current?.hasAttribute("data-pointer-inside") === true,
    pointerActive:
      pointerPressedRef.current ||
      gestureRef.current !== null ||
      pointerSessionRef.current !== null ||
      (pointerRef.current !== null && pointerRef.current.buttons !== 0),
    popupOpen:
      previewOpenRef.current ||
      (popupContainer.childElementCount > 0 && hasOpenPopup(ownerWindow.document)),
  });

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

  const syncHistorySpringState = useStableCallback((): "snapped" | "animate" | "unchanged" => {
    const activity = readHistoryActivity();
    const inactive = isFloatingBotHistoryInactive(activity);
    const target = resolveFloatingBotHistoryOpacity(activity);
    stackRef.current?.toggleAttribute("data-history-inactive", inactive);
    const spring = historyOpacitySpringRef.current;
    const targetChanged = spring.target !== target;
    spring.target = target;
    if (target >= 1) {
      const changed = targetChanged || spring.x !== 1 || spring.v !== 0;
      spring.x = 1;
      spring.v = 0;
      return changed ? "snapped" : "unchanged";
    }
    if (readReducedMotion()) {
      const changed = targetChanged || spring.x !== target || spring.v !== 0;
      spring.x = target;
      spring.v = 0;
      return changed ? "snapped" : "unchanged";
    }
    return spring.x !== target || spring.v !== 0 ? "animate" : "unchanged";
  });

  const syncGlassFrameNow = useStableCallback((openValue: number): boolean => {
    const stack = stackRef.current;
    if (stack === null) return false;
    const visuals = computeFloatingBotOpenVisuals(openValue, readReducedMotion());
    stack.style.transform = `translate3d(0, ${visuals.translateY.toFixed(2)}px, 0) scale(${visuals.scale.toFixed(4)})`;
    stack.style.opacity = visuals.opacity.toFixed(4);
    stack.style.pointerEvents = desktopPanel && visuals.opacity > 0.05 ? "auto" : "none";
    const stashVisuals = computeFloatingBotStashVisuals(stashSpringRef.current.x);
    const panel = panelRef.current;
    if (panel !== null) {
      const whole = stashVisuals.panelScale === 1;
      panel.style.transform = whole ? "" : `scale(${stashVisuals.panelScale.toFixed(4)})`;
      panel.style.opacity = whole ? "" : stashVisuals.panelOpacity.toFixed(4);
    }
    const stashButton = stashButtonRef.current;
    if (stashButton !== null) {
      stashButton.style.transform = `scale(${stashVisuals.buttonScale.toFixed(4)})`;
      stashButton.style.opacity = stashVisuals.buttonOpacity.toFixed(4);
    }

    const boxElement = boxRef.current;
    // A stashed panel takes the mouse on its button alone; the rest of its window lets clicks through.
    const stashRect =
      desktopPanel &&
      visuals.opacity > 0.005 &&
      useFloatingBotStore.getState().stash !== null &&
      stashButton !== null
        ? stashButton.getBoundingClientRect()
        : null;
    // Otherwise the box, where it lies without the open spring's transform: the main process
    // compares it with the window to tell when the page drew a moved window, also while it opens.
    const shellRect =
      desktopPanel && visuals.opacity > 0.005
        ? stack.parentElement?.getBoundingClientRect()
        : undefined;
    const box =
      !desktopPanel || visuals.opacity <= 0.005
        ? null
        : stashRect !== null
          ? {
              x: stashRect.left,
              y: stashRect.top,
              width: stashRect.width,
              height: stashRect.height,
            }
          : boxElement === null || shellRect === undefined
            ? null
            : {
                x: shellRect.left + stack.offsetLeft + boxElement.offsetLeft,
                y: shellRect.top + stack.offsetTop + boxElement.offsetTop,
                width: boxElement.offsetWidth,
                height: boxElement.offsetHeight,
              };
    const pointer = pointerRef.current;
    // A scroll, a new bubble or a height toggle moves the content under a resting pointer, and
    // that sends no pointermove.
    let needsHistoryFade = false;
    if (
      desktopPanel &&
      box !== null &&
      pointer !== null &&
      pointer.buttons === 0 &&
      gestureRef.current === null &&
      pointerSessionRef.current === null
    ) {
      if (
        markPointerInside(
          isClientPointInsideBox(pointer.x, pointer.y, box, CLICK_THROUGH_APPROACH_PAD_PX),
        )
      ) {
        needsHistoryFade = syncHistorySpringState() === "animate";
      }
      const target = ownerWindow.document.elementFromPoint(pointer.x, pointer.y);
      stack.toggleAttribute(
        "data-press-moves",
        target !== null && pressMovesPanelAt(target, pointer.x, pointer.y),
      );
    }

    const historyOpacity = Math.max(0, Math.min(1, historyOpacitySpringRef.current.x));
    const unfoldSpring = unfoldSpringRef.current;
    const unfoldVisuals = computeFloatingBotOpenVisuals(unfoldSpring.x, readReducedMotion());
    const feedReveal = feedRevealRef.current;
    if (feedReveal !== null) {
      const unfoldSettled = unfoldSpring.x === 1 && unfoldSpring.v === 0;
      const combinedFeedOpacity = unfoldVisuals.opacity * historyOpacity;
      feedReveal.style.transform = unfoldSettled
        ? ""
        : `translate3d(0, ${unfoldVisuals.translateY.toFixed(2)}px, 0) scale(${unfoldVisuals.scale.toFixed(4)})`;
      feedReveal.style.opacity =
        unfoldSettled && historyOpacity === 1 ? "" : combinedFeedOpacity.toFixed(4);
    }
    for (const node of stack.querySelectorAll<HTMLElement>("[data-floating-bot-history]")) {
      node.style.opacity = historyOpacity === 1 ? "" : historyOpacity.toFixed(4);
    }

    if (!desktopPanel) return false;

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
      return false;
    }

    const elements: FloatingBotMeasuredElement[] = [];
    const nodes = stack.querySelectorAll<HTMLElement>("[data-floating-glass-rect]");
    for (const node of nodes) {
      if (node.closest("[data-floating-glass-suppressed]") !== null) continue;
      const role = node.getAttribute("data-floating-glass-rect");
      if (!isGlassRole(role)) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0.5 || rect.height <= 0.5) continue;
      const rawRadius = Number(node.getAttribute("data-floating-glass-radius") ?? "16");
      const fallbackRadius = Number.isFinite(rawRadius) ? rawRadius : 16;
      const cornerRadius = resolveGlassCornerRadius(node, fallbackRadius, ownerWindow);
      elements.push({
        role,
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
        cornerRadius,
        opacity:
          node === stashButton
            ? stashVisuals.buttonOpacity
            : role === "bubble"
              ? stashVisuals.panelOpacity * unfoldVisuals.opacity * historyOpacity
              : stashVisuals.panelOpacity,
      });
    }

    const feedBounds =
      isComposerOnly || narrowWorkOverlayRef.current
        ? undefined
        : stack.querySelector("[data-floating-bot-feed-viewport]")?.getBoundingClientRect();
    const feedClip =
      feedBounds !== undefined && feedBounds.height > 0
        ? {
            top: feedBounds.top,
            bottom: feedBounds.bottom,
            fade: feedFadeRef.current,
          }
        : null;

    const composerNode = stack.querySelector<HTMLElement>('[data-slot="floating-bot-composer"]');
    const errorNode = stack.querySelector<HTMLElement>('[data-slot="floating-bot-error"]');
    const composerOnlyHeight =
      composerNode === null
        ? null
        : DRAG_BAR_HEIGHT_PX +
          COMPOSER_ONLY_GAP_PX +
          composerNode.offsetHeight +
          (errorNode !== null ? errorNode.offsetHeight + COMPOSER_ONLY_GAP_PX : 0);

    const outlineNode = boxElement?.querySelector<HTMLElement>(".floating-bot-box-outline") ?? null;
    const outlineRadius = resolveGlassCornerRadius(outlineNode, BOX_OUTLINE_RADIUS_PX, ownerWindow);
    const frame = buildFloatingBotGlassFrame({
      elements,
      feedClip,
      box,
      backdrop:
        box === null ||
        stashSpringRef.current.x > 0 ||
        boxElement?.hasAttribute("data-pointer-inside") !== true
          ? null
          : {
              x: box.x - BOX_OUTLINE_INSET_PX,
              y: box.y - BOX_OUTLINE_INSET_PX,
              width: box.width + BOX_OUTLINE_INSET_PX * 2,
              height: box.height + BOX_OUTLINE_INSET_PX * 2,
              cornerRadius: outlineRadius,
            },
      fitHeight: fitWindowHeight(stack, composerOnlyHeight),
      composerOnlyHeight,
      composerOnly: isComposerOnly,
      openOpacity: visuals.opacity,
      isDark: readIsDark(),
    });
    lastGlassFrameRef.current = frame;
    window.desktopBridge?.setFloatingBotFrame?.(frame);
    return needsHistoryFade;
  });

  const clearActiveGesture = useStableCallback((): FloatingBotGesture | null => {
    const gesture = gestureRef.current;
    if (gesture === null) return null;
    gestureRef.current = null;
    stackRef.current?.removeAttribute("data-moving");
    window.desktopBridge?.setFloatingBotGesture?.(null);
    if (gesture !== "move") {
      void commitFloatingBotResize(resizeStartSizeRef.current);
    }
    const landed = landedStashRef.current;
    landedStashRef.current = null;
    if (landed !== null) stashFloatingBot(landed);
    return gesture;
  });

  const kickSpringLoop = useStableCallback(() => {
    if (rafIdRef.current !== null) return;
    if (geometryRafIdRef.current !== null) {
      ownerWindow.cancelAnimationFrame(geometryRafIdRef.current);
      geometryRafIdRef.current = null;
    }
    lastFrameTimeRef.current = null;
    if (
      desktopPanel &&
      openSpringRef.current.target > 0 &&
      isLayoutSpringActive() &&
      lastIgnoreMouseRef.current === true
    ) {
      lastIgnoreMouseRef.current = false;
      window.desktopBridge?.setFloatingBotIgnoreMouseEvents?.(false);
    }

    const step = (timestamp: number) => {
      const prev = lastFrameTimeRef.current;
      lastFrameTimeRef.current = timestamp;
      const dt = prev === null ? 1 / 120 : (timestamp - prev) / 1000;
      const spring = openSpringRef.current;
      const stashSpring = stashSpringRef.current;
      const unfoldSpring = unfoldSpringRef.current;
      const historySpring = historyOpacitySpringRef.current;

      let settled = false;
      if (ownerWindow.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true) {
        spring.x = spring.target;
        spring.v = 0;
        stashSpring.x = stashSpring.target;
        stashSpring.v = 0;
        if (!waitingForUnfoldHeadroomRef.current) {
          unfoldSpring.x = unfoldSpring.target;
          unfoldSpring.v = 0;
        }
        historySpring.x = historySpring.target;
        historySpring.v = 0;
        settled = true;
      } else {
        const openSettled = stepSpring(spring, dt, 1.0, 0.22);
        const stashSettled = stepSpring(stashSpring, dt, 1.0, 0.3);
        const unfoldSettled = waitingForUnfoldHeadroomRef.current
          ? true
          : stepSpring(unfoldSpring, dt, 1.0, 0.22);
        const historySettled = stepSpring(historySpring, dt, 1.0, HISTORY_FADE_RESPONSE_SECONDS);
        settled = openSettled && stashSettled && unfoldSettled && historySettled;
      }

      const needsHistoryFade = syncGlassFrameNow(spring.x);

      if (settled && !needsHistoryFade) {
        rafIdRef.current = null;
        setStashView(stashSpring.target === 1 ? useFloatingBotStore.getState().stash : null);
        if (spring.target === 0 && spring.x === 0 && !useFloatingBotStore.getState().open) {
          pointerSessionRef.current = null;
          pointerPressedRef.current = false;
          clearActiveGesture();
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

  const scheduleGeometrySync = useStableCallback(() => {
    if (!desktopPanel || openSpringRef.current.x <= 0.005) return;
    if (geometryRafIdRef.current !== null || rafIdRef.current !== null) return;
    geometryRafIdRef.current = ownerWindow.requestAnimationFrame(() => {
      geometryRafIdRef.current = null;
      if (syncGlassFrameNow(openSpringRef.current.x)) kickSpringLoop();
    });
  });

  const reconcileHistoryOpacity = useStableCallback(
    (options?: { readonly syncFrame?: boolean }): boolean => {
      const state = syncHistorySpringState();
      if (options?.syncFrame === false) return false;
      if (state === "snapped") {
        syncGlassFrameNow(openSpringRef.current.x);
        return true;
      }
      if (state === "animate") {
        kickSpringLoop();
      }
      return false;
    },
  );

  const endGesture = useStableCallback(() => {
    const gesture = clearActiveGesture();
    if (gesture === null) return;
    if (gesture !== "move") scheduleGeometrySync();
    reconcileHistoryOpacity();
  });

  const setPointerInside = useStableCallback((inside: boolean) => {
    if (!markPointerInside(inside)) return;
    if (!reconcileHistoryOpacity()) scheduleGeometrySync();
  });

  const syncGeometryNow = useStableCallback(() => {
    if (!desktopPanel || openSpringRef.current.x <= 0.005) return;
    if (syncGlassFrameNow(openSpringRef.current.x)) kickSpringLoop();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies Frame 0 hidden opacity before first paint so bubbles never flash before spring-in
  useLayoutEffect(() => {
    syncGlassFrameNow(openSpringRef.current.x);
  }, [syncGlassFrameNow]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps preview dialog open state synchronized with inactive history opacity checks
  useLayoutEffect(() => {
    previewOpenRef.current = expandedImage !== null || openedFile !== null;
    reconcileHistoryOpacity();
  }, [expandedImage, openedFile, reconcileHistoryOpacity]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives interruptible 120fps RK4 open/close spring and focuses the detached composer on open
  useEffect(() => {
    lastIgnoreMouseRef.current = null;
    if (!open) {
      clearUnfoldWait();
      pointerSessionRef.current = null;
      pointerPressedRef.current = false;
      pointerRef.current = null;
      endGesture();
      setPointerInside(false);
      reconcileHistoryOpacity({ syncFrame: false });
    } else {
      // An opening panel fits its conversation at once and opens into focus before showFloatingBot resolves.
      fitRef.current = null;
      windowFocusedRef.current = true;
      reconcileHistoryOpacity({ syncFrame: false });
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
  }, [
    open,
    ownerWindow,
    clearUnfoldWait,
    kickSpringLoop,
    endGesture,
    setPointerInside,
    reconcileHistoryOpacity,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hides newly mounted feed at frame 0 when unfolding from composer-only and starts its spring once the window grows
  useLayoutEffect(() => {
    const wasComposerOnly = prevComposerOnlyRef.current;
    prevComposerOnlyRef.current = isComposerOnly;
    if (wasComposerOnly === isComposerOnly) return;
    clearUnfoldWait();
    if (isComposerOnly) {
      unfoldSpringRef.current.x = 0;
      unfoldSpringRef.current.v = 0;
      unfoldSpringRef.current.target = 0;
      fitRef.current = null;
      syncGlassFrameNow(openSpringRef.current.x);
      return;
    }
    const now = performance.now();
    // Hold the full pre-collapse box immediately when unfolding outside a drag (e.g. send or Expand).
    fitRef.current =
      gestureRef.current === null
        ? { height: null, contentHeight: null, active: true, changedAt: now, movedAt: now }
        : null;
    if (ownerWindow.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true) {
      unfoldSpringRef.current.x = 1;
      unfoldSpringRef.current.v = 0;
      unfoldSpringRef.current.target = 1;
      syncGlassFrameNow(openSpringRef.current.x);
      return;
    }
    unfoldSpringRef.current.x = 0;
    unfoldSpringRef.current.v = 0;
    unfoldSpringRef.current.target = 1;
    const waitForResize =
      desktopPanel && gestureRef.current === null && getFloatingBotHeadroom() < 0;
    waitingForUnfoldHeadroomRef.current = waitForResize;
    syncGlassFrameNow(openSpringRef.current.x);
    if (waitForResize) {
      unfoldWaitTimerRef.current = ownerWindow.setTimeout(() => {
        unfoldWaitTimerRef.current = null;
        if (!waitingForUnfoldHeadroomRef.current) return;
        waitingForUnfoldHeadroomRef.current = false;
        kickSpringLoop();
      }, UNFOLD_HEADROOM_FALLBACK_MS);
    } else {
      kickSpringLoop();
    }
  }, [
    isComposerOnly,
    desktopPanel,
    ownerWindow,
    clearUnfoldWait,
    syncGlassFrameNow,
    kickSpringLoop,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- begins the unfold spring as soon as the main process grows the window out of negative headroom
  useEffect(() => {
    if (!desktopPanel) return undefined;
    return subscribeFloatingBotHeadroom((headroom) => {
      if (waitingForUnfoldHeadroomRef.current && headroom >= 0) {
        clearUnfoldWait();
        kickSpringLoop();
      }
    });
  }, [desktopPanel, clearUnfoldWait, kickSpringLoop]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the interruptible spring between the panel and its stash button, and hands the keys back to the composer when the panel returns
  useEffect(() => {
    stashSpringRef.current.target = stash === null ? 0 : 1;
    kickSpringLoop();
    if (stash !== null) return undefined;
    const focusTimer = ownerWindow.setTimeout(() => editorRef.current?.focus(), 32);
    return () => ownerWindow.clearTimeout(focusTimer);
  }, [stash, ownerWindow, kickSpringLoop]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the main process landing a thrown panel against a screen edge
  useEffect(() => {
    if (!desktopPanel) return undefined;
    return window.desktopBridge?.onFloatingBotStash?.((edges) => {
      // The main process saw the button go up before this page's pointerup, which ends the throw.
      if (gestureRef.current === null) stashFloatingBot(edges);
      else landedStashRef.current = edges;
    });
  }, [desktopPanel]);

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

  const geometryTrigger = `${expanded ? "1" : "0"}:${isComposerOnly ? "1" : "0"}:${workLayout.sidebarVisible ? workLayout.mode : "closed"}:${nativeGlassKind}:${active ? "1" : "0"}:${holdsWholeBox ? "1" : "0"}:${fitWaitsDone}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-measures multi-bubble glass rects when window height toggles or native glass attaches, and refits the native window when a run, a draft or a preview stops holding its height or a wait to follow the conversation ran out
  useEffect(() => {
    if (geometryTrigger.length > 0 && openSpringRef.current.x > 0) {
      scheduleGeometrySync();
    }
  }, [geometryTrigger, scheduleGeometrySync]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks rendered content width so edge drags switch live between side-by-side and narrow overlay work panel
  useEffect(() => {
    if (!panelMounted) return;
    const panel = panelRef.current;
    if (panel === null) return;
    const syncWidth = () => {
      const next = Math.round(panel.clientWidth);
      if (next > 0) setPanelWidth((current) => (current === next ? current : next));
    };
    syncWidth();
    return observeResize(panel, syncWidth);
  }, [panelMounted]);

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
      if (fitTimerRef.current !== null) {
        ownerWindow.clearTimeout(fitTimerRef.current);
        fitTimerRef.current = null;
      }
      clearUnfoldWait();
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
  }, [ownerWindow, desktopPanel, clearUnfoldWait, endGesture]);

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles bot.toggle, Cmd/Ctrl+W close, Esc, Cmd+ArrowUp height toggle, focus sync, and popup click-through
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
      if (
        desktopPanel &&
        isFloatingBotCloseShortcut(event, ownerWindow.navigator?.platform ?? navigator.platform)
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat && useFloatingBotStore.getState().open) closeFloatingBot();
        return;
      }

      if (!useFloatingBotStore.getState().open) return;
      const targetEl = isElementOfAnyWindow(event.target) ? event.target : null;
      const insideStack = targetEl !== null && stackRef.current?.contains(targetEl) === true;
      if (!desktopPanel && !insideStack) return;

      if (isBotToggleEvent(event)) {
        event.preventDefault();
        event.stopPropagation();
        if (useFloatingBotStore.getState().stash !== null) unstashFloatingBot();
        else closeFloatingBot();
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
        if (narrowWorkOverlayRef.current) {
          setFloatingBotWorkOpen(false);
          return;
        }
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
      pointerPressedRef.current = false;
      endGesture();
    };

    const currentInteractiveBox = (): FloatingBotInteractiveRect | null => {
      const cached = lastGlassFrameRef.current?.interactiveRect ?? null;
      if (cached !== null) return cached;
      const rect = boxRef.current?.getBoundingClientRect();
      return rect === undefined
        ? null
        : { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!desktopPanel || !useFloatingBotStore.getState().open) return;
      pointerRef.current = { x: event.clientX, y: event.clientY, buttons: event.buttons };
      if (event.buttons === 0) clearStaleGesture();
      const held = gestureRef.current !== null || pointerSessionRef.current !== null;
      const inside = isClientPointInsideBox(
        event.clientX,
        event.clientY,
        currentInteractiveBox(),
        CLICK_THROUGH_APPROACH_PAD_PX,
      );
      setPointerInside(held || inside);
      reconcileHistoryOpacity();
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
      if (isLayoutSpringActive()) {
        setIgnoreMouse(false);
        return;
      }
      if (lastGlassFrameRef.current === null) return;
      setIgnoreMouse(!inside);
    };

    const onWindowPointerDown = () => {
      if (!desktopPanel || !useFloatingBotStore.getState().open) return;
      pointerPressedRef.current = true;
      reconcileHistoryOpacity();
    };
    const onWindowPointerUp = () => {
      if (!desktopPanel) return;
      clearStaleGesture();
      reconcileHistoryOpacity();
    };
    const onPointerLeave = (event: PointerEvent) => {
      lastIgnoreMouseRef.current = null;
      pointerRef.current = null;
      if (
        event.buttons === 0 &&
        gestureRef.current === null &&
        pointerSessionRef.current === null
      ) {
        pointerPressedRef.current = false;
      }
      setPointerInside(false);
      reconcileHistoryOpacity();
    };
    const onWindowFocus = () => {
      focusGainedAtRef.current = performance.now();
      pressedSinceFocusRef.current = false;
      windowFocusedRef.current = true;
      reconcileHistoryOpacity();
      if (!desktopPanel || !useFloatingBotStore.getState().open) return;
      const active = doc.activeElement;
      if (active === null || active === doc.body || active === doc.documentElement) {
        editorRef.current?.focus();
      }
    };
    const onWindowBlur = () => {
      windowFocusedRef.current = false;
      if (gestureRef.current === null) {
        pointerSessionRef.current = null;
        pointerPressedRef.current = false;
      }
      reconcileHistoryOpacity();
    };

    const popupObserver = desktopPanel
      ? new MutationObserver(() => {
          if (!useFloatingBotStore.getState().open) return;
          // An open popup holds the whole box (see `fitWindowHeight`).
          scheduleGeometrySync();
          reconcileHistoryOpacity();
          if (popupContainer.childElementCount > 0 && hasOpenPopup(doc)) {
            setIgnoreMouse(false);
          }
        })
      : null;
    popupObserver?.observe(popupContainer, { childList: true, subtree: true, attributes: true });

    reconcileHistoryOpacity();

    ownerWindow.addEventListener("keydown", onCaptureKeyDown, true);
    ownerWindow.addEventListener("keydown", onBubbleKeyDown);
    ownerWindow.addEventListener("focus", onWindowFocus);
    ownerWindow.addEventListener("blur", onWindowBlur);
    if (desktopPanel) {
      ownerWindow.addEventListener("pointerdown", onWindowPointerDown, true);
      ownerWindow.addEventListener("pointermove", onPointerMove);
      ownerWindow.addEventListener("pointerup", onWindowPointerUp);
      ownerWindow.addEventListener("pointercancel", onWindowPointerUp);
      doc.documentElement.addEventListener("pointerenter", onPointerMove);
      doc.documentElement.addEventListener("pointerleave", onPointerLeave);
    }
    return () => {
      popupObserver?.disconnect();
      ownerWindow.removeEventListener("keydown", onCaptureKeyDown, true);
      ownerWindow.removeEventListener("keydown", onBubbleKeyDown);
      ownerWindow.removeEventListener("focus", onWindowFocus);
      ownerWindow.removeEventListener("blur", onWindowBlur);
      if (desktopPanel) {
        ownerWindow.removeEventListener("pointerdown", onWindowPointerDown, true);
        ownerWindow.removeEventListener("pointermove", onPointerMove);
        ownerWindow.removeEventListener("pointerup", onWindowPointerUp);
        ownerWindow.removeEventListener("pointercancel", onWindowPointerUp);
        doc.documentElement.removeEventListener("pointerenter", onPointerMove);
        doc.documentElement.removeEventListener("pointerleave", onPointerLeave);
      }
    };
  }, [
    ownerWindow,
    popupContainer,
    desktopPanel,
    endGesture,
    isLayoutSpringActive,
    setPointerInside,
    pressMovesPanelAt,
    scheduleGeometrySync,
    reconcileHistoryOpacity,
  ]);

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

  const startPanelDrag = (event: ReactPointerEvent<HTMLDivElement>, onStashButton = false) => {
    event.preventDefault();
    // A press that catches the panel as it lands keeps it whole.
    landedStashRef.current = null;
    if (desktopPanel && lastIgnoreMouseRef.current !== false) {
      lastIgnoreMouseRef.current = false;
      window.desktopBridge?.setFloatingBotIgnoreMouseEvents?.(false);
    }
    pointerSessionRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      onStashButton,
      dragging: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleDockPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button === 0 && isDockSurface(event)) startPanelDrag(event);
  };

  const handleStackPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    // The capture stays on the stack, which outlives the button as the panel grows back.
    if (isElementOfAnyWindow(event.target) && stashButtonRef.current?.contains(event.target)) {
      if (event.button === 0) startPanelDrag(event, true);
      return;
    }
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
    if (session.onStashButton) unstashFloatingBot();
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

  const handleStackPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const session = pointerSessionRef.current;
    finishPanelDrag(event);
    if (session?.pointerId === event.pointerId && session.onStashButton && !session.dragging) {
      unstashFloatingBot();
    }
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
    const state = useFloatingBotStore.getState();
    setFloatingBotExpanded(isComposerOnly || !state.expanded);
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
    const state = useFloatingBotStore.getState();
    setFloatingBotExpanded(isComposerOnly || !state.expanded);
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
      if (desktopPanel && useFloatingBotStore.getState().composerOnly) {
        setFloatingBotComposerOnly(false);
      }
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
      expanded={!isComposerOnly && expanded}
      onToggleExpanded={toggleExpanded}
      onOpenMain={openInMainApp}
    />
  );
  const workToggle = (
    <FloatingBotWorkToggleButton
      threadRef={threadRef}
      open={workLayout.sidebarVisible}
      onToggle={toggleFloatingBotWork}
    />
  );
  const closeButton = <FloatingBotCloseButton onClose={closeFloatingBot} />;
  const dockBar = (
    <FloatingBotDockBar
      draggable={desktopPanel}
      dragHandlers={dockDragHandlers}
      menu={menu}
      workToggle={workToggle}
      closeButton={closeButton}
    />
  );
  const handleJumpToMessage = useStableCallback((itemId: string) => {
    setJump({ itemId });
    if (narrowWorkOverlayRef.current) setFloatingBotWorkOpen(false);
  });
  const handleJumped = useStableCallback(() => setJump(null));
  const sidebarTopOffset = desktopPanel ? DRAG_BAR_HEIGHT_PX + 6 : 0;

  return (
    <div
      className={cn(
        "relative select-none",
        desktopPanel
          ? "absolute inset-0 overflow-hidden bg-transparent"
          : "pointer-events-none h-full w-full",
      )}
      style={botBubbleThemeStyle}
      inert={!open || undefined}
    >
      <div
        ref={stackRef}
        role="dialog"
        aria-label={gt`Floating bot`}
        data-slot="floating-bot-air-stack"
        data-floating-bot-surface=""
        data-expanded={expanded ? "true" : "false"}
        data-composer-only={isComposerOnly ? "true" : "false"}
        data-native-glass={nativeGlassKind}
        onPointerDown={handleStackPointerDown}
        onPointerMove={handlePanelDragMove}
        onPointerUp={handleStackPointerUp}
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
            style={{ inset: SHOWN_BOX_INSET }}
          >
            {buttonStash === null ? (
              <>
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
              </>
            ) : null}
          </div>
        ) : null}
        {desktopPanel && buttonStash === null ? (
          // Its surface is the box's air, so the stack's press handler moves the panel from it.
          <div
            data-slot="floating-bot-drag-bar"
            className="floating-bot-glass-island floating-bot-drag-bar absolute z-5 flex items-center rounded-full px-2.5"
            style={{
              top: SHOWN_BOX_TOP,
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
        {buttonStash !== null ? (
          <div className="pointer-events-none absolute" style={{ inset: PANEL_PADDING }}>
            <FloatingBotStashButton
              stash={buttonStash}
              status={status}
              leaving={stash === null}
              buttonRef={stashButtonRef}
            />
          </div>
        ) : null}
        {panelMounted ? (
          <div
            ref={panelRef}
            inert={stash !== null || undefined}
            data-work-layout={workLayout.sidebarVisible ? workLayout.mode : "closed"}
            className={cn(
              "relative flex min-h-0 flex-1",
              workLayout.sidebarVisible && workLayout.mode === "wide"
                ? "flex-row gap-2.5"
                : "flex-col gap-1.5",
            )}
            style={
              buttonStash === null
                ? undefined
                : {
                    transformOrigin: `${stashButtonCenter(buttonStash).x} ${stashButtonCenter(buttonStash).y}`,
                  }
            }
          >
            <div
              data-slot="floating-bot-chat-column"
              data-floating-glass-suppressed={workLayout.narrowOverlay ? "" : undefined}
              inert={workLayout.narrowOverlay || undefined}
              aria-hidden={workLayout.narrowOverlay || undefined}
              className={cn(
                "flex min-h-0 min-w-0 flex-1 flex-col gap-1.5",
                workLayout.narrowOverlay && "pointer-events-none invisible absolute inset-0",
              )}
            >
              {poppedOut ? (
                <>
                  <div
                    data-floating-bot-history=""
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
                  feedVisible={!isComposerOnly}
                  feedRevealRef={feedRevealRef}
                  optimisticMessages={optimisticMessages}
                  working={status === "working" || status === "preparing"}
                  onPruneOptimisticMessages={pruneOptimisticMessages}
                  onExpandImage={setExpandedImage}
                  onOpenFile={setOpenedFile}
                  fadeRef={feedFadeRef}
                  onGeometryChange={scheduleGeometrySync}
                  onGeometryFrame={syncGeometryNow}
                  startInset={desktopPanel ? DRAG_BAR_HEIGHT_PX : 0}
                  jump={jump}
                  onJumped={handleJumped}
                  dock={
                    <>
                      {hudError !== null ? (
                        <div
                          role="alert"
                          data-slot="floating-bot-error"
                          data-floating-glass-rect="pending"
                          data-floating-glass-radius="12"
                          className="floating-bot-glass-island floating-bot-bubble-error pointer-events-auto flex shrink-0 items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-2xs"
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
                      {isComposerOnly ? null : (
                        <FloatingBotPendingRequests threadRef={threadRef} onError={showHudError} />
                      )}
                      <FloatingBotComposer
                        threadRef={threadRef}
                        status={status}
                        optimisticMessages={optimisticMessages}
                        editorRef={editorRef}
                        draggable={desktopPanel}
                        dragHandlers={dockDragHandlers}
                        menu={menu}
                        workToggle={workToggle}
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
            {workLayout.sidebarVisible ? (
              <div
                data-slot="floating-bot-work-column"
                className={cn(
                  "flex min-h-0 flex-col",
                  workLayout.mode === "wide" ? "shrink-0" : "min-w-0 flex-1",
                )}
                style={{
                  ...(workLayout.mode === "wide" ? { width: workLayout.sidebarWidth } : {}),
                  ...(sidebarTopOffset > 0 ? { paddingTop: sidebarTopOffset } : {}),
                }}
              >
                <FloatingBotWorkSidebar
                  target={target}
                  layoutMode={workLayout.mode}
                  onCloseSidebar={() => setFloatingBotWorkOpen(false)}
                  onOpenMain={openInMainApp}
                  onCloseBot={closeFloatingBot}
                  onJumpToMessage={handleJumpToMessage}
                  onError={showHudError}
                />
              </div>
            ) : null}
          </div>
        ) : null}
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

/** A thrown panel's button at the screen edge; a click or a drag brings the whole panel back. */
function FloatingBotStashButton({
  stash,
  status,
  leaving,
  buttonRef,
}: {
  readonly stash: FloatingBotStash;
  readonly status: ThreadListStatus | null;
  readonly leaving: boolean;
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
}) {
  const gt = useGT();
  const center = stashButtonCenter(stash);
  return (
    <button
      ref={buttonRef}
      type="button"
      aria-label={gt`Open floating bot`}
      inert={leaving || undefined}
      data-floating-glass-rect="pending"
      data-floating-glass-radius={STASH_BUTTON_SIZE_PX / 2}
      onClick={unstashFloatingBot}
      className="floating-bot-glass-island pointer-events-auto absolute flex cursor-pointer items-center justify-center rounded-full"
      style={{
        left: `calc(${center.x} - ${STASH_BUTTON_SIZE_PX / 2}px)`,
        top: `calc(${center.y} - ${STASH_BUTTON_SIZE_PX / 2}px)`,
        width: STASH_BUTTON_SIZE_PX,
        height: STASH_BUTTON_SIZE_PX,
      }}
    >
      <BotIcon aria-hidden className="size-4.5" />
      <span
        aria-hidden
        className={cn(
          "absolute top-2 right-2 size-1.5 rounded-full",
          resolveStatusDotClass(status),
        )}
      />
    </button>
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
      data-floating-bot-history=""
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
