import type { AnyRouter } from "@tanstack/react-router";

import {
  dispatchCommandPalette,
  isCommandPaletteMounted,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { requestOpenSplitPicker } from "../components/split/SplitViewButton";
import { focusSidebarSearch } from "../sidebarModeStore";
import { countSplitPanes, useSplitViewStore } from "../splitViewStore";
import { type CommandScopeOptions, registerCommands } from "./dispatcher";

function consume(event: KeyboardEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

/** Registers TruCode's sidebar search and universal split view keybindings. */
export function installSplitCommands(
  router: AnyRouter,
  options: Pick<CommandScopeOptions, "keybindings"> = {},
): () => void {
  const canRun = () =>
    !useCommandPaletteStore.getState().open && !isAppModalPage(router.state.location.pathname);

  return registerCommands(
    {
      "sidebar.search": (event) => {
        consume(event);
        if (event.repeat) return;
        dispatchCommandPalette({ _tag: "SetOpen", open: false });
        focusSidebarSearch({ openSidebar: true });
      },
      "split.openPicker": (event) => {
        consume(event);
        if (event.repeat) return;
        const focusedPaneId = useSplitViewStore.getState().focusedPaneId;
        if (!requestOpenSplitPicker(focusedPaneId) && isCommandPaletteMounted()) {
          dispatchCommandPalette({ _tag: "OpenSplitPicker" });
        }
      },
      "split.focusLeft": (event) => {
        consume(event);
        if (event.repeat) return;
        useSplitViewStore.getState().focusDirection("left");
      },
      "split.focusRight": (event) => {
        consume(event);
        if (event.repeat) return;
        useSplitViewStore.getState().focusDirection("right");
      },
      "split.focusUp": (event) => {
        consume(event);
        if (event.repeat) return;
        useSplitViewStore.getState().focusDirection("up");
      },
      "split.focusDown": (event) => {
        consume(event);
        if (event.repeat) return;
        useSplitViewStore.getState().focusDirection("down");
      },
      "split.moveLeft": (event) => {
        consume(event);
        if (event.repeat) return;
        useSplitViewStore.getState().shiftFocusedPane("left");
      },
      "split.moveRight": (event) => {
        consume(event);
        if (event.repeat) return;
        useSplitViewStore.getState().shiftFocusedPane("right");
      },
      "split.toggleMaximize": (event) => {
        consume(event);
        if (event.repeat) return;
        useSplitViewStore.getState().toggleMaximize();
      },
      "split.closePane": (event) => {
        consume(event);
        if (event.repeat) return;
        const state = useSplitViewStore.getState();
        state.closePane(state.focusedPaneId);
      },
      "split.balance": (event) => {
        consume(event);
        if (event.repeat) return;
        useSplitViewStore.getState().balanceAll();
      },
    },
    {
      ...options,
      when: canRun,
      context: () => ({
        splitViewActive: countSplitPanes(useSplitViewStore.getState().columns) > 1,
      }),
    },
  );
}
