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
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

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
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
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
import { OwnerWindowContext } from "../lib/ownerWindow";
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

function hasOpenPopup(doc: Document): boolean {
  return Array.from(doc.querySelectorAll(FLOATING_OPEN_POPUP_SELECTOR)).some(
    (node) => node.closest("[inert], [hidden]") === null,
  );
}

function createFloatingBotRouter(router: AppRouter): AppRouter {
  const navigate = (options: NavigateOptions) => {
    closeFloatingBot();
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
    </div>,
    document.body,
  );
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
  const botPaneOpen = useBotPaneStore((state) => state.open);
  const routeTarget = useThreadRouteTarget();
  const threadRef = scopeThreadRef(target.environmentId, target.threadId);
  const poppedOut = useThreadPopout(threadRef) !== undefined;
  const shell = useQuietThreadShell(threadRef);
  const status = shell === null ? null : resolveThreadListStatus(shell);
  const routeShowsBot =
    routeTarget?.kind === "server" &&
    routeTarget.threadRef.environmentId === target.environmentId &&
    routeTarget.threadRef.threadId === target.threadId;
  const canRenderChat = !botPaneOpen && !routeShowsBot && !poppedOut;

  const cardRef = useRef<HTMLDivElement>(null);
  const pillHeaderRef = useRef<HTMLDivElement>(null);
  const sheetHeaderRef = useRef<HTMLDivElement>(null);
  const chatWrapRef = useRef<HTMLDivElement>(null);
  const pillHeightRef = useRef(FLOATING_BOT_DEFAULT_PILL_HEIGHT);
  const openSpringRef = useRef<SpringState>({ x: 0, v: 0, target: 0 });
  const morphSpringRef = useRef<SpringState>({ x: 0, v: 0, target: 0 });
  const rafIdRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number | null>(null);
  const lastNativeFrameRef = useRef<FloatingBotGlassFrame | null>(null);
  const lastIgnoreMouseRef = useRef<boolean | null>(null);
  const draggingRef = useRef(false);
  const dragPointerRef = useRef<{ x: number; y: number } | null>(null);
  const prevStatusRef = useRef<string | null>(status);

  const readIsDark = () => ownerWindow.document.documentElement.classList.contains("dark");
  const readReducedMotion = () =>
    ownerWindow.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

  const applyVisualsToDom = useStableCallback((openValue: number, morphValue: number) => {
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
      pillHeight: pillHeightRef.current,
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

    const pillHeader = pillHeaderRef.current;
    if (pillHeader !== null) {
      pillHeader.style.transform = `translate3d(0, ${visuals.topClip.toFixed(2)}px, 0)`;
      pillHeader.style.opacity = visuals.pillHeaderOpacity.toFixed(4);
      pillHeader.style.pointerEvents = visuals.pillHeaderOpacity > 0.12 ? "auto" : "none";
    }
    const sheetHeader = sheetHeaderRef.current;
    if (sheetHeader !== null) {
      sheetHeader.style.opacity = visuals.sheetHeaderOpacity.toFixed(4);
      sheetHeader.style.pointerEvents = visuals.sheetHeaderOpacity > 0.12 ? "auto" : "none";
    }
    if (desktopPanel) {
      window.desktopBridge?.setFloatingBotFrame?.(visuals.nativeFrame);
    }
  });

  const kickSpringLoop = useStableCallback(() => {
    if (rafIdRef.current !== null) return;
    lastFrameTimeRef.current = null;
    const step = (timestamp: number) => {
      const prev = lastFrameTimeRef.current;
      lastFrameTimeRef.current = timestamp;
      const dt = prev === null ? 1 / 120 : (timestamp - prev) / 1000;
      const reduced = readReducedMotion();
      const openSpring = openSpringRef.current;
      const morphSpring = morphSpringRef.current;

      let openDone = false;
      let morphDone = false;
      if (reduced) {
        openSpring.x = openSpring.target;
        openSpring.v = 0;
        morphSpring.x = morphSpring.target;
        morphSpring.v = 0;
        openDone = true;
        morphDone = true;
      } else {
        openDone = stepSpring(openSpring, dt, 1.0, 0.25);
        morphDone = stepSpring(morphSpring, dt, 0.96, 0.27);
      }

      applyVisualsToDom(openSpring.x, morphSpring.x);

      if (openDone && morphDone) {
        rafIdRef.current = null;
        if (desktopPanel && openSpring.target === 0 && openSpring.x === 0) {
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
    openSpringRef.current.target = open ? 1 : 0;
    morphSpringRef.current.target = expanded ? 1 : 0;
    kickSpringLoop();
    if (open) {
      const focusTimer = ownerWindow.setTimeout(() => {
        requestWorkspaceFocus({ area: "composer" }, ownerWindow.document);
      }, 36);
      return () => ownerWindow.clearTimeout(focusTimer);
    }
    return undefined;
  }, [open, expanded, ownerWindow, kickSpringLoop]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes the current frame once native glass finishes attaching asynchronously
  useEffect(() => {
    if (nativeGlassKind !== "none" && openSpringRef.current.x > 0) {
      applyVisualsToDom(openSpringRef.current.x, morphSpringRef.current.x);
    }
  }, [nativeGlassKind, applyVisualsToDom]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels active animation frame cleanly if the floating portal unmounts
  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        ownerWindow.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [ownerWindow]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps native NSGlassEffectView dark/light appearance synced when theme toggles while settled
  useEffect(() => {
    const observer = new MutationObserver(() => {
      if (openSpringRef.current.x > 0) {
        applyVisualsToDom(openSpringRef.current.x, morphSpringRef.current.x);
      }
    });
    observer.observe(ownerWindow.document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme-id"],
    });
    return () => observer.disconnect();
  }, [ownerWindow, applyVisualsToDom]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks real ChatComposer height so Compact Pill wraps multi-line drafts or attachments without clipping
  useEffect(() => {
    const host = chatWrapRef.current;
    if (host === null) return;
    let observedComposer: Element | null = null;
    let stopResize: (() => void) | null = null;
    const attachComposerObserver = () => {
      const composer = host.querySelector('[data-slot="composer-shell"]');
      if (composer === observedComposer) return;
      stopResize?.();
      stopResize = null;
      observedComposer = composer;
      if (composer !== null) {
        stopResize = observeResize(composer, (entries) => {
          const entry = entries[0];
          if (!entry) return;
          const nextHeight = clampFloatingBotPillHeight(entry.contentRect.height);
          if (nextHeight !== pillHeightRef.current) {
            pillHeightRef.current = nextHeight;
            applyVisualsToDom(openSpringRef.current.x, morphSpringRef.current.x);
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
  }, [applyVisualsToDom]);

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles Esc dismissal, ArrowUp/Enter Pill-to-Sheet morph, and click-through outside the glass rect
  useEffect(() => {
    const doc = ownerWindow.document;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!useFloatingBotStore.getState().open) return;
      if (event.repeat || event.isComposing || event.keyCode === 229) return;

      if (
        !desktopPanel &&
        event.altKey &&
        (event.code === "Backquote" || event.key === "`" || event.key === "Dead")
      ) {
        event.preventDefault();
        closeFloatingBot();
        return;
      }

      if (event.key === "Escape") {
        if (hasOpenPopup(doc)) return;
        const targetEl = event.target instanceof Element ? event.target : null;
        const inEditor = targetEl?.closest(".ProseMirror") !== null;
        if (event.defaultPrevented && !inEditor) return;
        event.preventDefault();
        closeFloatingBot();
        return;
      }

      if (!useFloatingBotStore.getState().expanded) {
        const targetEl = event.target instanceof Element ? event.target : null;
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

    const onPointerMove = (event: PointerEvent) => {
      if (!desktopPanel || !useFloatingBotStore.getState().open) return;
      if (draggingRef.current) {
        if (lastIgnoreMouseRef.current !== false) {
          lastIgnoreMouseRef.current = false;
          window.desktopBridge?.setFloatingBotIgnoreMouseEvents?.(false);
        }
        return;
      }
      if (popupContainer.childElementCount > 0 && hasOpenPopup(doc)) {
        if (lastIgnoreMouseRef.current !== false) {
          lastIgnoreMouseRef.current = false;
          window.desktopBridge?.setFloatingBotIgnoreMouseEvents?.(false);
        }
        return;
      }
      const rect = lastNativeFrameRef.current;
      if (rect === null) return;
      const pad = 8;
      const inside =
        event.clientX >= rect.x - pad &&
        event.clientX <= rect.x + rect.width + pad &&
        event.clientY >= rect.y - pad &&
        event.clientY <= rect.y + rect.height + pad;
      const nextIgnore = !inside;
      if (nextIgnore !== lastIgnoreMouseRef.current) {
        lastIgnoreMouseRef.current = nextIgnore;
        window.desktopBridge?.setFloatingBotIgnoreMouseEvents?.(nextIgnore);
      }
    };

    ownerWindow.addEventListener("keydown", onKeyDown);
    if (desktopPanel) ownerWindow.addEventListener("pointermove", onPointerMove);
    return () => {
      ownerWindow.removeEventListener("keydown", onKeyDown);
      if (desktopPanel) ownerWindow.removeEventListener("pointermove", onPointerMove);
    };
  }, [ownerWindow, popupContainer, desktopPanel]);

  const handleHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!desktopPanel || event.button !== 0) return;
    const targetEl = event.target instanceof Element ? event.target : null;
    if (targetEl?.closest("button, a, input, [role='menuitem'], [role='button']")) return;
    draggingRef.current = true;
    dragPointerRef.current = { x: event.screenX, y: event.screenY };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleHeaderPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || dragPointerRef.current === null) return;
    const deltaX = event.screenX - dragPointerRef.current.x;
    const deltaY = event.screenY - dragPointerRef.current.y;
    if (deltaX === 0 && deltaY === 0) return;
    dragPointerRef.current = { x: event.screenX, y: event.screenY };
    window.desktopBridge?.moveFloatingBotBy?.(deltaX, deltaY);
  };

  const handleHeaderPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    dragPointerRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const openInMainApp = () => {
    closeFloatingBot();
    void window.desktopBridge?.revealWindow();
    openBotPane(router);
  };

  const cardStyle: CSSProperties = {
    left: `${FLOATING_BOT_CARD_INSET_X}px`,
    bottom: `${FLOATING_BOT_CARD_BOTTOM_INSET}px`,
    width: `${FLOATING_BOT_CARD_WIDTH}px`,
    height: `${FLOATING_BOT_SHEET_HEIGHT}px`,
    transformOrigin: "center bottom",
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
        data-native-glass={nativeGlassKind}
        className="floating-bot-glass absolute flex flex-col overflow-hidden text-foreground outline-none will-change-[transform,opacity,clip-path]"
        style={cardStyle}
      >
        {/* Stage 2 full Liquid Glass header */}
        <div
          ref={sheetHeaderRef}
          onPointerDown={handleHeaderPointerDown}
          onPointerMove={handleHeaderPointerMove}
          onPointerUp={handleHeaderPointerUp}
          onPointerCancel={handleHeaderPointerUp}
          className="relative z-20 flex h-11 shrink-0 cursor-grab items-center gap-1.5 border-b border-foreground/10 px-3 active:cursor-grabbing"
        >
          <FloatingBotSheetHeader
            environmentId={target.environmentId}
            status={status}
            pinned={pinned}
            onCollapse={() => setFloatingBotExpanded(false)}
            onTogglePin={toggleFloatingBotPinned}
            onOpenMain={openInMainApp}
            onClose={closeFloatingBot}
          />
        </div>

        {/* Stage 1 compact Pill header — tracks the animated top clip edge seamlessly */}
        <div
          ref={pillHeaderRef}
          onPointerDown={handleHeaderPointerDown}
          onPointerMove={handleHeaderPointerMove}
          onPointerUp={handleHeaderPointerUp}
          onPointerCancel={handleHeaderPointerUp}
          className="absolute inset-x-0 top-0 z-30 flex h-10 cursor-grab items-center gap-2 border-b border-foreground/8 px-3 active:cursor-grabbing"
        >
          <FloatingBotPillHeader
            threadRef={threadRef}
            status={status}
            pinned={pinned}
            onExpand={() => setFloatingBotExpanded(true)}
            onTogglePin={toggleFloatingBotPinned}
            onOpenMain={openInMainApp}
            onClose={closeFloatingBot}
          />
        </div>

        {/* Single live Bot ChatView — composer stays anchored at the bottom through Pill ↔ Sheet morph */}
        <div
          ref={chatWrapRef}
          data-floating-bot-chat-root=""
          className="relative flex min-h-0 flex-1 flex-col select-text"
        >
          {canRenderChat ? (
            <FloatingBotThread
              key={scopedThreadKey(threadRef)}
              target={target}
              threadRef={threadRef}
              ChatViewComponent={ChatViewComponent}
            />
          ) : poppedOut ? (
            <PoppedOutThreadState threadRef={threadRef} />
          ) : null}
        </div>
      </div>
    </div>
  );
}

function FloatingBotPillHeader({
  threadRef,
  status,
  pinned,
  onExpand,
  onTogglePin,
  onOpenMain,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: string | null;
  readonly pinned: boolean;
  readonly onExpand: () => void;
  readonly onTogglePin: () => void;
  readonly onOpenMain: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const identities = useEnvironmentIdentities();
  const turnItems = useTimelineVisibleTurnItems(threadRef);
  const tail = turnItems.slice(-BOT_ACTIVITY_TURN_ITEM_TAIL);
  const latestAssistantItemId = findLatestActiveBotAssistantItemId(tail);
  const liveAssistantText = useAssistantMessageText(threadRef, latestAssistantItemId);
  const { text, hasReasoning } = resolveBotAgentText(
    tail,
    latestAssistantItemId,
    liveAssistantText,
  );
  const machine =
    identities.find((identity) => identity.environmentId === threadRef.environmentId)?.label ??
    threadRef.environmentId;
  const isWorking = status === "working" || status === "preparing";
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
          resolveStatusDotClass(status),
          isWorking && "motion-safe:animate-status-pulse",
        )}
      />
      <button
        type="button"
        onClick={onExpand}
        className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs text-foreground/90 transition-opacity hover:opacity-100"
      >
        <span className="shrink-0 font-semibold">
          {gt({ context: "name of the one ongoing assistant conversation" })`Bot`}
        </span>
        <span className="shrink-0 rounded-full bg-foreground/8 px-1.5 py-0.5 text-2xs text-muted-foreground">
          {machine}
        </span>
        {peekText !== null ? (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{peekText}</span>
        ) : null}
      </button>
      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        <SharedTooltipTrigger
          label={gt`Expand conversation`}
          side="bottom"
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Expand conversation`}
              onClick={onExpand}
            />
          }
        >
          <ChevronUpIcon />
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
    </>
  );
}

function FloatingBotSheetHeader({
  environmentId,
  status,
  pinned,
  onCollapse,
  onTogglePin,
  onOpenMain,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: string | null;
  readonly pinned: boolean;
  readonly onCollapse: () => void;
  readonly onTogglePin: () => void;
  readonly onOpenMain: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const router = useRouter();
  const identities = useEnvironmentIdentities();
  const machines = useEnvironmentMachines();
  const botEnvironmentIds = useAtomValue(botEnvironmentIdsAtom);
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
          <span className="truncate text-xs font-medium">{machine}</span>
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
      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        {showOpenInPicker ? (
          <OpenInPicker
            environmentId={environmentId}
            keybindings={keybindings}
            availableEditors={availableEditors}
            openInCwd={workspaceRoot}
            displayMode="header"
          />
        ) : null}
        <SharedTooltipTrigger
          label={gt`Collapse to compact pill`}
          side="bottom"
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Collapse to compact pill`}
              onClick={onCollapse}
            />
          }
        >
          <ChevronDownIcon />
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
    </>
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
