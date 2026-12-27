import type { PreviewAnnotationPayload, ScopedThreadRef } from "@t3tools/contracts";
import { useEffect } from "react";

import type { ComposerImageAttachment } from "~/composerDraftStore";
import { isElectron } from "~/env";
import type { TerminalContextSelection } from "~/lib/terminalContext";

import { selectIsPoppedOutForRef, usePopoutStore } from "./popoutStore";
import { openPopoutWindow, registerMainThreadPopoutHandler } from "./popoutWindows";

export function useChatPopoutBinding(input: {
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly activeProjectExists: boolean;
  readonly embedded: boolean;
  readonly backgroundThread: boolean;
  readonly addTerminalContext: (selection: TerminalContextSelection) => void;
  readonly sendAnnotation: (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => void;
  readonly focusComposer: () => void;
  readonly onToggleRightPanelPopout: () => void;
  readonly onToggleTerminalPopout: () => void;
}) {
  const {
    activeThreadRef,
    activeProjectExists,
    embedded,
    backgroundThread,
    addTerminalContext,
    sendAnnotation,
    focusComposer,
    onToggleRightPanelPopout,
    onToggleTerminalPopout,
  } = input;
  const eligible = isElectron && !embedded && !backgroundThread;
  const isRightPanelPoppedOut = usePopoutStore((state) =>
    eligible ? selectIsPoppedOutForRef(state, "right-panel", activeThreadRef) : false,
  );
  const isTerminalPoppedOut = usePopoutStore((state) =>
    eligible ? selectIsPoppedOutForRef(state, "terminal-drawer", activeThreadRef) : false,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports the active foreground thread to the desktop popout context tracker
  useEffect(() => {
    if (!eligible || !activeThreadRef) return;
    const store = usePopoutStore.getState();
    store.setActiveContext("right-panel", activeThreadRef);
    store.setActiveContext("terminal-drawer", activeThreadRef);
  }, [activeThreadRef, eligible]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the active thread's composer callbacks so popped-out windows can route terminal context and annotations back
  useEffect(() => {
    if (!eligible || !activeThreadRef) return;
    return registerMainThreadPopoutHandler({
      threadRef: activeThreadRef,
      addTerminalContext,
      sendAnnotation,
      focusComposer,
    });
  }, [activeThreadRef, addTerminalContext, eligible, focusComposer, sendAnnotation]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles desktop application menu actions that pop out or dock back the right panel or terminal drawer
  useEffect(() => {
    if (!eligible) return;
    return window.desktopBridge?.onMenuAction((action) => {
      if (action === "rightPanel.togglePopout") onToggleRightPanelPopout();
      else if (action === "terminal.togglePopout") onToggleTerminalPopout();
    });
  }, [eligible, onToggleRightPanelPopout, onToggleTerminalPopout]);

  const onPopOutRightPanel =
    eligible && activeThreadRef && activeProjectExists
      ? () => {
          openPopoutWindow("right-panel", activeThreadRef);
        }
      : undefined;

  return {
    isRightPanelPoppedOut,
    isTerminalPoppedOut,
    onPopOutRightPanel,
  };
}
