import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import type {
  DesktopPopoutWindowKind,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { ConfirmDialogHost } from "~/components/ConfirmDialogHost";
import { PersistentThreadTerminalDrawer } from "~/components/PersistentThreadTerminals";
import { QuitHoldOverlay } from "~/components/QuitHoldOverlay";
import { RenderErrorBoundary } from "~/components/RenderErrorBoundary";
import { PortalContainerProvider } from "~/components/ui/portal-container";
import { SharedTooltipProvider } from "~/components/ui/shared-tooltip";
import { AnchoredToastProvider, ToastProvider } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { isElectron } from "~/env";
import { shortcutLabelForCommand } from "~/keybindings";
import { traceRenderError } from "~/observability/renderErrorTrace";
import { ISSUES_PANEL_REF, PULL_REQUESTS_PANEL_REF, useRightPanelStore } from "~/rightPanelStore";
import { useProject, useQuietThreadShell } from "~/state/entities";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { useTerminalUiStateStore } from "~/terminalUiStateStore";

import { selectEffectivePopoutRef, selectIsPopoutPinned, usePopoutStore } from "./popoutStore";
import { PopoutWindowHeader } from "./PopoutWindowChrome";
import {
  dockBackPopoutWindow,
  openPopoutWindow,
  popoutChildWindowsAtom,
  routeTerminalContextToMainWindow,
} from "./popoutWindows";
import { ThreadRightPanelPopout } from "./RightPanelPopoutWindow";
import { SharedListRightPanelPopout } from "./SharedListRightPanelPopout";
import { useThreadTerminalLaunchContext } from "./terminalLaunchContext";

function RightPanelPopoutBody(props: {
  readonly targetRef: ScopedThreadRef | null;
  readonly childDocument: Document;
  readonly keybindings: ResolvedKeybindingsConfig;
}) {
  const { targetRef, childDocument, keybindings } = props;
  const gt = useGT();
  if (!targetRef) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground">
        {gt("Open a thread, pull request, or issue in the main window to view its panel here.")}
      </div>
    );
  }
  const key = scopedThreadKey(targetRef);
  if (
    key === scopedThreadKey(PULL_REQUESTS_PANEL_REF) ||
    key === scopedThreadKey(ISSUES_PANEL_REF)
  ) {
    return (
      <SharedListRightPanelPopout
        panelRef={targetRef}
        childDocument={childDocument}
        keybindings={keybindings}
      />
    );
  }
  return (
    <ThreadRightPanelPopout
      threadRef={targetRef}
      childDocument={childDocument}
      keybindings={keybindings}
    />
  );
}

function usePopoutContextTitle(targetRef: ScopedThreadRef | null): string {
  const gt = useGT();
  const key = targetRef ? scopedThreadKey(targetRef) : null;
  const isSpecial =
    key === scopedThreadKey(PULL_REQUESTS_PANEL_REF) || key === scopedThreadKey(ISSUES_PANEL_REF);
  const threadLookupRef = isSpecial ? null : targetRef;
  const serverShell = useQuietThreadShell(threadLookupRef);
  const draftThread = useComposerDraftStore((store) =>
    threadLookupRef ? store.getDraftThreadByRef(threadLookupRef) : null,
  );
  const projectId = serverShell?.projectId ?? draftThread?.projectId ?? null;
  const projectRef =
    threadLookupRef && projectId ? scopeProjectRef(threadLookupRef.environmentId, projectId) : null;
  const project = useProject(projectRef);

  if (!targetRef) return "";
  if (key === scopedThreadKey(PULL_REQUESTS_PANEL_REF)) return gt("Pull requests");
  if (key === scopedThreadKey(ISSUES_PANEL_REF)) return gt("Issues");
  const threadTitle = serverShell?.title?.trim() || gt("New thread");
  return project?.title ? `${project.title} · ${threadTitle}` : threadTitle;
}

function PopoutPortalFrame(props: {
  readonly kind: DesktopPopoutWindowKind;
  readonly childDocument: Document;
  readonly targetRef: ScopedThreadRef | null;
  readonly pinned: boolean;
  readonly dockShortcutLabel: string | null;
  readonly children: ReactNode;
}) {
  const { kind, childDocument, targetRef, pinned, dockShortcutLabel, children } = props;
  const gt = useGT();
  const title = usePopoutContextTitle(targetRef);
  return (
    <PortalContainerProvider value={childDocument.body}>
      <SharedTooltipProvider>
        <ToastProvider activeThreadRef={targetRef}>
          <AnchoredToastProvider activeThreadRef={targetRef}>
            <div
              className="flex h-dvh min-h-0 w-full flex-col overflow-hidden bg-background text-foreground"
              data-popout-window={kind}
            >
              <PopoutWindowHeader
                kind={kind}
                title={title}
                pinned={pinned}
                dockShortcutLabel={dockShortcutLabel}
                onTogglePin={() => usePopoutStore.getState().togglePin(kind)}
                onDockBack={() => dockBackPopoutWindow(kind)}
              />
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <RenderErrorBoundary
                  onError={(error, info) =>
                    traceRenderError("web.popoutWindow.render", error, info)
                  }
                  fallback={
                    <p className="p-4 text-sm text-muted-foreground">
                      {gt("This window could not be displayed. Dock back or close and reopen it.")}
                    </p>
                  }
                >
                  {children}
                </RenderErrorBoundary>
              </div>
            </div>
            <ConfirmDialogHost />
            <QuitHoldOverlay />
          </AnchoredToastProvider>
        </ToastProvider>
      </SharedTooltipProvider>
    </PortalContainerProvider>
  );
}

