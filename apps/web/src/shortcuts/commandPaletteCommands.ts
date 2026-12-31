import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import type { AnyRouter } from "@tanstack/react-router";
import { msg, mSource, select, type M } from "gt-react";

import {
  dispatchCommandPalette,
  isCommandPaletteMounted,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { overlayModeForCommand } from "../components/CommandPalette.logic";
import { APPEARANCE_OPTIONS, notifyThemeSaveFailure } from "../components/CommandPaletteThemeItems";
import { toggleThemeEditorForTheme } from "../components/settings/themeEditorStore";
import {
  isStudioEnabledForThread,
  openStudioForThread,
} from "../components/studio/studioPaletteActions";
import { type AppSection } from "../components/sidebar/mainAppLocation";
import { jumpToPing } from "../components/teamRelay/ping/pingJump";
import { PING_JUMP_COMMANDS } from "../components/teamRelay/ping/pingShortcutCommands";
import type { PingShortcut } from "../components/teamRelay/ping/pingViews";
import { teamRelayChatEnvironmentIdAtom } from "../components/teamRelay/teamRelayAvailability";
import { toastManager } from "../components/ui/toast";
import { getThemeSnapshot, setAppearanceMode } from "../hooks/useTheme";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { isRightPanelOpen, selectActiveRightPanel, useRightPanelStore } from "../rightPanelStore";
import { activateSidebarMode, syncSidebarModeForSection } from "../sidebarModeStore";
import { readPagePanelRef } from "../state/pagePanel";
import { environmentPresentations } from "../state/presentation";
import { type CommandHandler, type CommandScopeOptions, registerCommands } from "./dispatcher";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { resolveThreadRouteTarget } from "../threadRoutes";

function consume(event: KeyboardEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

function isImeComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

function isCommandPaletteShortcutEvent(event: KeyboardEvent): boolean {
  return isCommandPaletteMounted() && !isImeComposing(event);
}

const toggleOverlay =
  (command: Parameters<typeof overlayModeForCommand>[0]): CommandHandler =>
  (event) => {
    const mode = overlayModeForCommand(command);
    if (mode === null) return false;
    consume(event);
    if (event.repeat) return;
    dispatchCommandPalette({ _tag: "ToggleMode", mode });
  };

/**
 * Palette, theme and usage shortcuts. They read the route, panels and theme
 * when the key is pressed, and are live only while the palette is mounted.
 */
export function installCommandPaletteCommands(
  router: AnyRouter,
  options: Pick<CommandScopeOptions, "keybindings"> & { messages?: M } = {},
): () => void {
  const m = options.messages ?? mSource;
  const readRouteTarget = () => resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const openSection =
    (section: AppSection): CommandHandler =>
    (event) => {
      consume(event);
      if (event.repeat) return;
      dispatchCommandPalette({ _tag: "SetOpen", open: false });
      activateSidebarMode(section, { openSidebar: true, focusList: true });
    };

  const jump =
    (shortcut: PingShortcut): CommandHandler =>
    (event) => {
      const environmentId = appAtomRegistry.get(teamRelayChatEnvironmentIdAtom);
      const config =
        environmentId &&
        appAtomRegistry.get(environmentPresentations.serverConfigsAtom).get(environmentId);
      if (!config || !isPingFeatureOn(config, "shortcuts")) return false;
      consume(event);
      if (event.repeat) return;
      dispatchCommandPalette({ _tag: "SetOpen", open: false });
      jumpToPing(shortcut, config, router);
    };

  // A child search (files, contents) goes back to the palette on Escape before
  // its own widgets or the dialog can treat the key as a close.
  const disposeEscape = registerCommands(
    {},
    {
      capture: true,
      when: isCommandPaletteShortcutEvent,
      onKeyDown: (event) => {
        if (event.key !== "Escape") return false;
        const { open, mode } = useCommandPaletteStore.getState();
        if (!open || mode === "command") return false;
        consume(event);
        if (event.repeat) return;
        dispatchCommandPalette({ _tag: "BackToCommand" });
      },
    },
  );

  const disposeCommands = registerCommands(
    {
      "appearance.cycle": (event) => {
        consume(event);
        if (event.repeat) return;
        const { appearanceMode } = getThemeSnapshot();
        const index = APPEARANCE_OPTIONS.findIndex((option) => option.mode === appearanceMode);
        const nextMode = APPEARANCE_OPTIONS[(index + 1) % APPEARANCE_OPTIONS.length]!.mode;
        if (!setAppearanceMode(nextMode)) {
          notifyThemeSaveFailure(m);
          return;
        }
        toastManager.add({
          id: "appearance-cycle",
          title: m(
            msg`${select(
              { mode: nextMode },
              {
                system: "Appearance: System",
                light: "Appearance: Light",
                other: "Appearance: Dark",
              },
            )}`,
          ),
          timeout: 1500,
        });
      },
      "theme.select": (event) => {
        consume(event);
        if (event.repeat) return;
        dispatchCommandPalette({ _tag: "OpenChangeTheme" });
      },
      "themeEditor.toggle": (event) => {
        consume(event);
        if (event.repeat) return;
        const { theme, themeHalves, resolvedTheme } = getThemeSnapshot();
        toggleThemeEditorForTheme({ theme, themeHalves, initialAppearance: resolvedTheme });
      },
      "code.open": openSection("code"),
      "teamRelay.open": openSection("messaging"),
      "bots.open": openSection("bots"),
      "messaging.activity": jump(PING_JUMP_COMMANDS["messaging.activity"]),
      "messaging.threads": jump(PING_JUMP_COMMANDS["messaging.threads"]),
      "messaging.unreads": jump(PING_JUMP_COMMANDS["messaging.unreads"]),
      "bots.new": (event) => {
        consume(event);
        if (event.repeat) return;
        dispatchCommandPalette({ _tag: "SetOpen", open: false });
        syncSidebarModeForSection("bots");
        void router.navigate({ to: "/bots/new" });
      },
      "studio.open": (event) => {
        const target = readRouteTarget();
        if (target?.kind !== "server" || !isStudioEnabledForThread(target.threadRef)) return false;
        consume(event);
        if (event.repeat) return;
        dispatchCommandPalette({ _tag: "SetOpen", open: false });
        openStudioForThread(target.threadRef);
      },
      "usage.open": (event) => {
        consume(event);
        if (event.repeat) return;
        dispatchCommandPalette({ _tag: "SetOpen", open: false });
        void router.navigate({ to: "/usage" });
      },
      "commandPalette.toggle": toggleOverlay("commandPalette.toggle"),
      "filePicker.toggle": toggleOverlay("filePicker.toggle"),
      "projectSearch.toggle": toggleOverlay("projectSearch.toggle"),
    },
    {
      ...options,
      when: isCommandPaletteShortcutEvent,
      context: () => {
        const target = readRouteTarget();
        const threadRef = target?.kind === "server" ? target.threadRef : null;
        return {
          terminalOpen: threadRef
            ? selectThreadTerminalUiState(
                useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
                threadRef,
              ).terminalOpen
            : false,
          rightPanelOpen: isRightPanelOpen(
            threadRef ?? readPagePanelRef(router.state.location.pathname),
          ),
          previewOpen: threadRef
            ? selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, threadRef) ===
              "preview"
            : false,
          usagePageOpen: router.state.location.pathname === "/usage",
          draftThreadRoute: target?.kind === "draft",
        };
      },
    },
  );

  return () => {
    disposeEscape();
    disposeCommands();
  };
}
