import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ArrowDownLeftIcon, PanelBottomIcon, PanelRightIcon } from "lucide-react";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import { isElectron } from "~/env";

import { selectPopoutWindowEntry, usePopoutStore } from "./popoutStore";
import { dockBackPopoutWindow, openPopoutWindow } from "./popoutWindows";

export function useCommandPalettePopoutActions(input: {
  readonly panelRef: ScopedThreadRef | null;
  readonly threadRef: ScopedThreadRef | null;
}): CommandPaletteActionItem[] {
  const { panelRef, threadRef } = input;
  const gt = useGT();
  const rightPanelOpen = usePopoutStore(
    (state) => selectPopoutWindowEntry(state, "right-panel").open,
  );
  const terminalOpen = usePopoutStore(
    (state) => selectPopoutWindowEntry(state, "terminal-drawer").open,
  );
  if (!isElectron) return [];

  const items: CommandPaletteActionItem[] = [];
  if (rightPanelOpen) {
    items.push({
      kind: "action",
      value: "action:dock-right-panel",
      searchTerms: ["dock", "right panel", "window", "inline", "popout", "return"],
      title: gt("Dock right panel to main window"),
      icon: <ArrowDownLeftIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "rightPanel.togglePopout",
      run: async () => {
        dockBackPopoutWindow("right-panel");
      },
    });
  } else if (panelRef !== null) {
    items.push({
      kind: "action",
      value: "action:popout-right-panel",
      searchTerms: ["pop out", "popout", "right panel", "window", "detach", "standalone"],
      title: gt("Pop out right panel to new window"),
      icon: <PanelRightIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "rightPanel.togglePopout",
      run: async () => {
        openPopoutWindow("right-panel", panelRef);
      },
    });
  }

  if (terminalOpen) {
    items.push({
      kind: "action",
      value: "action:dock-terminal-drawer",
      searchTerms: ["dock", "terminal", "drawer", "window", "inline", "popout", "return"],
      title: gt("Dock terminal drawer to main window"),
      icon: <ArrowDownLeftIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "terminal.togglePopout",
      run: async () => {
        dockBackPopoutWindow("terminal-drawer");
      },
    });
  } else if (threadRef !== null) {
    items.push({
      kind: "action",
      value: "action:popout-terminal-drawer",
      searchTerms: ["pop out", "popout", "terminal", "drawer", "window", "detach", "standalone"],
      title: gt("Pop out terminal drawer to new window"),
      icon: <PanelBottomIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "terminal.togglePopout",
      run: async () => {
        openPopoutWindow("terminal-drawer", threadRef);
      },
    });
  }

  return items;
}
