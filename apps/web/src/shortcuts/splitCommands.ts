import type { AnyRouter } from "@tanstack/react-router";

import {
  dispatchCommandPalette,
  isCommandPaletteMounted,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { requestOpenSplitPicker } from "../components/split/SplitViewButton";
import { focusSidebarSearch } from "../sidebarModeStore";
import { countSplitPanes, type SplitViewStore, useSplitViewStore } from "../splitViewStore";
import { type CommandHandlers, type CommandScopeOptions, registerCommands } from "./dispatcher";

function consume(event: KeyboardEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

/**
 * The split view keys for one window's layout. `openPicker` gets the focused pane, which the
 * picker anchors to.
 */
function splitLayoutCommands(
  layout: SplitViewStore,
  openPicker: (focusedPaneId: string) => void,
): CommandHandlers {
  const run = (action: (state: ReturnType<SplitViewStore["getState"]>) => void) => {
    return (event: KeyboardEvent) => {
      consume(event);
      if (event.repeat) return;
      action(layout.getState());
    };
  };
  return {
    "split.openPicker": run((state) => openPicker(state.focusedPaneId)),
    "split.focusLeft": run((state) => state.focusDirection("left")),
    "split.focusRight": run((state) => state.focusDirection("right")),
    "split.focusUp": run((state) => state.focusDirection("up")),
    "split.focusDown": run((state) => state.focusDirection("down")),
    "split.moveLeft": run((state) => state.shiftFocusedPane("left")),
    "split.moveRight": run((state) => state.shiftFocusedPane("right")),
    "split.toggleMaximize": run((state) => state.toggleMaximize()),
    "split.closePane": run((state) => state.closePane(state.focusedPaneId)),
    "split.balance": run((state) => state.balanceAll()),
  };
}

function splitViewActive(layout: SplitViewStore) {
  return () => ({ splitViewActive: countSplitPanes(layout.getState().columns) > 1 });
}

/** Registers The Hub's sidebar search and universal split view keybindings. */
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
      ...splitLayoutCommands(useSplitViewStore, (focusedPaneId) => {
        if (!requestOpenSplitPicker(focusedPaneId) && isCommandPaletteMounted()) {
          dispatchCommandPalette({ _tag: "OpenSplitPicker" });
        }
      }),
    },
    { ...options, when: canRun, context: splitViewActive(useSplitViewStore) },
  );
}

/** Registers the split view keys of a thread pop-out, which act on its own layout. */
export function installPopoutSplitCommands(view: Window, layout: SplitViewStore): () => void {
  return registerCommands(
    splitLayoutCommands(layout, (focusedPaneId) => {
      requestOpenSplitPicker(focusedPaneId, view);
    }),
    { view, context: splitViewActive(layout) },
  );
}
