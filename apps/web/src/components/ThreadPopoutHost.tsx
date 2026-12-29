import { startReferenceDrag } from "./chat/referenceDrag";
import { APP_DISPLAY_NAME } from "~/branding";
import { useBroadcastMode } from "~/hooks/useBroadcastMode";
import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { KeybindingCommand } from "@t3tools/contracts/keybindings";
import { type NavigateOptions, RouterContextProvider, useRouter } from "@tanstack/react-router";
import { T } from "gt-react";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useComposerDraftStore } from "../composerDraftStore";
import { MiniChat } from "../miniChat/MiniChat";
import { ComposerHandleContext } from "../composerHandleContext";
import { OwnerWindowContext } from "../lib/ownerWindow";
import { isBrowserSurfaceFocused } from "../lib/previewFocus";
import { moveWorkspaceFocus, startWorkspaceFocusIn } from "../lib/workspaceFocus";
import { usePanelAnimationSettings } from "../panelAnimations";
import type { AppRouter } from "../router";
import {
  type CommandHandlers,
  registerCommands,
  runMainWindowCommand,
} from "../shortcuts/dispatcher";
import { useQuietThreadShell } from "../state/entities";
import { useEnvironmentShellStatus } from "../state/shell";
import { environmentThreadShells, useEnvironmentThread } from "../state/threads";
import {
  isThreadRoutePathname,
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
} from "../threadRoutes";
import {
  closeAllThreadPopouts,
  closeThreadPopout,
  revealThreadPopout,
  useThreadPopoutStore,
  type ThreadPopout,
} from "../threadPopoutStore";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import { registerOpenFavoriteEditorCommand } from "./chat/OpenInPickerShortcut";
import { ConfirmDialogHost } from "./ConfirmDialogHost";
import { DesktopWindowControls } from "./desktop/DesktopWindowControls";
import { QuitHoldOverlay } from "./QuitHoldOverlay";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "./ui/empty";
import { dispatchPreviewAction, type PreviewAction } from "./preview/previewActionBus";
import { PortalContainerContext } from "./ui/portal-container";
import { SharedTooltipProvider } from "./ui/shared-tooltip";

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
      .popouts.find((popout) => isThreadRoutePathname(location.pathname, popout.threadRef));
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
  "theme.select",
  "themeEditor.toggle",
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
  // Runs in place without revealing the main window; mirrored styles and toasts update this pop-out.
  commands["appearance.cycle"] = (event) => runMainWindowCommand("appearance.cycle", event);
  // The main window's handlers act on the thread of its route. This window's panel hears the
  // action instead, and checks what the user may do.
  const previewCommand = (action: PreviewAction) => (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    dispatchPreviewAction(action, view);
  };
  commands["preview.toggle"] = previewCommand("toggle-panel");
  const moveFocus = (direction: 1 | -1) => (event: KeyboardEvent) => {
    if (event.isComposing) return false;
    event.preventDefault();
    event.stopPropagation();
    moveWorkspaceFocus(direction, undefined, view.document);
  };
  const stops = [
    startWorkspaceFocusIn(view.document),
    startReferenceDrag(view.document),
    registerCommands(commands, { view }),
    registerCommands(
      {
        "preview.refresh": previewCommand("refresh"),
        "preview.focusUrl": previewCommand("focus-url"),
        "preview.zoomIn": previewCommand("zoom-in"),
        "preview.zoomOut": previewCommand("zoom-out"),
        "preview.resetZoom": previewCommand("reset-zoom"),
      },
      {
        view,
        when: () => isBrowserSurfaceFocused(view.document),
        context: () => ({ previewOpen: true, rightPanelOpen: true }),
      },
    ),
    // Capture phase, so the key also leaves widgets that swallow keys, such as the terminal.
    registerCommands(
      { "workspace.focusNext": moveFocus(1), "workspace.focusPrevious": moveFocus(-1) },
      { view, capture: true },
    ),
    registerOpenFavoriteEditorCommand(view),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}

function ThreadPopoutWindow({ popout }: { readonly popout: ThreadPopout }) {
  const { threadRef, ChatView } = popout;
  const router = useRouter();
  const [popoutRouter] = useState(() => createPopoutRouter(router));
  const draft = useComposerDraftStore((store) =>
    popout.quickDraftId ? store.getDraftSession(popout.quickDraftId) : null,
  );
  const shell = useQuietThreadShell(threadRef);
  const shellStatus = useEnvironmentShellStatus(threadRef.environmentId);
  // An archived or deleted thread leaves the shell, so its own detail says which it was.
  const unlistedDetail = useEnvironmentThread(
    shell === null && !draft ? threadRef.environmentId : null,
    shell === null && !draft ? threadRef.threadId : null,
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
      draftThreadExists: draft !== null,
    }) === "missing";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the native window once its thread is deleted, archived or hidden by a tag filter
  useEffect(() => {
    if (gone) closeThreadPopout(threadRef);
  }, [gone, threadRef]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the pop-out window's key scopes and area focus, and stops them when it closes
  useEffect(() => startPopoutWindow(popout.window), [popout.window]);
  const panelAnimations = usePanelAnimationSettings();
  const broadcasting = useBroadcastMode(popout.window);
  const composerRef = useRef<ChatComposerHandle | null>(null);

  if (gone) return null;
  return createPortal(
    <div
      data-window-popout=""
      className="flex h-dvh min-h-0 flex-col bg-background text-foreground"
      data-panel-animations={panelAnimations.active ? "true" : "false"}
      style={{ "--panel-animation-duration": `${panelAnimations.durationMs}ms` } as CSSProperties}
    >
      {/* React moves a title to the head of the document it is drawn in: the native window's name. */}
      <title>{broadcasting ? APP_DISPLAY_NAME : shell?.title}</title>
      <RouterContextProvider router={popoutRouter}>
        <OwnerWindowContext value={popout.window}>
          <DesktopWindowControls popout={popout.name} />
          <PortalContainerContext value={popout.popups}>
            <ConfirmDialogHost />
            <SharedTooltipProvider>
              <ComposerHandleContext value={composerRef}>
                {popout.quickDraftId ? (
                  <MiniChat
                    popout={popout}
                    compact={draft !== null && shell === null}
                    composerRef={composerRef}
                  />
                ) : null}
                <ChatView
                  environmentId={threadRef.environmentId}
                  threadId={threadRef.threadId}
                  {...(draft && popout.quickDraftId
                    ? {
                        routeKind: "draft" as const,
                        draftId: popout.quickDraftId,
                        forceExpandedMobileComposer: true,
                      }
                    : { routeKind: "server" as const })}
                />
              </ComposerHandleContext>
            </SharedTooltipProvider>
          </PortalContainerContext>
        </OwnerWindowContext>
      </RouterContextProvider>
      <QuitHoldOverlay />
    </div>,
    popout.chat,
  );
}

/** Draws each popped-out thread into its window. */
export function ThreadPopoutHost() {
  const popouts = useThreadPopoutStore((state) => state.popouts);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the native windows when a route without the app shell, such as /connect, unmounts this host
  useEffect(() => closeAllThreadPopouts, []);
  return popouts.map((popout) => <ThreadPopoutWindow key={popout.key} popout={popout} />);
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
