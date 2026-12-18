import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  BOT_ACTIVITY_TURN_ITEM_TAIL,
  findLatestActiveBotAssistantItemId,
  resolveBotAgentText,
  type BotTarget,
} from "@t3tools/client-runtime/state/bot";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type {
  EditorId,
  EnvironmentId,
  FloatingBotGlassFrame,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { type NavigateOptions, RouterContextProvider, useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  FolderCogIcon,
  Maximize2Icon,
  PinIcon,
  SettingsIcon,
  XIcon,
} from "lucide-react";
import {
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { botEmotionDotClass } from "./chat/BotEmotionDot";
import { createBotThread, openBotPane, useBotPaneStore } from "../botPane";
import { ComposerHandleContext } from "../composerHandleContext";
import { isElectron } from "../env";
import {
  closeFloatingBot,
  destroyFloatingBotSurface,
  ensureFloatingBotSurface,
  setFloatingBotExpanded,
  toggleFloatingBot,
  toggleFloatingBotPinned,
  useFloatingBotStore,
  type FloatingBotSurface,
} from "../floatingBotStore";
import { updateClientSettings } from "../hooks/useSettings";
import { SideThreadPanelContext } from "../hooks/useSideThreadTrigger";
import { useStableCallback } from "../hooks/useStableCallback";
import { observeResize } from "../lib/observeResize";
import {
  botToggleAcceleratorFromKeybindings,
  clampFloatingBotPillHeight,
  computeFloatingBotVisuals,
  FLOATING_BOT_CARD_BOTTOM_INSET,
  FLOATING_BOT_CARD_INSET_X,
  FLOATING_BOT_CARD_WIDTH,
  FLOATING_BOT_DEFAULT_PILL_HEIGHT,
  FLOATING_BOT_PANEL_HEIGHT,
  FLOATING_BOT_SHEET_HEIGHT,
  stepSpring,
  type SpringState,
} from "../lib/floatingBotSpring";
import { isElementOfAnyWindow, OwnerWindowContext } from "../lib/ownerWindow";
import type { SideChatParentPanel } from "../lib/sideChatPane";
import { cn } from "../lib/utils";
import { requestWorkspaceFocus, startWorkspaceFocusIn } from "../lib/workspaceFocus";
import { useRemoteOpenState } from "../remoteOpen";
import type { AppRouter } from "../router";
import { botEnvironmentIdsAtom, botTargetAtom, botWorkspaceRootAtom } from "../state/bot";
import {
  useAssistantMessageText,
  useQuietThreadShell,
  useTimelineVisibleTurnItems,
} from "../state/entities";
import {
  useEnvironmentIdentities,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { hostEnvironmentIdAtom } from "../state/primaryEnvironment";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../state/server";
import { useThreadPopout } from "../threadPopoutStore";
import { buildThreadRouteParams } from "../threadRoutes";
import { ConfirmDialogHost } from "./ConfirmDialogHost";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { PoppedOutThreadState } from "./ThreadPopoutHost";
import { OpenInPicker } from "./chat/OpenInPicker";
import { shouldShowOpenInPicker } from "./chat/OpenInPicker.logic";
import { BackgroundThreadContext } from "./chat/backgroundThread";
import { useThreadFindOpen } from "./chat/threadFindStore";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "./ui/menu";
import { PortalContainerContext } from "./ui/portal-container";
import { SharedTooltipProvider, SharedTooltipTrigger } from "./ui/shared-tooltip";
import { Spinner } from "./ui/spinner";

const EMPTY_EDITORS: ReadonlyArray<EditorId> = [];
const DRAG_THRESHOLD_PX = 3;
const CLICK_THROUGH_APPROACH_PAD_PX = 24;

// Static positioning stays out of render allocations so React never resets imperative spring styles.
const CARD_BASE_STYLE: CSSProperties = {
  left: `${FLOATING_BOT_CARD_INSET_X}px`,
  bottom: `${FLOATING_BOT_CARD_BOTTOM_INSET}px`,
  width: `${FLOATING_BOT_CARD_WIDTH}px`,
  transformOrigin: "center bottom",
};

const loadThreadPopoutChat = () => import("./threadPopoutChat");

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

const INTERACTIVE_HEADER_SELECTOR = "button, a, input, [role='menuitem'], [role='button']";
let floatingBotHeaderPressed = false;

function hasOpenPopup(doc: Document): boolean {
  return Array.from(doc.querySelectorAll(FLOATING_OPEN_POPUP_SELECTOR)).some(
    (node) => node.closest("[inert], [hidden]") === null,
  );
}

function createFloatingBotRouter(router: AppRouter): AppRouter {
  const navigate = (options: NavigateOptions) => {
    if (!useFloatingBotStore.getState().pinned) {
      closeFloatingBot();
    }
    void window.desktopBridge?.revealWindow();
    return router.navigate(options);
  };
  return Object.create(router, { navigate: { value: navigate } });
}

function resolveStatusDotClass(status: string | null): string {
  switch (status) {
    case "working":
    case "preparing":
      return "bg-info";
    case "approval":
      return "bg-warning";
    case "input":
      return "bg-primary";
    case "failed":
    case "limited":
      return "bg-error";
    default:
      return "bg-success";
  }
}

export function FloatingBotHost() {
  const target = useAtomValue(botTargetAtom);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const surface = useFloatingBotStore((state) => state.surface);
  const open = useFloatingBotStore((state) => state.open);
  const hasTarget = target !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers Electron global shortcut listener and cleans up pre-warmed NSPanel on unmount
  useEffect(() => {
    if (!isElectron) return;
    const stopToggle = window.desktopBridge?.onFloatingBotToggle?.(() => {
      void toggleFloatingBot();
    });
    const stopBlur = window.desktopBridge?.onFloatingBotBlur?.(() => {
      if (floatingBotHeaderPressed) return;
      const state = useFloatingBotStore.getState();
      if (!state.open || state.pinned) return;
      const doc = state.surface?.window.document;
      if (doc && hasOpenPopup(doc)) return;
      closeFloatingBot();
    });
    return () => {
      stopToggle?.();
      stopBlur?.();
      destroyFloatingBotSurface();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pre-warms the hidden NSPanel once a bot machine is available so Alt+` opens with zero cold-start delay
  useEffect(() => {
    if (!isElectron || !hasTarget) return;
    void ensureFloatingBotSurface();
  }, [hasTarget]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps Electron's global Alt+` shortcut aligned with the user's resolved bot.toggle keybinding
  useEffect(() => {
    if (!isElectron || typeof window.desktopBridge?.setFloatingBotShortcut !== "function") return;
    const accelerator = botToggleAcceleratorFromKeybindings(keybindings);
    void window.desktopBridge.setFloatingBotShortcut(accelerator);
  }, [keybindings]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the floating bot when its last configured bot machine disconnects
  useEffect(() => {
    if (!hasTarget) closeFloatingBot();
  }, [hasTarget]);

  if (target === null) return null;
  if (isElectron) {
    return surface === null ? null : <FloatingBotPortalWindow surface={surface} target={target} />;
  }
  return open ? <FloatingBotInPageOverlay target={target} /> : null;
}

function FloatingBotPortalWindow({
  surface,
  target,
}: {
  readonly surface: FloatingBotSurface;
  readonly target: BotTarget;
}) {
  const router = useRouter();
  const [floatingRouter] = useState(() => createFloatingBotRouter(router));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- enables area focus management inside the floating bot's separate document
  useEffect(() => startWorkspaceFocusIn(surface.window.document), [surface.window]);

  return createPortal(
    <RouterContextProvider router={floatingRouter}>
      <OwnerWindowContext value={surface.window}>
        <PortalContainerContext value={surface.popups}>
          <ConfirmDialogHost />
          <SharedTooltipProvider>
            <FloatingBotShell
              target={target}
              ownerWindow={surface.window}
              popupContainer={surface.popups}
              ChatViewComponent={surface.ChatView}
              desktopPanel
            />
          </SharedTooltipProvider>
        </PortalContainerContext>
      </OwnerWindowContext>
    </RouterContextProvider>,
    surface.root,
  );
}

function FloatingBotInPageOverlay({ target }: { readonly target: BotTarget }) {
  const router = useRouter();
  const [floatingRouter] = useState(() => createFloatingBotRouter(router));
  const [ChatViewComponent, setChatViewComponent] = useState<
    typeof import("./ChatView").default | null
  >(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads ChatView once for non-Electron browser fallback when the floating bot opens
  useEffect(() => {
    let active = true;
    void loadThreadPopoutChat().then((mod) => {
      if (active) setChatViewComponent(() => mod.ChatView);
    });
    return () => {
      active = false;
    };
  }, []);

  if (ChatViewComponent === null) return null;
  return createPortal(
    <RouterContextProvider router={floatingRouter}>
      <div className="pointer-events-none fixed inset-x-0 bottom-0 z-50 flex justify-center">
        <div
          className="relative"
          style={{
            width: `${FLOATING_BOT_CARD_WIDTH + FLOATING_BOT_CARD_INSET_X * 2}px`,
            height: `${FLOATING_BOT_PANEL_HEIGHT}px`,
          }}
        >
          <FloatingBotShell
            target={target}
            ownerWindow={window}
            popupContainer={document.body}
            ChatViewComponent={ChatViewComponent}
            desktopPanel={false}
          />
        </div>
      </div>
    </RouterContextProvider>,
    document.body,
  );
}

interface HeaderPointerSession {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  dragging: boolean;
}

function FloatingBotShell({
  target,
  ownerWindow,
  popupContainer,
  ChatViewComponent,
  desktopPanel,
}: {
  readonly target: BotTarget;
  readonly ownerWindow: Window;
  readonly popupContainer: HTMLElement;
  readonly ChatViewComponent: typeof import("./ChatView").default;
  readonly desktopPanel: boolean;
}) {
  const gt = useGT();
  const router = useRouter();
  const open = useFloatingBotStore((state) => state.open);
  const expanded = useFloatingBotStore((state) => state.expanded);
  const pinned = useFloatingBotStore((state) => state.pinned);
  const nativeGlassKind = useFloatingBotStore((state) => state.nativeGlassKind);
  const threadRef = scopeThreadRef(target.environmentId, target.threadId);
  const poppedOut = useThreadPopout(threadRef) !== undefined;
  const shell = useQuietThreadShell(threadRef);
  const status = shell === null ? null : resolveThreadListStatus(shell);
  const threadFindOpen = useThreadFindOpen(threadRef, open);
  const canRenderChat = !poppedOut;

  const cardRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const pillContentRef = useRef<HTMLDivElement>(null);
  const sheetContentRef = useRef<HTMLDivElement>(null);
  const openInWrapRef = useRef<HTMLDivElement>(null);
  const chevronRef = useRef<HTMLSpanElement>(null);
  const chatWrapRef = useRef<HTMLDivElement>(null);

  const openSpringRef = useRef<SpringState>({ x: 0, v: 0, target: 0 });
  const morphSpringRef = useRef<SpringState>({ x: 0, v: 0, target: 0 });
  const pillHeightSpringRef = useRef<SpringState>({
    x: FLOATING_BOT_DEFAULT_PILL_HEIGHT,
    v: 0,
    target: FLOATING_BOT_DEFAULT_PILL_HEIGHT,
  });
  const rafIdRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number | null>(null);
  const lastNativeFrameRef = useRef<FloatingBotGlassFrame | null>(null);
  const lastIgnoreMouseRef = useRef<boolean | null>(null);
  const pointerSessionRef = useRef<HeaderPointerSession | null>(null);
  const draggingRef = useRef(false);
  const prevStatusRef = useRef<string | null>(status);

  const readIsDark = () => ownerWindow.document.documentElement.classList.contains("dark");
  const readReducedMotion = () =>
    ownerWindow.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

  const applyVisualsToDom = useStableCallback(
    (openValue: number, morphValue: number, pillHeightValue: number) => {
      const card = cardRef.current;
      if (card === null) return;
      const panelHeight = desktopPanel
        ? ownerWindow.innerHeight || FLOATING_BOT_PANEL_HEIGHT
        : FLOATING_BOT_PANEL_HEIGHT;
      const sheetHeight = Math.min(
        FLOATING_BOT_SHEET_HEIGHT,
        Math.max(320, panelHeight - FLOATING_BOT_CARD_BOTTOM_INSET * 2),
      );
      const visuals = computeFloatingBotVisuals({
        open: openValue,
        morph: morphValue,
        pillHeight: pillHeightValue,
        sheetHeight,
        panelHeight,
        isDark: readIsDark(),
        reducedMotion: readReducedMotion(),
      });
      lastNativeFrameRef.current = visuals.nativeFrame;

      card.style.height = `${sheetHeight}px`;
      card.style.transform = `translate3d(0, ${visuals.translateY.toFixed(2)}px, 0) scale(${visuals.scale.toFixed(4)})`;
      card.style.clipPath = `inset(${visuals.topClip.toFixed(2)}px 0px 0px 0px round ${visuals.cornerRadius.toFixed(2)}px)`;
      card.style.opacity = visuals.opacity.toFixed(4);
      card.style.pointerEvents = visuals.opacity > 0.05 ? "auto" : "none";
      card.style.setProperty("--floating-bot-radius", `${visuals.cornerRadius.toFixed(2)}px`);
      card.style.setProperty("--floating-bot-timeline-opacity", visuals.timelineOpacity.toFixed(4));
      card.style.setProperty(
        "--floating-bot-timeline-top-clip",
        `${visuals.timelineTopClip.toFixed(2)}px`,
      );
      card.style.setProperty(
        "--floating-bot-timeline-pointer-events",
        visuals.timelineOpacity > 0.15 ? "auto" : "none",
      );

      const header = headerRef.current;
      if (header !== null) {
        header.style.transform = `translate3d(0, ${visuals.topClip.toFixed(2)}px, 0)`;
      }
      const pillContent = pillContentRef.current;
      if (pillContent !== null) {
        const pillVisible = visuals.pillHeaderOpacity > 0.12;
        pillContent.style.opacity = visuals.pillHeaderOpacity.toFixed(4);
        pillContent.style.pointerEvents = pillVisible ? "auto" : "none";
        pillContent.inert = !pillVisible;
        pillContent.setAttribute("aria-hidden", String(!pillVisible));
      }
      const sheetContent = sheetContentRef.current;
      if (sheetContent !== null) {
        const sheetVisible = visuals.sheetHeaderOpacity > 0.12;
        sheetContent.style.opacity = visuals.sheetHeaderOpacity.toFixed(4);
        sheetContent.style.pointerEvents = sheetVisible ? "auto" : "none";
        sheetContent.inert = !sheetVisible;
        sheetContent.setAttribute("aria-hidden", String(!sheetVisible));
      }
      const openInWrap = openInWrapRef.current;
      if (openInWrap !== null) {
        const openInShown = visuals.sheetHeaderOpacity >= 0.02;
        const openInInteractive = visuals.sheetHeaderOpacity > 0.25;
        openInWrap.style.display = openInShown ? "flex" : "none";
        openInWrap.style.opacity = visuals.sheetHeaderOpacity.toFixed(4);
        openInWrap.style.pointerEvents = openInInteractive ? "auto" : "none";
        openInWrap.inert = !openInInteractive;
        openInWrap.setAttribute("aria-hidden", String(!openInShown));
      }
      const chevron = chevronRef.current;
      if (chevron !== null) {
        chevron.style.transform = `rotate(${visuals.chevronRotationDeg.toFixed(1)}deg)`;
      }
      if (desktopPanel) {
        window.desktopBridge?.setFloatingBotFrame?.(visuals.nativeFrame);
      }
    },
  );

  const syncCurrentVisuals = useStableCallback(() => {
    applyVisualsToDom(
      openSpringRef.current.x,
      morphSpringRef.current.x,
      pillHeightSpringRef.current.x,
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies Frame 0 hidden/clipped geometry before first paint so the unclipped timeline never flashes
  useLayoutEffect(() => {
    syncCurrentVisuals();
  }, [syncCurrentVisuals]);

  const kickSpringLoop = useStableCallback(() => {
    if (rafIdRef.current !== null) return;
    lastFrameTimeRef.current = null;
    if (desktopPanel && lastIgnoreMouseRef.current === true) {
      lastIgnoreMouseRef.current = false;
      window.desktopBridge?.setFloatingBotIgnoreMouseEvents?.(false);
    }
    const step = (timestamp: number) => {
      const prev = lastFrameTimeRef.current;
      lastFrameTimeRef.current = timestamp;
      const dt = prev === null ? 1 / 120 : (timestamp - prev) / 1000;
      const reduced = readReducedMotion();
      const openSpring = openSpringRef.current;
      const morphSpring = morphSpringRef.current;
      const pillHeightSpring = pillHeightSpringRef.current;

      let openDone = false;
      let morphDone = false;
      let pillDone = false;
      if (reduced) {
        openSpring.x = openSpring.target;
        openSpring.v = 0;
        morphSpring.x = morphSpring.target;
        morphSpring.v = 0;
        pillHeightSpring.x = pillHeightSpring.target;
        pillHeightSpring.v = 0;
        openDone = true;
        morphDone = true;
        pillDone = true;
      } else {
        openDone = stepSpring(openSpring, dt, 1.0, 0.25);
        morphDone = stepSpring(morphSpring, dt, 0.96, 0.27);
        pillDone = stepSpring(pillHeightSpring, dt, 1.0, 0.18);
      }

      applyVisualsToDom(openSpring.x, morphSpring.x, pillHeightSpring.x);

      if (openDone && morphDone && pillDone) {
        rafIdRef.current = null;
        if (
          desktopPanel &&
          openSpring.target === 0 &&
          openSpring.x === 0 &&
          !useFloatingBotStore.getState().open
        ) {
          pointerSessionRef.current = null;
          floatingBotHeaderPressed = false;
          if (draggingRef.current) {
            draggingRef.current = false;
            window.desktopBridge?.setFloatingBotDrag?.(false);
          }
          window.desktopBridge?.setFloatingBotIgnoreMouseEvents?.(false);
          lastIgnoreMouseRef.current = false;
          void window.desktopBridge?.hideFloatingBot?.();
        }
        return;
      }
      rafIdRef.current = ownerWindow.requestAnimationFrame(step);
    };
    rafIdRef.current = ownerWindow.requestAnimationFrame(step);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives interruptible 120fps RK4 spring physics on open/morph transitions without React re-renders
  useEffect(() => {
    lastIgnoreMouseRef.current = null;
    if (!open) {
      pointerSessionRef.current = null;
      floatingBotHeaderPressed = false;
      if (desktopPanel && draggingRef.current) {
        draggingRef.current = false;
        window.desktopBridge?.setFloatingBotDrag?.(false);
      }
    }
    openSpringRef.current.target = open ? 1 : 0;
    morphSpringRef.current.target = expanded ? 1 : 0;
    kickSpringLoop();
    if (open) {
      const focusTimer = ownerWindow.setTimeout(() => {
        if (desktopPanel) {
          requestWorkspaceFocus({ area: "composer" }, ownerWindow.document);
        } else {
          cardRef.current?.querySelector<HTMLElement>('[data-testid="composer-editor"]')?.focus();
        }
      }, 36);
      return () => ownerWindow.clearTimeout(focusTimer);
    }
    return undefined;
  }, [open, expanded, desktopPanel, ownerWindow, kickSpringLoop]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes the current frame once native glass finishes attaching asynchronously
  useEffect(() => {
    if (nativeGlassKind !== "none" && openSpringRef.current.x > 0) {
      applyVisualsToDom(
        openSpringRef.current.x,
        morphSpringRef.current.x,
        pillHeightSpringRef.current.x,
      );
    }
  }, [nativeGlassKind, applyVisualsToDom]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels active animation frame and drag timer cleanly if the floating portal unmounts
  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        ownerWindow.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      pointerSessionRef.current = null;
      floatingBotHeaderPressed = false;
      if (desktopPanel && draggingRef.current) {
        draggingRef.current = false;
        window.desktopBridge?.setFloatingBotDrag?.(false);
      }
    };
  }, [ownerWindow, desktopPanel]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps native NSGlassEffectView dark/light appearance synced when theme toggles while settled
  useEffect(() => {
    const observer = new MutationObserver(() => {
      if (openSpringRef.current.x > 0) {
        applyVisualsToDom(
          openSpringRef.current.x,
          morphSpringRef.current.x,
          pillHeightSpringRef.current.x,
        );
      }
    });
    observer.observe(ownerWindow.document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme-id"],
    });
    return () => observer.disconnect();
  }, [ownerWindow, applyVisualsToDom]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- smoothly springs Compact Pill height when multi-line drafts or attachments resize the composer overlay
  useEffect(() => {
    const host = chatWrapRef.current;
    if (host === null) return;
    let observedTarget: Element | null = null;
    let stopResize: (() => void) | null = null;
    const attachComposerObserver = () => {
      const targetEl =
        host.querySelector('[data-chat-composer-overlay="true"]') ??
        host.querySelector('[data-slot="composer-shell"]');
      if (targetEl === observedTarget) return;
      stopResize?.();
      stopResize = null;
      observedTarget = targetEl;
      if (targetEl !== null) {
        stopResize = observeResize(targetEl, (entries) => {
          const entry = entries[0];
          if (!entry) return;
          const rawHeight = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
          if (rawHeight <= 0) return;
          const nextHeight = clampFloatingBotPillHeight(rawHeight);
          const spring = pillHeightSpringRef.current;
          if (Math.abs(nextHeight - spring.target) < 1) return;
          if (!useFloatingBotStore.getState().open) {
            spring.x = nextHeight;
            spring.v = 0;
            spring.target = nextHeight;
            applyVisualsToDom(openSpringRef.current.x, morphSpringRef.current.x, spring.x);
            return;
          }
          spring.target = nextHeight;
          if (morphSpringRef.current.x < 0.999) {
            kickSpringLoop();
          } else {
            spring.x = nextHeight;
            spring.v = 0;
          }
        });
      }
    };
    attachComposerObserver();
    const mutationObserver = new MutationObserver(attachComposerObserver);
    mutationObserver.observe(host, { childList: true, subtree: true });
    return () => {
      mutationObserver.disconnect();
      stopResize?.();
    };
  }, [applyVisualsToDom, kickSpringLoop]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-expands Compact Pill into Sheet when a bot turn begins or needs approval/input
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;
    if (!open || expanded) return;
    if (
      status === "approval" ||
      status === "input" ||
      ((status === "working" || status === "preparing") &&
        prev !== "working" &&
        prev !== "preparing")
    ) {
      setFloatingBotExpanded(true);
    }
  }, [open, expanded, status]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-expands Compact Pill into Sheet when in-thread Find opens so the find bar is not clipped
  useEffect(() => {
    if (open && !expanded && threadFindOpen) {
      setFloatingBotExpanded(true);
    }
  }, [open, expanded, threadFindOpen]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles Esc dismissal, ArrowUp/Enter Pill-to-Sheet morph, and click-through outside the glass rect
  useEffect(() => {
    const doc = ownerWindow.document;
    const isAltBackquoteToggle = (event: KeyboardEvent): boolean => {
      const isModifiedDeadKey =
        !event.isComposing &&
        event.key === "Dead" &&
        (event.altKey || event.metaKey || event.ctrlKey);
      if (event.repeat || event.isComposing || (event.keyCode === 229 && !isModifiedDeadKey)) {
        return false;
      }
      return (
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        (event.code === "Backquote" || event.key === "`")
      );
    };

    const onCaptureToggleKeyDown = (event: KeyboardEvent) => {
      if (!useFloatingBotStore.getState().open || !isAltBackquoteToggle(event)) return;
      const targetEl = isElementOfAnyWindow(event.target) ? event.target : null;
      const insideCard = targetEl !== null && cardRef.current?.contains(targetEl) === true;
      if (!desktopPanel && !insideCard) return;
      event.preventDefault();
      event.stopPropagation();
      closeFloatingBot();
    };

    const onBubbleKeyDown = (event: KeyboardEvent) => {
      if (!useFloatingBotStore.getState().open) return;
      if (event.repeat || event.isComposing || event.keyCode === 229) return;
      const targetEl = isElementOfAnyWindow(event.target) ? event.target : null;
      const insideCard = targetEl !== null && cardRef.current?.contains(targetEl) === true;
      if (!desktopPanel && !insideCard) return;

      if (event.key === "Escape") {
        if (hasOpenPopup(doc)) return;
        const inEditor = targetEl?.closest(".ProseMirror") !== null;
        if (event.defaultPrevented && !inEditor) return;
        event.preventDefault();
        closeFloatingBot();
        return;
      }

      if (!useFloatingBotStore.getState().expanded) {
        const editor = targetEl?.closest(".ProseMirror");
        if (editor !== null && editor !== undefined) {
          const text = editor.textContent?.trim() ?? "";
          if (event.key === "ArrowUp" && text.length === 0) {
            event.preventDefault();
            setFloatingBotExpanded(true);
          } else if (event.key === "Enter" && !event.shiftKey && text.length > 0) {
            setFloatingBotExpanded(true);
          }
        }
      }
    };

    const setIgnoreMouse = (ignore: boolean) => {
      // Main process only flips ignore true -> false autonomously (never false -> true), so
      // caching `false` is invariant-safe while `true` always reaches main for O(1) dedupe.
      if (!ignore && lastIgnoreMouseRef.current === false) return;
      lastIgnoreMouseRef.current = ignore;
      window.desktopBridge?.setFloatingBotIgnoreMouseEvents?.(ignore);
    };

    const clearStaleDrag = () => {
      if (!draggingRef.current && pointerSessionRef.current === null && !floatingBotHeaderPressed) {
        return;
      }
      pointerSessionRef.current = null;
      floatingBotHeaderPressed = false;
      if (draggingRef.current) {
        draggingRef.current = false;
        window.desktopBridge?.setFloatingBotDrag?.(false);
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!desktopPanel || !useFloatingBotStore.getState().open) return;
      if (event.buttons === 0) clearStaleDrag();
      if (
        draggingRef.current ||
        pointerSessionRef.current !== null ||
        event.buttons !== 0 ||
        rafIdRef.current !== null
      ) {
        setIgnoreMouse(false);
        return;
      }
      if (popupContainer.childElementCount > 0 && hasOpenPopup(doc)) {
        setIgnoreMouse(false);
        return;
      }
      const rect = lastNativeFrameRef.current;
      if (rect === null) return;
      const inside =
        event.clientX >= rect.x - CLICK_THROUGH_APPROACH_PAD_PX &&
        event.clientX <= rect.x + rect.width + CLICK_THROUGH_APPROACH_PAD_PX &&
        event.clientY >= rect.y - CLICK_THROUGH_APPROACH_PAD_PX &&
        event.clientY <= rect.y + rect.height + CLICK_THROUGH_APPROACH_PAD_PX;
      setIgnoreMouse(!inside);
    };

    const onWindowPointerUp = () => {
      if (desktopPanel) clearStaleDrag();
    };
    const onPointerLeave = () => {
      lastIgnoreMouseRef.current = null;
    };

    ownerWindow.addEventListener("keydown", onCaptureToggleKeyDown, true);
    ownerWindow.addEventListener("keydown", onBubbleKeyDown);
    if (desktopPanel) {
      ownerWindow.addEventListener("pointermove", onPointerMove);
      ownerWindow.addEventListener("pointerup", onWindowPointerUp);
      doc.documentElement.addEventListener("pointerleave", onPointerLeave);
    }
    return () => {
      ownerWindow.removeEventListener("keydown", onCaptureToggleKeyDown, true);
      ownerWindow.removeEventListener("keydown", onBubbleKeyDown);
      if (desktopPanel) {
        ownerWindow.removeEventListener("pointermove", onPointerMove);
        ownerWindow.removeEventListener("pointerup", onWindowPointerUp);
        doc.documentElement.removeEventListener("pointerleave", onPointerLeave);
      }
    };
  }, [ownerWindow, popupContainer, desktopPanel]);

  const handleHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const targetEl = isElementOfAnyWindow(event.target) ? event.target : null;
    if (targetEl?.closest(INTERACTIVE_HEADER_SELECTOR)) return;
    // Keeping focus in the composer prevents focus-shift flickers while grabbing the drag bar.
    event.preventDefault();
    if (desktopPanel && lastIgnoreMouseRef.current !== false) {
      lastIgnoreMouseRef.current = false;
      window.desktopBridge?.setFloatingBotIgnoreMouseEvents?.(false);
    }
    floatingBotHeaderPressed = true;
    pointerSessionRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dragging: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleHeaderPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const session = pointerSessionRef.current;
    if (session === null || session.pointerId !== event.pointerId || session.dragging) return;
    if (!desktopPanel) return;
    const distance = Math.hypot(event.clientX - session.startX, event.clientY - session.startY);
    if (distance < DRAG_THRESHOLD_PX) return;
    session.dragging = true;
    draggingRef.current = true;
    window.desktopBridge?.setFloatingBotDrag?.(true);
  };

  const finishHeaderPointer = (
    event: ReactPointerEvent<HTMLDivElement>,
    allowExpandClick: boolean,
  ) => {
    const session = pointerSessionRef.current;
    if (session === null || session.pointerId !== event.pointerId) return;
    pointerSessionRef.current = null;
    floatingBotHeaderPressed = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (session.dragging) {
      draggingRef.current = false;
      if (desktopPanel) window.desktopBridge?.setFloatingBotDrag?.(false);
      return;
    }
    if (allowExpandClick && !useFloatingBotStore.getState().expanded) {
      setFloatingBotExpanded(true);
    }
  };

  const handleHeaderDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const targetEl = isElementOfAnyWindow(event.target) ? event.target : null;
    if (targetEl?.closest(INTERACTIVE_HEADER_SELECTOR)) return;
    if (useFloatingBotStore.getState().expanded) {
      setFloatingBotExpanded(false);
    }
  };

  const openInMainApp = () => {
    closeFloatingBot();
    void window.desktopBridge?.revealWindow();
    openBotPane(router);
  };

  const toggleExpanded = () => {
    setFloatingBotExpanded(!useFloatingBotStore.getState().expanded);
  };

  return (
    <div
      className={cn(
        "relative select-none",
        desktopPanel ? "h-dvh w-dvw overflow-hidden bg-transparent" : "h-full w-full",
      )}
      inert={!open || undefined}
    >
      <div
        ref={cardRef}
        role="dialog"
        aria-label={gt`Floating bot`}
        data-slot="floating-bot-card"
        data-floating-bot-surface=""
        data-expanded={expanded ? "true" : "false"}
        data-native-glass={nativeGlassKind}
        className="floating-bot-glass absolute flex flex-col overflow-hidden text-foreground outline-none will-change-[transform,opacity,clip-path]"
        style={CARD_BASE_STYLE}
      >
        {/* Single unified header glides along the animated top clip edge so Pill ↔ Sheet never drops or overlaps */}
        <div
          ref={headerRef}
          data-slot="floating-bot-header"
          onPointerDown={handleHeaderPointerDown}
          onPointerMove={handleHeaderPointerMove}
          onPointerUp={(event) => finishHeaderPointer(event, true)}
          onPointerCancel={(event) => finishHeaderPointer(event, false)}
          onLostPointerCapture={(event) => finishHeaderPointer(event, false)}
          onDoubleClick={handleHeaderDoubleClick}
          className="absolute inset-x-0 top-0 z-30 flex h-11 cursor-grab items-center gap-1.5 border-b border-foreground/8 px-3 active:cursor-grabbing"
        >
          <div className="relative flex h-full min-w-0 flex-1 items-center">
            <div
              ref={pillContentRef}
              data-slot="floating-bot-pill-header"
              className="absolute inset-0 flex min-w-0 items-center gap-2"
            >
              <FloatingBotPillSummary threadRef={threadRef} status={status} />
            </div>
            <div
              ref={sheetContentRef}
              data-slot="floating-bot-sheet-header"
              className="absolute inset-0 flex min-w-0 items-center gap-1.5"
            >
              <FloatingBotSheetControls environmentId={target.environmentId} status={status} />
            </div>
          </div>
          <FloatingBotHeaderActions
            environmentId={target.environmentId}
            expanded={expanded}
            pinned={pinned}
            openInWrapRef={openInWrapRef}
            chevronRef={chevronRef}
            onSyncVisuals={syncCurrentVisuals}
            onToggleExpanded={toggleExpanded}
            onTogglePin={toggleFloatingBotPinned}
            onOpenMain={openInMainApp}
            onClose={closeFloatingBot}
          />
        </div>

        {/* Single live Bot ChatView — composer stays anchored at the bottom through Pill ↔ Sheet morph */}
        <div
          ref={chatWrapRef}
          data-floating-bot-chat-root=""
          className="relative z-10 flex min-h-0 flex-1 flex-col pt-11 select-text"
        >
          {canRenderChat ? (
            <FloatingBotThread
              key={scopedThreadKey(threadRef)}
              target={target}
              threadRef={threadRef}
              ChatViewComponent={ChatViewComponent}
            />
          ) : (
            <PoppedOutThreadState threadRef={threadRef} />
          )}
        </div>
      </div>
    </div>
  );
}

function FloatingBotPillSummary({
  threadRef,
  status,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: string | null;
}) {
  const gt = useGT();
  const identities = useEnvironmentIdentities();
  const turnItems = useTimelineVisibleTurnItems(threadRef);
  const tail = turnItems.slice(-BOT_ACTIVITY_TURN_ITEM_TAIL);
  const latestAssistantItemId = findLatestActiveBotAssistantItemId(tail);
  const liveAssistantText = useAssistantMessageText(threadRef, latestAssistantItemId);
  const { text, hasReasoning, emotion } = resolveBotAgentText(
    tail,
    latestAssistantItemId,
    liveAssistantText,
  );
  const machine =
    identities.find((identity) => identity.environmentId === threadRef.environmentId)?.label ??
    threadRef.environmentId;
  const isWorking = status === "working" || status === "preparing";
  const dotClass =
    emotion !== null &&
    (status === null || status === "ready" || status === "working" || status === "preparing")
      ? botEmotionDotClass(emotion)
      : resolveStatusDotClass(status);
  const peekText =
    text ??
    (hasReasoning
      ? gt({ context: "status of an agent reasoning" })`Thinking`
      : isWorking
        ? gt`Working`
        : null);

  return (
    <>
      <span
        aria-hidden
        className={cn(
          "size-2 shrink-0 rounded-full",
          dotClass,
          isWorking && "motion-safe:animate-status-pulse",
        )}
      />
      <div className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs text-foreground/90">
        <span className="shrink-0 font-semibold">
          {gt({ context: "name of the one ongoing assistant conversation" })`Bot`}
        </span>
        <span className="shrink-0 rounded-full bg-foreground/8 px-1.5 py-0.5 text-2xs text-muted-foreground">
          {machine}
        </span>
        {peekText !== null ? (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{peekText}</span>
        ) : null}
      </div>
    </>
  );
}

function FloatingBotSheetControls({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: string | null;
}) {
  const gt = useGT();
  const router = useRouter();
  const identities = useEnvironmentIdentities();
  const machines = useEnvironmentMachines();
  const botEnvironmentIds = useAtomValue(botEnvironmentIdsAtom);
  const workspaceRoot = useAtomValue(botWorkspaceRootAtom(environmentId));
  const labelOf = (id: EnvironmentId) =>
    identities.find((identity) => identity.environmentId === id)?.label ?? id;
  const machine = labelOf(environmentId);
  const isWorking = status === "working" || status === "preparing";

  return (
    <>
      <span
        aria-hidden
        className={cn(
          "size-2 shrink-0 rounded-full",
          resolveStatusDotClass(status),
          isWorking && "motion-safe:animate-status-pulse",
        )}
      />
      <Menu>
        <MenuTrigger render={<Button size="xs" variant="ghost" className="min-w-0 shrink" />}>
          <EnvironmentMachineIcon aria-hidden kind={machines.get(environmentId) ?? "server"} />
          <span className="max-w-36 truncate text-xs font-medium">{machine}</span>
          <ChevronDownIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup
            value={environmentId}
            onValueChange={(next: EnvironmentId) =>
              void updateClientSettings({ botEnvironmentId: next })
            }
          >
            {botEnvironmentIds.map((id) => (
              <MenuRadioItem key={id} value={id} closeOnClick>
                <span className="flex items-center gap-2">
                  <EnvironmentMachineIcon aria-hidden kind={machines.get(id) ?? "server"} />
                  <span className="flex-1 truncate">{labelOf(id)}</span>
                  <MenuRadioItemIndicator />
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
          <MenuSeparator />
          <MenuItem
            onClick={() =>
              void router.navigate({ to: "/settings/connections", hash: "remote-environments" })
            }
          >
            <SettingsIcon aria-hidden />
            {gt`Manage environments`}
          </MenuItem>
        </MenuPopup>
      </Menu>
      <SharedTooltipTrigger
        label={workspaceRoot ?? gt`Bot folder`}
        side="bottom"
        variant={workspaceRoot === null ? "default" : "path"}
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Bot folder`}
            onClick={() =>
              void router.navigate({
                to: "/settings/worktrees",
                search: { machine: environmentId },
                hash: "storage-bot-location",
              })
            }
          />
        }
      >
        <FolderCogIcon aria-hidden />
      </SharedTooltipTrigger>
    </>
  );
}

function FloatingBotHeaderActions({
  environmentId,
  expanded,
  pinned,
  openInWrapRef,
  chevronRef,
  onSyncVisuals,
  onToggleExpanded,
  onTogglePin,
  onOpenMain,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly expanded: boolean;
  readonly pinned: boolean;
  readonly openInWrapRef: RefObject<HTMLDivElement | null>;
  readonly chevronRef: RefObject<HTMLSpanElement | null>;
  readonly onSyncVisuals: () => void;
  readonly onToggleExpanded: () => void;
  readonly onTogglePin: () => void;
  readonly onOpenMain: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const workspaceRoot = useAtomValue(botWorkspaceRootAtom(environmentId));
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const availableEditors =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.availableEditors ??
    EMPTY_EDITORS;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const remoteOpenState = useRemoteOpenState(environmentId);
  const showOpenInPicker = shouldShowOpenInPicker({
    activeProjectName: workspaceRoot ?? undefined,
    activeThreadEnvironmentId: environmentId,
    primaryEnvironmentId,
    hostEnvironmentId,
    remoteOpenMode: remoteOpenState.mode,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-applies header opacity/inert state if OpenInPicker mounts asynchronously while settled in Pill mode
  useLayoutEffect(() => {
    if (showOpenInPicker) onSyncVisuals();
  }, [showOpenInPicker, onSyncVisuals]);

  return (
    <div className="ml-auto flex shrink-0 items-center gap-0.5">
      {showOpenInPicker ? (
        <div ref={openInWrapRef} className="mr-0.5 flex items-center">
          <OpenInPicker
            environmentId={environmentId}
            keybindings={keybindings}
            availableEditors={availableEditors}
            openInCwd={workspaceRoot}
            displayMode="toolbar"
            compact
            enableShortcut={false}
          />
        </div>
      ) : null}
      <SharedTooltipTrigger
        label={expanded ? gt`Collapse to compact pill` : gt`Expand conversation`}
        side="bottom"
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={expanded ? gt`Collapse to compact pill` : gt`Expand conversation`}
            onClick={onToggleExpanded}
          />
        }
      >
        <span ref={chevronRef} className="inline-flex">
          <ChevronUpIcon />
        </span>
      </SharedTooltipTrigger>
      <SharedTooltipTrigger
        label={pinned ? gt`Unpin floating bot` : gt`Pin floating bot`}
        side="bottom"
        render={
          <Button
            size="icon-xs"
            variant={pinned ? "secondary" : "ghost"}
            aria-label={pinned ? gt`Unpin floating bot` : gt`Pin floating bot`}
            aria-pressed={pinned}
            onClick={onTogglePin}
          />
        }
      >
        <PinIcon />
      </SharedTooltipTrigger>
      <SharedTooltipTrigger
        label={gt`Open in main window`}
        side="bottom"
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Open in main window`}
            onClick={onOpenMain}
          />
        }
      >
        <Maximize2Icon />
      </SharedTooltipTrigger>
      <SharedTooltipTrigger
        label={gt`Close bot`}
        side="bottom"
        render={
          <Button size="icon-xs" variant="ghost" aria-label={gt`Close bot`} onClick={onClose} />
        }
      >
        <XIcon />
      </SharedTooltipTrigger>
    </div>
  );
}

function FloatingBotThread({
  target,
  threadRef,
  ChatViewComponent,
}: {
  readonly target: BotTarget;
  readonly threadRef: ScopedThreadRef;
  readonly ChatViewComponent: typeof import("./ChatView").default;
}) {
  const gt = useGT();
  const messages = useMessages();
  const router = useRouter();
  const shell = useQuietThreadShell(threadRef);
  const threadKey = scopedThreadKey(threadRef);
  const failure = useBotPaneStore((state) =>
    state.creation?.threadKey === threadKey ? state.creation.failure : null,
  );
  const missing = shell === null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ensures the bot thread exists on its machine the first time the floating bot mounts
  useEffect(() => {
    if (missing) createBotThread(target);
  }, [missing, target]);

  const openFull = () =>
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  const panel: SideChatParentPanel = {
    hostRef: threadRef,
    openToolDiff: openFull,
    runShellCommand: openFull,
    alwaysExpandedComposer: true,
  };

  if (shell === null) {
    return failure === null ? (
      <Empty className="flex-1">
        <Spinner size="md" tone="muted" />
      </Empty>
    ) : (
      <Empty className="flex-1">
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
          <Button size="sm" onClick={() => createBotThread(target)}>
            <T>Try again</T>
          </Button>
        </EmptyContent>
      </Empty>
    );
  }

  return (
    <div data-side-chat-pane={threadRef.threadId} className="flex min-h-0 flex-1 flex-col">
      <SideThreadPanelContext value={false}>
        <BackgroundThreadContext value>
          <ComposerHandleContext value={null}>
            <ChatViewComponent
              environmentId={threadRef.environmentId}
              threadId={threadRef.threadId}
              routeKind="server"
              embedded={panel}
            />
          </ComposerHandleContext>
        </BackgroundThreadContext>
      </SideThreadPanelContext>
    </div>
  );
}
