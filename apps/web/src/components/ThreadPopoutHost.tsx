import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { KeybindingCommand, ScopedThreadRef } from "@t3tools/contracts";
import { type NavigateOptions, RouterContextProvider, useRouter } from "@tanstack/react-router";
import { msg, T, useMessages } from "gt-react";
import { type CSSProperties, Fragment, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";

import { ComposerHandleContext } from "../composerHandleContext";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { cn } from "../lib/utils";
import { OwnerWindowContext } from "../lib/ownerWindow";
import { moveWorkspaceFocus, startWorkspaceFocusIn } from "../lib/workspaceFocus";
import { usePanelAnimationSettings } from "../panelAnimations";
import type { AppRouter } from "../router";
import {
  type CommandHandlers,
  registerCommands,
  runMainWindowCommand,
} from "../shortcuts/dispatcher";
import { SplitDropOverlay } from "../splitView/SplitDropOverlay";
import { SplitResizeHandle } from "../splitView/SplitLayoutView";
import { resizeColumns, resizeRows, type SplitLayout } from "../splitView/splitLayout";
import { SplitPaneContext } from "../splitView/splitPaneContext";
import { readThreadShell, useQuietThreadShell } from "../state/entities";
import { useEnvironmentShellStatus } from "../state/shell";
import { environmentThreadShells, useEnvironmentThread } from "../state/threads";
import {
  isThreadRoutePathname,
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
} from "../threadRoutes";
import {
  addThreadToPopoutWindow,
  closeAllThreadPopouts,
  closeThreadPopout,
  revealThreadPopout,
  setPopoutWindowLayout,
  useThreadPopoutStore,
  type ThreadPopout,
} from "../threadPopoutStore";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import { ConfirmDialogHost } from "./ConfirmDialogHost";
import { QuitHoldOverlay } from "./QuitHoldOverlay";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "./ui/empty";
import { dispatchPreviewAction } from "./preview/previewActionBus";
import { PortalContainerContext } from "./ui/portal-container";
import { SharedTooltipProvider } from "./ui/shared-tooltip";
import { toastManager } from "./ui/toast";

/** Whether the path is the draft route of a new session that will become this thread. */
function isDraftRouteOf(pathname: string, threadRef: ScopedThreadRef): boolean {
  const match = /^\/draft\/([^/]+)\/?$/.exec(pathname);
  if (!match) return false;
  const session = useComposerDraftStore
    .getState()
    .getDraftSession(DraftId.make(decodeURIComponent(match[1]!)));
  return (
    session?.environmentId === threadRef.environmentId && session.threadId === threadRef.threadId
  );
}

/**
 * The router as a pop-out's chat uses it. The app has one router, and its location is what the
 * main window shows, so a pop-out never follows it. Going somewhere from a pop-out is a request
 * to show that place: in the window of the thread it names, or else in the main window, which
 * comes to the front.
 */
function createPopoutRouter(router: AppRouter): AppRouter {
  const navigate = (options: NavigateOptions) => {
    const location = router.buildLocation(options);
    const target = useThreadPopoutStore
      .getState()
      .popouts.find(
        (popout) =>
          isThreadRoutePathname(location.pathname, popout.threadRef) ||
          isDraftRouteOf(location.pathname, popout.threadRef),
      );
    if (target === undefined) {
      void window.desktopBridge?.revealWindow();
      return router.navigate(options);
    }
    revealThreadPopout(target.threadRef);
    return Promise.resolve();
  };
  return Object.create(router, { navigate: { value: navigate } });
}

// The app-wide commands a pop-out has no place for. Their keys bring the main window forward.
const MAIN_WINDOW_COMMANDS = [
  "commandPalette.toggle",
  "filePicker.toggle",
  "projectSearch.toggle",
  "chat.new",
  "chat.newLocal",
  "chat.newWithoutProject",
  "usage.open",
] as const satisfies ReadonlyArray<KeybindingCommand>;

/**
 * A pop-out window's own keys and focus: moving between its areas, and the app-wide commands,
 * which run in the main window. The chat registers its thread's commands itself.
 */
function startPopoutWindow(view: Window): () => void {
  const commands: CommandHandlers = {};
  for (const command of MAIN_WINDOW_COMMANDS) {
    commands[command] = (event) => {
      if (!runMainWindowCommand(command, event)) return false;
      void window.desktopBridge?.revealWindow();
    };
  }
  // The main window's handler acts on the thread of its route. This window's panel hears the
  // action instead, and checks what the user may do.
  commands["preview.toggle"] = (event) => {
    event.preventDefault();
    event.stopPropagation();
    dispatchPreviewAction("toggle-panel", view);
  };
  const moveFocus = (direction: 1 | -1) => (event: KeyboardEvent) => {
    if (event.isComposing) return false;
    event.preventDefault();
    event.stopPropagation();
    moveWorkspaceFocus(direction, undefined, view.document);
  };
  const stops = [
    startWorkspaceFocusIn(view.document),
    registerCommands(commands, { view }),
    // Capture phase, so the key also leaves widgets that swallow keys, such as the terminal.
    registerCommands(
      { "workspace.focusNext": moveFocus(1), "workspace.focusPrevious": moveFocus(-1) },
      { view, capture: true },
    ),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}

/** One thread of a pop-out window, as a pane of the window's layout. */
function ThreadPopoutPane({
  popout,
  active,
  alone,
  size,
  reserveTitleBarControlInset,
  onActivate,
  onAddPane,
}: {
  readonly popout: ThreadPopout;
  readonly active: boolean;
  readonly alone: boolean;
  readonly size: number;
  readonly reserveTitleBarControlInset: boolean;
  readonly onActivate: () => void;
  readonly onAddPane: () => void;
}) {
  const { threadRef, ChatView } = popout;
  const shell = useQuietThreadShell(threadRef);
  const shellStatus = useEnvironmentShellStatus(threadRef.environmentId);
  // A new session is a draft until its first message, under the thread id it will have.
  const draftId = useComposerDraftStore((store) => store.getDraftIdByRef(threadRef));
  // An archived or deleted thread leaves the shell, so its own detail says which it was.
  const unlistedDetail = useEnvironmentThread(
    shell === null && draftId === null ? threadRef.environmentId : null,
    shell === null && draftId === null ? threadRef.threadId : null,
  );
  const hidden = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom).has(
    threadKey(threadRef),
  );
  // The thread route leaves a thread for the same reasons.
  const gone =
    hidden ||
    resolveThreadRouteRenderState({
      bootstrapComplete: isThreadRouteSnapshotAuthoritative(shellStatus),
      serverThreadExists: shell !== null,
      serverThreadDeleted: shell?.deletedAt != null,
      unlistedThreadDetail: unlistedDetail,
      draftThreadExists: draftId !== null,
    }) === "missing";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- takes the thread out of its window once it is deleted, archived or hidden by a tag filter
  useEffect(() => {
    if (gone) closeThreadPopout(threadRef);
  }, [gone, threadRef]);
  const composerRef = useRef<ChatComposerHandle | null>(null);

  if (gone) return null;
  return (
    <div
      data-popout-pane={popout.key}
      data-active={active}
      className={cn(
        "relative flex min-h-0 min-w-0 flex-col overflow-hidden bg-background [contain:layout]",
        !alone &&
          "[--background:var(--card)] after:pointer-events-none after:absolute after:inset-0 after:z-10 after:ring-1 after:ring-border/60 after:ring-inset data-[active=true]:after:ring-ring/40 dark:data-[active=true]:[--background:color-mix(in_oklab,var(--card),var(--foreground)_4%)]",
      )}
      style={{ flex: `${size} 1 0%` }}
      onPointerDownCapture={(event) => {
        // Activating re-renders the header under the press, so its buttons' clicks never land.
        if (event.target instanceof Element && event.target.closest("[data-split-pane-close]"))
          return;
        if (!active) onActivate();
      }}
      onFocusCapture={() => {
        if (!active) onActivate();
      }}
    >
      <SplitPaneContext
        value={{
          paneId: popout.key,
          active,
          onClose: () => closeThreadPopout(threadRef),
          threadRef,
          reserveTitleBarControlInset,
          closable: !alone,
          onAddPane,
        }}
      >
        <ComposerHandleContext value={composerRef}>
          {/* One key across the draft's promotion, so the chat and its composer stay mounted. */}
          {draftId !== null ? (
            <ChatView
              key={popout.key}
              draftId={draftId}
              environmentId={threadRef.environmentId}
              threadId={threadRef.threadId}
              routeKind="draft"
            />
          ) : (
            <ChatView
              key={popout.key}
              environmentId={threadRef.environmentId}
              threadId={threadRef.threadId}
              routeKind="server"
            />
          )}
        </ComposerHandleContext>
      </SplitPaneContext>
    </div>
  );
}

/**
 * A pop-out window: its threads side by side, laid out like the main window's split panes, with
 * a button in each pane's corner that opens a new session beside it.
 */
function ThreadPopoutWindow({ name }: { readonly name: string }) {
  const popouts = useThreadPopoutStore(
    useShallow((state) => state.popouts.filter((popout) => popout.name === name)),
  );
  const layout = useThreadPopoutStore((state) => state.layouts[name]);
  const first = popouts[0];
  const router = useRouter();
  const [popoutRouter] = useState(() => createPopoutRouter(router));
  const handleNewThread = useNewThreadHandler();
  const m = useMessages();
  const activeRef =
    popouts.find((popout) => popout.key === layout?.activePaneId)?.threadRef ??
    first?.threadRef ??
    null;
  const activeShell = useQuietThreadShell(activeRef);
  const view = first?.window;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the pop-out window's key scopes and area focus, and stops them when it closes
  useEffect(() => (view ? startPopoutWindow(view) : undefined), [view]);
  const panelAnimations = usePanelAnimationSettings();

  if (!first || !layout) return null;
  const byKey = new Map(popouts.map((popout) => [popout.key, popout]));
  const alone = popouts.length === 1;
  const activate = (key: string) => {
    const current = useThreadPopoutStore.getState().layouts[name];
    if (current) setPopoutWindowLayout(name, { ...current, activePaneId: key });
  };
  // Opens the project's new session beside the pane, in the project of the pane's thread.
  const addPane = (threadRef: ScopedThreadRef) => async () => {
    const projectId =
      readThreadShell(threadRef)?.projectId ??
      useComposerDraftStore.getState().getDraftSessionByRef(threadRef)?.projectId;
    const failed = () =>
      toastManager.add({ type: "error", title: m(msg("Could not open a new session here")) });
    if (projectId === undefined) return failed();
    const created = await handleNewThread(scopeProjectRef(threadRef.environmentId, projectId), {
      fresh: true,
      keepRoute: true,
    }).catch(() => null);
    const session = created
      ? useComposerDraftStore.getState().getDraftSession(created.draftId)
      : null;
    if (!created || !session) return failed();
    if (!addThreadToPopoutWindow(name, scopeThreadRef(session.environmentId, created.threadId)))
      failed();
  };
  const setLayout = (next: SplitLayout) => setPopoutWindowLayout(name, next);
  const current = () => useThreadPopoutStore.getState().layouts[name] ?? layout;

  return createPortal(
    <div
      className="flex h-dvh min-h-0 flex-col bg-background text-foreground"
      data-panel-animations={panelAnimations.active ? "true" : "false"}
      style={{ "--panel-animation-duration": `${panelAnimations.durationMs}ms` } as CSSProperties}
    >
      {/* React moves a title to the head of the document it is drawn in: the native window's name. */}
      <title>{activeShell?.title}</title>
      <RouterContextProvider router={popoutRouter}>
        <OwnerWindowContext value={first.window}>
          <PortalContainerContext value={first.popups}>
            <ConfirmDialogHost />
            <SharedTooltipProvider>
              <div className="flex min-h-0 min-w-0 flex-1">
                {layout.columns.map((column, columnIndex) => (
                  <Fragment key={column.id}>
                    {columnIndex > 0 ? (
                      <SplitResizeHandle
                        orientation="vertical"
                        firstSize={() => current().columns[columnIndex - 1]?.size ?? 0}
                        onResize={(delta, min) =>
                          setLayout(resizeColumns(current(), columnIndex - 1, delta, min))
                        }
                      />
                    ) : null}
                    <div
                      className="flex min-h-0 min-w-0 flex-col"
                      style={{ flex: `${column.size} 1 0%` }}
                    >
                      {column.panes.map((pane, rowIndex) => {
                        const popout = byKey.get(pane.id);
                        if (!popout) return null;
                        return (
                          <Fragment key={pane.id}>
                            {rowIndex > 0 ? (
                              <SplitResizeHandle
                                orientation="horizontal"
                                firstSize={() =>
                                  current().columns.find((c) => c.id === column.id)?.panes[
                                    rowIndex - 1
                                  ]?.size ?? 0
                                }
                                onResize={(delta, min) =>
                                  setLayout(
                                    resizeRows(current(), column.id, rowIndex - 1, delta, min),
                                  )
                                }
                              />
                            ) : null}
                            <ThreadPopoutPane
                              popout={popout}
                              active={alone || pane.id === layout.activePaneId}
                              alone={alone}
                              size={pane.size}
                              reserveTitleBarControlInset={
                                columnIndex === layout.columns.length - 1 && rowIndex === 0
                              }
                              onActivate={() => activate(pane.id)}
                              onAddPane={() => void addPane(popout.threadRef)()}
                            />
                          </Fragment>
                        );
                      })}
                    </div>
                  </Fragment>
                ))}
              </div>
              <SplitDropOverlay windowName={name} />
            </SharedTooltipProvider>
          </PortalContainerContext>
        </OwnerWindowContext>
      </RouterContextProvider>
      <QuitHoldOverlay />
    </div>,
    first.chat,
  );
}

/** Draws each pop-out window and the threads in it. */
export function ThreadPopoutHost() {
  const names = useThreadPopoutStore(
    useShallow((state) => [...new Set(state.popouts.map((popout) => popout.name))]),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the native windows when a route without the app shell, such as /connect, unmounts this host
  useEffect(() => closeAllThreadPopouts, []);
  return names.map((name) => <ThreadPopoutWindow key={name} name={name} />);
}

/** What the main window shows for a thread that is open in its own window. */
export function PoppedOutThreadState({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  return (
    <Empty className="flex-1">
      <EmptyHeader>
        <EmptyTitle>
          <T>This thread is in its own window</T>
        </EmptyTitle>
      </EmptyHeader>
      <EmptyContent className="flex-row justify-center">
        <Button size="sm" onClick={() => closeThreadPopout(threadRef)}>
          <T>Bring back here</T>
        </Button>
        <Button size="sm" variant="outline" onClick={() => revealThreadPopout(threadRef)}>
          <T>Show window</T>
        </Button>
      </EmptyContent>
    </Empty>
  );
}
