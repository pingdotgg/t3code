import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { WIDGET_COPY } from "@t3tools/client-runtime/thread-widgets/copy";
import { attachWidgetApp } from "@t3tools/client-runtime/thread-widgets/live";
import {
  makeWidgetNewsReader,
  unreadNotifications,
  widgetKey,
  widgetThreadRef,
} from "@t3tools/client-runtime/thread-widgets/pins";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { T3View } from "@t3tools/shared/mcpAppHostApi";
import { useRouter } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { CheckIcon, Maximize2Icon, PanelRightIcon } from "lucide-react";
import { use, useEffect, useLayoutEffect, useRef, useState } from "react";

import { isConfirmDialogActive } from "../confirmDialog";
import { HiddenThreadContext } from "../components/chat/backgroundThread";
import { McpAppFrame } from "../components/chat/McpAppFrame";
import { Button } from "../components/ui/button";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { useStableCallback } from "../hooks/useStableCallback";
import { observeResize } from "../lib/observeResize";
import { isWindowWatched, useOwnerWindow } from "../lib/ownerWindow";
import { cn } from "../lib/utils";
import { useRightPanelStore } from "../rightPanelStore";
import { useEnvironmentScope } from "../state/session";
import { buildThreadRouteParams } from "../threadRoutes";
import { presentWidgetNotification } from "./presentWidgetNotification";
import { TONE_DOT, WidgetIcon } from "./WidgetIcon";
import {
  closePeek,
  closePeekOnEscape,
  keepPeek,
  leavePeek,
  openWidget,
  openWidgetNotification,
  setWidgetLive,
  showWidgetError,
  useWidgetLive,
  useWidgetViewStore,
} from "./widgetLiveStore";
import {
  readWidgetPin,
  threadWidgets,
  useThreadWidgetPins,
  type WidgetPin,
} from "./widgetPinsStore";

const START_DELAY_MS = 1_200;
/** How many closed widgets one thread keeps running. The rest start when they are opened. */
const MAX_BACKGROUND = 4;
const PEEK_WIDTH = 348;

/**
 * Runs the thread's pinned widgets. Moving an iframe in the document reloads it, so each app stays
 * in this layer for as long as it runs, and is drawn over its slot in the right panel, as a mini
 * page under its icon, or not at all.
 */
export function WidgetLayer(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onDraftMessage: (text: string) => boolean;
}) {
  const pins = useThreadWidgetPins(props.threadRef);
  const [settled, setSettled] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lets the thread finish opening before widgets start
  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), START_DELAY_MS);
    return () => {
      clearTimeout(timer);
      closePeek();
    };
  }, []);
  const awake = pins.filter((pin) => pin.sleeps !== true).slice(0, MAX_BACKGROUND);
  return (
    // The narrow window's panel is a modal sheet that hides the rest of the page from screen
    // readers, except live regions. The apps drawn over it are part of it, so this is one.
    <div aria-live="off">
      {pins.map((pin) => (
        <WidgetSurface
          key={pin.id}
          {...props}
          pin={pin}
          background={settled && awake.includes(pin)}
        />
      ))}
    </div>
  );
}

