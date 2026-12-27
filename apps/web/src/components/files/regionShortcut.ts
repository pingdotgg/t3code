// Adapted from Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { useEffect, useRef } from "react";
import { shortcutLabelForCommand } from "~/keybindings";
import { FILE_PREVIEW_DIALOG_ID } from "~/lib/previewFocus";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { useStableCallback } from "~/hooks/useStableCallback";
import { registerCommands } from "~/shortcuts/dispatcher";

const commands = new Map<HTMLElement, () => void>();

export function visibleRegionCommand(view: Window, frame?: HTMLIFrameElement) {
  const dialog = view.document.getElementById(FILE_PREVIEW_DIALOG_ID);
  for (const [panel, toggle] of commands) {
    if (
      panel.ownerDocument === view.document &&
      (!dialog || dialog.contains(panel)) &&
      (!frame || panel.contains(frame)) &&
      panel.checkVisibility({ visibilityProperty: true }) &&
      !panel.closest("[inert]")
    )
      return toggle;
  }
  return null;
}

export function useRegionShortcut(
  enabled: boolean,
  keybindings: ResolvedKeybindingsConfig,
  toggle: () => void,
) {
  const view = useOwnerWindow();
  const panel = useRef<HTMLDivElement>(null);
  const onToggle = useStableCallback(toggle);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Register the visible file with its window's shortcut dispatcher.
  useEffect(() => {
    const node = panel.current;
    if (!enabled || !node) return;
    commands.set(node, onToggle);
    const unregister = registerCommands(
      {
        "preview.commentRegion": (event) => {
          if (event.repeat || visibleRegionCommand(view) !== onToggle) return false;
          const modal = view.document.querySelector('[aria-modal="true"]');
          if (modal && !modal.contains(node)) return false;
          event.preventDefault();
          event.stopPropagation();
          onToggle();
        },
      },
      { view, capture: true, keybindings: () => keybindings },
    );
    return () => {
      unregister();
      commands.delete(node);
    };
  }, [enabled, keybindings, view, onToggle]);
  return { panel, shortcut: shortcutLabelForCommand(keybindings, "preview.commentRegion") };
}
