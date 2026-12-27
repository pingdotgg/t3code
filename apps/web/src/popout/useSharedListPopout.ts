import type { ResolvedKeybindingsConfig, ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useEffectEvent } from "react";

import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { isElectron } from "~/env";
import { resolveShortcutCommand, type ShortcutMatchContext } from "~/keybindings";

import { selectIsPoppedOutForRef, usePopoutStore } from "./popoutStore";
import { openPopoutWindow, togglePopoutWindow } from "./popoutWindows";

export function useSharedListPopout(panelRef: ScopedThreadRef | null) {
  const isRightPanelPoppedOut = usePopoutStore((state) =>
    selectIsPoppedOutForRef(state, "right-panel", panelRef),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates the unpinned right panel popout context to follow this list page while mounted
  useEffect(() => {
    if (!isElectron || !panelRef) return;
    usePopoutStore.getState().setActiveContext("right-panel", panelRef);
  }, [panelRef]);

  const onPopOutRightPanel =
    isElectron && panelRef
      ? () => {
          openPopoutWindow("right-panel", panelRef);
        }
      : undefined;

  const toggleRightPanelPopout = () => {
    if (!isElectron || !panelRef) return;
    togglePopoutWindow("right-panel", panelRef);
  };

  return {
    isRightPanelPoppedOut,
    onPopOutRightPanel,
    toggleRightPanelPopout,
  };
}

export function useSharedListPanelShortcuts(input: {
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly getShortcutContext: () => ShortcutMatchContext;
  readonly canCloseActive: boolean;
  readonly canTogglePanel: boolean;
  readonly canToggleMaximized: boolean;
  readonly onCloseActive: () => void;
  readonly onTogglePanel: () => void;
  readonly onTogglePopout: () => void;
  readonly onToggleMaximized: () => void;
  readonly onCopyReference?: ((repeat: boolean) => boolean) | undefined;
}): void {
  const { keybindings } = input;
  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || isCommandPaletteOpen()) return;
    const command = resolveShortcutCommand(event, keybindings, {
      context: input.getShortcutContext(),
    });
    const consume = (run: () => void) => {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) run();
    };
    if (command === "rightPanel.close" && input.canCloseActive) consume(input.onCloseActive);
    else if (command === "rightPanel.toggle" && input.canTogglePanel) consume(input.onTogglePanel);
    else if (command === "rightPanel.togglePopout") consume(input.onTogglePopout);
    else if (command === "rightPanel.toggleMaximized" && input.canToggleMaximized) {
      consume(input.onToggleMaximized);
    } else if (command === "thread.copyReference" && input.onCopyReference?.(event.repeat)) {
      event.preventDefault();
      event.stopPropagation();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- document keydown listener for the list page's right-panel and copy-reference shortcuts
  useEffect(() => {
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, []);
}