function WidgetSurface(props: {
  readonly threadRef: ScopedThreadRef;
  readonly pin: WidgetPin;
  readonly background: boolean;
  readonly onDraftMessage: (text: string) => boolean;
}) {
  const { threadRef, pin } = props;
  const m = useMessages();
  const view = useOwnerWindow();
  const key = widgetKey(threadRef, pin.id);
  const slot = useWidgetViewStore((state) => state.slots[key]);
  const anchor = useWidgetViewStore((state) =>
    state.peek?.key === key ? state.peek.anchor : undefined,
  );
  const maximized = useRightPanelStore(
    (state) => state.byThreadKey[scopedThreadKey(threadRef)]?.maximized === true,
  );
  const shown: T3View = slot ? (maximized ? "cover" : "panel") : anchor ? "peek" : "hidden";
  const inPanel = slot !== undefined;
  // Settings and Usage cover the thread, open mini included. It is still open, so it keeps running.
  const covered = use(HiddenThreadContext);
  const inView = !covered && inPanel;
  // Only the mini page fades out; a closing panel already covers the app's exit.
  const [previous, setPrevious] = useState({ shown, from: shown });
  if (previous.shown !== shown) setPrevious({ shown, from: previous.shown });
  const boxRef = useRef<HTMLDivElement>(null);
  // An app opened once stays loaded while it may run in the background.
  const [opened, setOpened] = useState(false);
  if (!opened && shown !== "hidden") setOpened(true);
  const mounted = shown !== "hidden" || props.background || (opened && pin.sleeps !== true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- places the running app over its panel slot, which moves with layout outside React
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (box === null || slot === undefined) return;
    const shell = slot.closest('[data-preview-panel-mode="inline"]');
    const sheet = slot.closest('[data-slot="sheet-viewport"]');
    box.style.maxHeight = "";
    box.style.zIndex = sheet ? String((Number(getComputedStyle(sheet).zIndex) || 0) + 1) : "";
    const place = () => {
      const rect = slot.getBoundingClientRect();
      box.style.left = `${rect.left}px`;
      box.style.top = `${rect.top}px`;
      box.style.width = `${rect.width}px`;
      box.style.height = `${rect.height}px`;
      // The panel uncovers its content as it opens, so the app is cut off at the same edge.
      const covered = shell ? shell.getBoundingClientRect().left - rect.left : 0;
      box.style.clipPath = covered > 0 ? `inset(0 0 0 ${covered}px)` : "";
    };
    place();
    if (!view.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      box.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: "ease-out" });
    }
    const stopObserving = observeResize(
      [
        slot,
        ...(shell ? [shell] : []),
        ...slot.ownerDocument.querySelectorAll('[data-slot="sidebar-gap"]'),
      ],
      place,
    );
    view.addEventListener("resize", place);
    sheet?.addEventListener("transitionend", place);
    return () => {
      stopObserving();
      view.removeEventListener("resize", place);
      sheet?.removeEventListener("transitionend", place);
      for (const property of ["left", "top", "height", "clip-path", "z-index"]) {
        box.style.removeProperty(property);
      }
      // React has already set the mini page's width by now, and `place` wrote over it.
      box.style.width = `${PEEK_WIDTH}px`;
    };
  }, [slot, view]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hangs the mini page from the icon and closes it on Escape or a press elsewhere
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (box === null || anchor === undefined || inPanel) return;
    const rect = anchor.getBoundingClientRect();
    box.style.top = `${rect.bottom + 8}px`;
    box.style.left = `${Math.max(8, Math.min(rect.left - 12, view.innerWidth - PEEK_WIDTH - 8))}px`;
    box.style.maxHeight = `${view.innerHeight - rect.bottom - 16}px`;
    if (useWidgetViewStore.getState().peek?.focus) {
      // It cannot take the focus while its fade still has it hidden.
      for (const animation of box.getAnimations()) animation.finish();
      box.focus();
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closePeekOnEscape();
    };
    const onPointerDown = (event: PointerEvent) => {
      // A question the app asked takes the press.
      if (isConfirmDialogActive(view)) return;
      const target = event.target as Node;
      if (!box.contains(target) && !anchor.contains(target)) closePeek();
    };
    // A press inside another app's frame sends no event here, but takes the focus.
    const onPointerOver = (event: PointerEvent) => {
      const target = event.target as Node;
      if (box.contains(target) || anchor.contains(target)) return;
      if (!box.contains(view.document.activeElement)) leavePeek();
    };
    view.addEventListener("pointerover", onPointerOver);
    view.addEventListener("keydown", onKeyDown, true);
    view.addEventListener("pointerdown", onPointerDown, true);
    view.addEventListener("resize", closePeek);
    return () => {
      view.removeEventListener("pointerover", onPointerOver);
      view.removeEventListener("keydown", onKeyDown, true);
      view.removeEventListener("pointerdown", onPointerDown, true);
      view.removeEventListener("resize", closePeek);
      // Someone else may have unpinned it.
      if (useWidgetViewStore.getState().peek?.anchor === anchor) closePeek();
      threadWidgets.markRead(threadRef, pin.id);
    };
  }, [anchor, inPanel, view, threadRef, pin.id]);

  const draft = useStableCallback(props.onDraftMessage);
  const router = useRouter();
  // Outlives this layer: a desktop notification may be clicked after the user has left the thread.
  const showThread = useStableCallback(() => {
    if (view !== window && !view.closed) return;
    const params: { threadId?: string } = router.state.matches.at(-1)?.params ?? {};
    if (params.threadId === threadRef.threadId) return;
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  });
  const [readNews] = useState(makeWidgetNewsReader);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops up news the server pushes, from an agent or the app
  useEffect(() => {
    // What was already waiting when the thread opened stays on the icon.
    const news = readNews(pin);
    if (inView && isWindowWatched(view)) {
      threadWidgets.markRead(threadRef, pin.id);
      return;
    }
    for (const entry of news) {
      void presentWidgetNotification(threadRef, pin, entry, view, showThread);
    }
  }, [pin, inView, threadRef, view, showThread, readNews]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the open app's news counts as seen once the user is back at the window
  useEffect(() => {
    if (!inView) return;
    const onReturn = () => {
      if (isWindowWatched(view)) threadWidgets.markRead(threadRef, pin.id);
    };
    view.addEventListener("focus", onReturn);
    view.document.addEventListener("visibilitychange", onReturn);
    return () => {
      view.removeEventListener("focus", onReturn);
      view.document.removeEventListener("visibilitychange", onReturn);
    };
  }, [inView, threadRef, pin.id, view]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an agent or the app can rename the widget while its tab, which the panel store names, is open
  useEffect(() => {
    useRightPanelStore.getState().renameWidget(threadRef, pin.id, pin.name);
  }, [threadRef, pin.id, pin.name]);
  const detach = useRef<(() => void) | undefined>(undefined);
  // A page can still answer just after it is gone.
  const running = useRef(false);
  const attachRunning = () => {
    running.current = true;
    return () => {
      running.current = false;
      detach.current?.();
      setWidgetLive(key, "status", undefined);
      setWidgetLive(key, "commands", undefined);
      setWidgetLive(key, "context", undefined);
    };
  };

  if (!mounted) return null;
  const peekHeight = pin.peekHeight;
  return (
    <div
      ref={boxRef}
      role={inPanel ? undefined : "dialog"}
      tabIndex={inPanel ? undefined : -1}
      aria-label={inPanel ? undefined : pin.name}
      inert={shown === "hidden"}
      data-widget-view={shown}
      onPointerEnter={keepPeek}
      onPointerLeave={(event) => {
        // Typing in the mini page keeps it open until a press elsewhere.
        if (anchor && !event.currentTarget.contains(view.document.activeElement)) leavePeek();
      }}
      style={inPanel ? undefined : { width: PEEK_WIDTH }}
      className={cn(
        "fixed z-30 flex flex-col overflow-hidden outline-none [-webkit-app-region:no-drag]",
        !inPanel &&
          "z-45 origin-top-left rounded-xl border border-border bg-popover text-popover-foreground shadow-xl",
        !inPanel &&
          (shown === "peek" || previous.from === "peek") &&
          "motion-safe:transition-[opacity,scale,translate,visibility] motion-safe:duration-150 motion-safe:ease-out",
        shown === "hidden" && "invisible -translate-y-1 scale-98 opacity-0",
      )}
    >
      {inPanel ? null : <PeekHeader threadRef={threadRef} pin={pin} />}
      <div
        // A new page starts without the last one's status, commands and selection.
        key={pin.app.attachmentId}
        ref={attachRunning}
        className={cn("min-h-0", inPanel && "flex-1")}
        style={inPanel ? undefined : { height: peekHeight ?? 0 }}
      >
        <McpAppFrame
          environmentId={threadRef.environmentId}
          threadId={(pin.source?.threadId ?? threadRef.threadId) as ThreadId}
          conversationThreadId={widgetThreadRef(threadRef, pin).threadId}
          itemId={pin.source?.itemId ?? null}
          revision={pin.source?.revision ?? ""}
          app={pin.app}
          widget={{
            view: covered ? "hidden" : shown,
            threadRef,
            pinId: pin.id,
            draft,
            live: (field, value) => setWidgetLive(key, field, value),
            open: (_pin, wanted) => {
              const kept = readWidgetPin(threadRef, pin.id);
              if (kept) openWidget(threadRef, kept, wanted === "panel" ? "side" : wanted);
            },
            close: (from) => {
              if (from === "peek") closePeek();
              else useRightPanelStore.getState().close(threadRef);
            },
            pin: () => readWidgetPin(threadRef, pin.id),
            change: async (change) => {
              const result = await threadWidgets.change(threadRef, pin.id, change);
              return result._tag === "Success" ? result.value.version : undefined;
            },
            onReady: (emit) => {
              if (!running.current) return;
              detach.current?.();
              detach.current = attachWidgetApp(key, emit);
            },
          }}
          onEscape={shown === "peek" ? closePeekOnEscape : undefined}
          widgetData={{ data: pin.data, version: pin.version }}
          onSendMessage={(text) => threadWidgets.send(threadRef, pin, text, m)}
        />
      </div>
    </div>
  );
}

function PeekHeader(props: { readonly threadRef: ScopedThreadRef; readonly pin: WidgetPin }) {
  const { threadRef, pin } = props;
  const gt = useGT();
  const m = useMessages();
  const { status } = useWidgetLive(widgetKey(threadRef, pin.id));
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const unread = unreadNotifications(pin).slice(0, 3);
  return (
    <>
      <div className="flex h-11 shrink-0 items-center gap-2 pr-1.5 pl-3">
        <WidgetIcon pin={pin} />
        <span dir="auto" className="min-w-0 truncate font-medium text-sm">
          {pin.name}
        </span>
        {/* The layer around this turns announcements off. */}
        <span
          aria-live="polite"
          className="flex min-w-0 flex-1 items-center gap-1.5 text-muted-foreground text-xs"
        >
          {status?.text ? (
            <>
              <span
                aria-hidden
                className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[status.tone ?? "info"])}
              />
              <span dir="auto" className="truncate">
                {status.text}
              </span>
            </>
          ) : null}
        </span>
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Open beside chat`}
              onClick={() => openWidget(threadRef, pin, "side")}
            />
          }
          label={gt`Open beside chat`}
        >
          <PanelRightIcon />
        </SharedTooltipTrigger>
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Open over chat`}
              onClick={() => openWidget(threadRef, pin, "cover")}
            />
          }
          label={gt`Open over chat`}
        >
          <Maximize2Icon />
        </SharedTooltipTrigger>
      </div>
      {unread.length === 0 ? null : (
        <ul className="border-border border-t py-1">
          {unread.map((entry) => (
            <li key={entry.id} className="relative">
              <button
                type="button"
                onClick={() => openWidgetNotification(threadRef, pin, entry)}
                className="flex w-full cursor-pointer gap-2.5 py-1.5 pr-9 pl-3.5 text-left text-xs outline-none transition-colors hover:bg-accent focus-visible:bg-accent"
              >
                <span
                  aria-hidden
                  className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", TONE_DOT[entry.tone])}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex gap-2">
                    <span dir="auto" className="min-w-0 truncate font-medium text-foreground">
                      {entry.title}
                    </span>
                    <span className="shrink-0 text-muted-foreground">
                      {formatRelativeTimeLabel(entry.at, m)}
                    </span>
                  </span>
                  {entry.body ? (
                    <span dir="auto" className="line-clamp-2 text-muted-foreground">
                      {entry.body}
                    </span>
                  ) : null}
                </span>
              </button>
              {canOperate ? (
                <span className="absolute top-1.5 right-1.5">
                  <SharedTooltipTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={gt`Mark ${{ title: entry.title }} as done`}
                        onClick={() =>
                          void threadWidgets
                            .edit(threadRef, pin.id, { type: "dismiss", id: entry.id }, m)
                            .catch((error: unknown) => showWidgetError(error, gt`Change not saved`))
                        }
                      />
                    }
                    label={gt`Mark as done`}
                  >
                    <CheckIcon />
                  </SharedTooltipTrigger>
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {pin.peekHeight === undefined && unread.length === 0 ? (
        <p className="border-border border-t px-3.5 py-3 text-muted-foreground text-xs">
          {m(WIDGET_COPY.openToSee)}
        </p>
      ) : (
        <span aria-hidden className="border-border border-t" />
      )}
    </>
  );
}
