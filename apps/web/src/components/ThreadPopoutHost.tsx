import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { botLaneTargetThreadId, effectiveBotName, type ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Option } from "effect";
import { msg, T, useMessages } from "gt-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { ComposerHandleContext } from "../composerHandleContext";
import { useStableCallback } from "../hooks/useStableCallback";
import { usePrivacyModeEnabled } from "../privacy/privacyMode";
import type { SideChatParentPanel } from "../lib/sideChatPane";
import { useRightPanelStore } from "../rightPanelStore";
import { resolveThreadWorkspaceRepository, useDiffPanelStore } from "../diffPanelStore";
import { isBotThread } from "../lib/bot";
import { OwnerWindowContext } from "../lib/ownerWindow";
import { useQuietThreadShell, useServerConfigs } from "../state/entities";
import { useEnvironmentShellStatus } from "../state/shell";
import { environmentThreadShells, useEnvironmentThread } from "../state/threads";
import {
  buildThreadRouteParams,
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
import { BackgroundThreadContext } from "./chat/backgroundThread";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "./ui/empty";
import { PortalContainerContext } from "./ui/portal-container";
import { SharedTooltipProvider } from "./ui/shared-tooltip";

// Loaded with the first pop-out, so pages without a chat do not download it.
const ChatView = lazy(() => import("./ChatView"));

function ThreadPopoutWindow({ popout }: { readonly popout: ThreadPopout }) {
  const m = useMessages();
  const privacyModeEnabled = usePrivacyModeEnabled();
  const navigate = useNavigate();
  const { threadRef } = popout;
  const shell = useQuietThreadShell(threadRef);
  const serverConfigs = useServerConfigs();
  const isBot = isBotThread(
    {
      environmentId: threadRef.environmentId,
      id: threadRef.threadId,
      archivedAt: shell?.archivedAt ?? null,
    },
    serverConfigs,
  );
  const laneTargetThreadId = botLaneTargetThreadId(threadRef.threadId);
  const botName = effectiveBotName(serverConfigs.get(threadRef.environmentId)?.settings.botName);
  // An archived or deleted thread leaves the shell, so its own detail says which it was.
  const unlistedDetail = useEnvironmentThread(
    shell === null ? threadRef.environmentId : null,
    shell === null ? threadRef.threadId : null,
  );
  const resolvedTitle = shell?.title ?? Option.getOrNull(unlistedDetail.data)?.thread.title;
  const windowTitle = privacyModeEnabled
    ? isBot && laneTargetThreadId === null
      ? botName
      : m(msg("Thread"))
    : laneTargetThreadId !== null
      ? resolvedTitle?.trim() || botName
      : isBot
        ? botName
        : resolvedTitle;
  const shellStatus = useEnvironmentShellStatus(threadRef.environmentId);
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidden = !isBot && hiddenKeys.has(threadKey(threadRef));
  // The thread route leaves a thread for the same reasons.
  const gone =
    hidden ||
    resolveThreadRouteRenderState({
      bootstrapComplete: isThreadRouteSnapshotAuthoritative(shellStatus),
      serverThreadExists: shell !== null,
      serverThreadDeleted: shell?.deletedAt != null,
      unlistedThreadDetail: unlistedDetail,
      draftThreadExists: false,
    }) === "missing";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the native window once its thread is deleted, archived or hidden by a tag filter
  useEffect(() => {
    if (gone) closeThreadPopout(threadRef);
  }, [gone, threadRef]);

  // The right panel and the terminal drawer belong to the full thread view in the main window.
  const returnToMainWindow = useStableCallback(() => {
    closeThreadPopout(threadRef);
    void window.desktopBridge?.revealWindow();
    if (isBot) {
      if (laneTargetThreadId !== null) {
        void navigate({
          to: "/bot",
          search: {
            env: threadRef.environmentId,
            view: "lanes",
            lane: laneTargetThreadId,
          },
        });
      } else {
        void navigate({ to: "/bot", search: { env: threadRef.environmentId } });
      }
    } else {
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
    }
  });
  // A file, pull request, preview or diff opened from the pop-out lands in this thread's right
  // panel, which only the main window draws.
  const panelOpen = useRightPanelStore((state) => state.byThreadKey[popout.key]?.isOpen === true);
  const panelActions = useRightPanelStore(
    (state) => state.userActionRevisionByThreadKey[popout.key] ?? 0,
  );
  const [panelActionsAtOpen] = useState(panelActions);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- returns the thread to the main window when the pop-out opens something in the right panel
  useEffect(() => {
    if (panelOpen && panelActions !== panelActionsAtOpen) returnToMainWindow();
  }, [panelActions, panelActionsAtOpen, panelOpen, returnToMainWindow]);

  if (gone) return null;
  const panel: SideChatParentPanel = {
    hostRef: threadRef,
    openToolDiff: (target) => {
      const store = useDiffPanelStore.getState();
      const repository = resolveThreadWorkspaceRepository(
        shell?.workspace,
        store.selectedRepositoryByThreadKey[scopedThreadKey(threadRef)],
      );
      if (repository) store.selectRepository(threadRef, repository.id);
      store.selectToolCall(threadRef, target);
      useRightPanelStore.getState().open(threadRef, "diff");
    },
    runShellCommand: returnToMainWindow,
  };
  return createPortal(
    // The attribute is how the embedded chat knows the keyboard is meant for it.
    <div data-side-chat-pane className="flex h-dvh min-h-0 flex-col bg-background text-foreground">
      {/* React moves a title to the head of the document it is drawn in: the native window's name. */}
      <title>{windowTitle}</title>
      <OwnerWindowContext value={popout.window}>
        <PortalContainerContext value={popout.popups}>
          <SharedTooltipProvider>
            <BackgroundThreadContext value>
              <ComposerHandleContext value={null}>
                <Suspense fallback={null}>
                  <ChatView
                    environmentId={threadRef.environmentId}
                    threadId={threadRef.threadId}
                    routeKind="server"
                    embedded={panel}
                  />
                </Suspense>
              </ComposerHandleContext>
            </BackgroundThreadContext>
          </SharedTooltipProvider>
        </PortalContainerContext>
      </OwnerWindowContext>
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
