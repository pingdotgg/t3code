import { AuthPreviewOperateScope } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { msg, useMessages } from "gt-react";
import { type ComponentProps, lazy, Suspense, useEffect } from "react";
import { createPortal } from "react-dom";

import { ComposerHandleContext } from "~/composerHandleContext";
import {
  type BrowserPopout,
  closeAllBrowserPopouts,
  useBrowserPopoutChats,
  useBrowserPopouts,
} from "~/browser/browserPopoutStore";
import { useRendersServerTabNatively } from "~/browser/previewRuntime";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { useThreadPreviewState } from "~/previewStateStore";
import { registerCommands } from "~/shortcuts/dispatcher";
import { useEnvironmentScope } from "~/state/session";
import { PortalContainerContext } from "../ui/portal-container";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

import { dispatchPreviewAction, type PreviewAction } from "./previewActionBus";
import { getConfiguredPreviewUrls } from "./previewEmptyStateLogic";

const PreviewView = lazy(() =>
  import("./PreviewView").then(({ PreviewView }) => ({ default: PreviewView })),
);

function BrowserPopoutWindow({ popout }: { popout: BrowserPopout }) {
  const { threadRef, tabId } = popout;
  const key = scopedThreadKey(threadRef);
  const chat = useBrowserPopoutChats((chats) => chats.get(key));
  const messages = useMessages();
  const state = useThreadPreviewState(threadRef);
  const snapshot = state.sessions[tabId];
  const hostedOnDesktop = useRendersServerTabNatively(threadRef.environmentId, snapshot);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope);
  const gone =
    !canOperate ||
    !snapshot ||
    previewRuntimeTabId(threadRef, state.serverEpoch, tabId) !== popout.key;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- close the native window when its tab disappears or preview access is revoked
  useEffect(() => {
    if (gone) popout.close();
  }, [gone, popout]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- route this window's browser shortcuts before the canvas forwards keys to the page
  useEffect(() => {
    const run = (action: PreviewAction) => (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      dispatchPreviewAction(action, popout.window);
    };
    return registerCommands(
      {
        "preview.focusUrl": run("focus-url"),
        "preview.refresh": run("refresh"),
        "preview.zoomIn": run("zoom-in"),
        "preview.zoomOut": run("zoom-out"),
        "preview.resetZoom": run("reset-zoom"),
        ...(hostedOnDesktop || snapshot?.runtime !== "server"
          ? { "preview.find": run("find") }
          : {}),
        "rightPanel.close": (event) => {
          event.preventDefault();
          event.stopPropagation();
          popout.close();
        },
      },
      {
        view: popout.window,
        capture: true,
        context: () => ({ previewFocus: true, previewOpen: true }),
      },
    );
  }, [hostedOnDesktop, popout, snapshot?.runtime]);
  if (gone) return null;
  const sendAnnotation: NonNullable<ComponentProps<typeof PreviewView>["onSendAnnotation"]> = (
    annotation,
    image,
  ) => {
    const sender = useBrowserPopoutChats.getState().get(key);
    if (sender) return sender.onSendAnnotation(annotation, image);
    // The original chat may have unmounted while the screenshot was being decoded.
    toastManager.add({
      type: "info",
      title: messages(msg("Message not sent")),
      description: messages(msg("Annotation attached to draft")),
    });
  };
  const nav = snapshot.navStatus;
  return createPortal(
    <OwnerWindowContext value={popout.window}>
      <PortalContainerContext value={popout.popups}>
        <SharedTooltipProvider>
          <div
            className="flex h-dvh flex-col bg-background text-foreground"
            data-preview-panel-mode="popout"
          >
            <title>{nav._tag === "Idle" ? "T3 Code" : nav.title || nav.url}</title>
            <Suspense fallback={null}>
              <ComposerHandleContext value={chat?.composer ?? null}>
                <PreviewView
                  threadRef={threadRef}
                  tabId={tabId}
                  visible
                  configuredUrls={getConfiguredPreviewUrls(chat?.scripts)}
                  {...(chat ? { onSendAnnotation: sendAnnotation } : {})}
                />
              </ComposerHandleContext>
            </Suspense>
          </div>
        </SharedTooltipProvider>
      </PortalContainerContext>
    </OwnerWindowContext>,
    popout.content,
  );
}

export function BrowserPopoutHost() {
  const windows = useBrowserPopouts();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- close orphan windows when the app shell unmounts
  useEffect(() => closeAllBrowserPopouts, []);
  return windows.map((popout) => <BrowserPopoutWindow key={popout.key} popout={popout} />);
}