let startupConsumed = false;

export function resetPopoutStartupConsumedForTests(): void {
  startupConsumed = false;
}

export function PopoutWindowsHost() {
  const gt = useGT();
  const router = useRouter();
  const childWindows = useAtomValue(popoutChildWindowsAtom);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const rightPanelRef = usePopoutStore((state) => selectEffectivePopoutRef(state, "right-panel"));
  const rightPanelPinned = usePopoutStore((state) => selectIsPopoutPinned(state, "right-panel"));
  const terminalRef = usePopoutStore((state) => selectEffectivePopoutRef(state, "terminal-drawer"));
  const terminalPinned = usePopoutStore((state) => selectIsPopoutPinned(state, "terminal-drawer"));
  const terminalLaunchContext = useThreadTerminalLaunchContext(terminalRef);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- consumes the desktop main process popout startup state once per app boot to restore or fall back inline
  useEffect(() => {
    if (!isElectron || startupConsumed) return;
    const bridge = window.desktopBridge?.popoutWindows;
    if (!bridge) return;
    startupConsumed = true;
    void bridge.consumeStartupState().then(
      (startup) => {
        const current = usePopoutStore.getState();
        const rpRef = selectEffectivePopoutRef(current, "right-panel");
        if (startup.rightPanel === "restore" && rpRef) {
          openPopoutWindow("right-panel", rpRef);
        } else if (startup.rightPanel === "fallback-inline") {
          current.setOpen("right-panel", false);
          if (rpRef) useRightPanelStore.getState().show(rpRef);
        }

        const tdRef = selectEffectivePopoutRef(current, "terminal-drawer");
        if (startup.terminalDrawer === "restore" && tdRef) {
          openPopoutWindow("terminal-drawer", tdRef);
        } else if (startup.terminalDrawer === "fallback-inline") {
          current.setOpen("terminal-drawer", false);
          if (tdRef) useTerminalUiStateStore.getState().setTerminalOpen(tdRef, true);
        }
      },
      () => undefined,
    );
  }, []);

  const rightPanelEntry = childWindows["right-panel"];
  const terminalEntry = childWindows["terminal-drawer"];
  const rightPanelDockShortcut = shortcutLabelForCommand(keybindings, "rightPanel.togglePopout", {
    context: { isDesktop: true, isWeb: false },
  });
  const terminalDockShortcut = shortcutLabelForCommand(keybindings, "terminal.togglePopout", {
    context: { isDesktop: true, isWeb: false },
  });
  const terminalShortcutOptions = { context: { terminalFocus: true, terminalOpen: true } };

  return (
    <>
      {rightPanelEntry?.container
        ? createPortal(
            <PopoutPortalFrame
              kind="right-panel"
              childDocument={rightPanelEntry.window.document}
              targetRef={rightPanelRef}
              pinned={rightPanelPinned}
              dockShortcutLabel={rightPanelDockShortcut}
            >
              <RightPanelPopoutBody
                targetRef={rightPanelRef}
                childDocument={rightPanelEntry.window.document}
                keybindings={keybindings}
              />
            </PopoutPortalFrame>,
            rightPanelEntry.container,
            "popout-right-panel",
          )
        : null}
      {terminalEntry?.container
        ? createPortal(
            <PopoutPortalFrame
              kind="terminal-drawer"
              childDocument={terminalEntry.window.document}
              targetRef={terminalRef}
              pinned={terminalPinned}
              dockShortcutLabel={terminalDockShortcut}
            >
              {terminalRef ? (
                <PersistentThreadTerminalDrawer
                  mode="popout"
                  threadRef={terminalRef}
                  threadId={terminalRef.threadId}
                  active
                  composerHeight={0}
                  launchContext={terminalLaunchContext}
                  splitShortcutLabel={
                    shortcutLabelForCommand(
                      keybindings,
                      "terminal.split",
                      terminalShortcutOptions,
                    ) ?? undefined
                  }
                  splitVerticalShortcutLabel={
                    shortcutLabelForCommand(
                      keybindings,
                      "terminal.splitVertical",
                      terminalShortcutOptions,
                    ) ?? undefined
                  }
                  newShortcutLabel={
                    shortcutLabelForCommand(keybindings, "terminal.new", terminalShortcutOptions) ??
                    undefined
                  }
                  closeShortcutLabel={
                    shortcutLabelForCommand(
                      keybindings,
                      "terminal.close",
                      terminalShortcutOptions,
                    ) ?? undefined
                  }
                  keybindings={keybindings}
                  onAddTerminalContext={(selection) =>
                    routeTerminalContextToMainWindow(router, terminalRef, selection)
                  }
                />
              ) : (
                <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground">
                  {gt("Open a thread in the main window to view its terminal here.")}
                </div>
              )}
            </PopoutPortalFrame>,
            terminalEntry.container,
            "popout-terminal-drawer",
          )
        : null}
    </>
  );
}
