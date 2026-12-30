import { useAtomValue } from "@effect/atom-react";
import { resolveThreadReferenceCopyTarget } from "@t3tools/client-runtime/thread-reference";
import * as Atom from "effect/reactivity/Atom";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

import { useMessages } from "../../i18n/messages.ts";
import {
  activeNavigationRouteAtom,
  canGoBackInActiveStack,
  canToggleActiveInspector,
  canToggleActiveSidebar,
  goBackInActiveStack,
  openNewChatWithDraft,
  openTabDetail,
  openThreadArrangement,
  toggleActiveInspector,
  toggleActiveSidebar,
} from "../../navigation/rootNavigation.ts";
import { isPresentedRoute } from "../../navigation/routePresentations.ts";
import { subscribeTabSplitLayout } from "../../navigation/splitView.ts";
import { beginNewChat } from "../../state/newChat.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { copyText, setHardwareKeyboardCommands, showToast } from "../../ui/uikit.ts";
import {
  commandPaletteOpenAtom,
  handleCommandPaletteKey,
  openCommandPalette,
  PALETTE_HARDWARE_COMMANDS,
  registerCommandPaletteCommandRunner,
} from "./CommandPalette.tsx";
import {
  dispatchHardwareKeyboardCommand,
  getHardwareKeyboardCommandRegistrationVersion,
  getRegisteredHardwareKeyboardCommands,
  subscribeToHardwareKeyboardCommandRegistrations,
  threadJumpHints,
  type HardwareKeyboardCommand,
} from "./hardwareKeyboardCommands.ts";

const NO_THREAD = Atom.make(null);

const PANE_KEYS = ["agents", "files", "terminal", "review"] as const;

/** A sheet or modal route covers the screen under it. */
const routeCoversScreen = (name: string | null) => name !== null && isPresentedRoute(name);

/**
 * Mirrors apps/mobile's HardwareKeyboardCommandProvider:
 * synchronizes enabled global hardware shortcuts with native iOS/Android key capture, opens the
 * Command Palette on Cmd+K / Ctrl+K, and dispatches global & screen-level keyboard shortcuts.
 */
export function HardwareKeyboardCommandProvider() {
  const m = useMessages();
  const paletteOpen = useAtomValue(commandPaletteOpenAtom);
  const activeRoute = useAtomValue(activeNavigationRouteAtom);
  const activeThreadRef = activeRoute.threadRef;
  const activeThread = useAtomValue(
    activeThreadRef ? environmentThreadShells.threadShellAtom(activeThreadRef) : NO_THREAD,
  );
  const registrationVersion = useSyncExternalStore(
    subscribeToHardwareKeyboardCommandRegistrations,
    getHardwareKeyboardCommandRegistrationVersion,
    getHardwareKeyboardCommandRegistrationVersion,
  );
  const splitControlsKey = useSyncExternalStore(
    subscribeTabSplitLayout,
    () => `${canToggleActiveSidebar() ? 1 : 0}:${canToggleActiveInspector() ? 1 : 0}`,
    () => "0:0",
  );

  const copyTarget = useMemo(
    () =>
      activeThreadRef === null
        ? null
        : resolveThreadReferenceCopyTarget(
            {
              threadRef: activeThreadRef,
              title: activeThread?.title ?? "",
              pullRequests: activeThread?.pullRequests,
              linkedPullRequestUrl:
                (activeThread?.linkedPullRequest ?? activeThread?.branchPullRequest)?.url ?? null,
            },
            m,
          ),
    [activeThread, activeThreadRef, m],
  );

  const enabledCommands = useMemo((): ReadonlyArray<HardwareKeyboardCommand> => {
    if (paletteOpen) return PALETTE_HARDWARE_COMMANDS;
    const registered = getRegisteredHardwareKeyboardCommands();
    const commands = new Set<HardwareKeyboardCommand>(registered);
    commands.add("commandPalette");
    commands.add("newTask");
    commands.add("arrangeThreads");
    if (
      activeRoute.name !== "Chats" &&
      activeRoute.name !== "OverflowChats" &&
      activeRoute.name !== "Thread"
    ) {
      for (const cmd of commands) {
        if (cmd.startsWith("thread.jump.")) commands.delete(cmd);
      }
    }
    if (canGoBackInActiveStack()) commands.add("back");
    if (canToggleActiveSidebar()) commands.add("toggleSidebar");
    // Only the keys: the palette's own actions still run over a sheet.
    const covered = routeCoversScreen(activeRoute.name);
    if (canToggleActiveInspector() && !covered) commands.add("toggleInspector");
    if (activeThreadRef !== null) {
      for (const key of PANE_KEYS) commands.add(key);
      // LinkedThread is a sheet too, but the thread it shows is the one its route names.
      if (
        activeRoute.name !== "ThreadTerminal" &&
        (!covered || activeRoute.name === "LinkedThread")
      )
        commands.add("copyThreadReference");
    }
    // A screen that registered the pane keys toggles its inspector with them, behind the sheet.
    if (covered) for (const key of PANE_KEYS) if (registered.has(key)) commands.delete(key);
    return [...commands];
    // oxlint-disable-next-line react/memo-dependencies -- registrationVersion and splitControlsKey invalidate external command/split snapshots.
  }, [activeRoute.name, activeThreadRef, paletteOpen, registrationVersion, splitControlsKey]);

  const onCommand = useCallback(
    (command: HardwareKeyboardCommand) => {
      if (command === "threadJumpHold" || command === "threadJumpRelease") {
        threadJumpHints.setModifierHeld(command === "threadJumpHold");
        return;
      }
      if (handleCommandPaletteKey(command)) return;
      if (command === "commandPalette") {
        openCommandPalette();
        return;
      }
      if (dispatchHardwareKeyboardCommand(command)) return;

      if (command === "copyThreadReference") {
        if (copyTarget === null) return;
        copyText(copyTarget.value);
        const dismiss = showToast({
          message: copyTarget.successTitle,
          actionTitle: "",
          onAction: () => {},
          onDismiss: () => {},
        });
        setTimeout(dismiss, 2_500);
        return;
      }

      if (command === "newTask") {
        beginNewChat();
        openNewChatWithDraft();
        return;
      }

      if (command === "arrangeThreads") {
        openThreadArrangement();
        return;
      }

      if (command === "back") {
        goBackInActiveStack();
        return;
      }

      if (command === "toggleSidebar") {
        toggleActiveSidebar();
        return;
      }

      if (command === "toggleInspector") {
        toggleActiveInspector();
        return;
      }

      if (activeThreadRef === null) return;
      if (command === "agents" && activeRoute.name !== "ThreadAgents") {
        openTabDetail("Chats", "ThreadAgents", activeThreadRef);
      } else if (command === "files" && activeRoute.name !== "ThreadFiles") {
        openTabDetail("Chats", "ThreadFiles", activeThreadRef);
      } else if (command === "terminal" && activeRoute.name !== "ThreadTerminal") {
        openTabDetail("Chats", "ThreadTerminal", activeThreadRef);
      } else if (command === "review" && activeRoute.name !== "ThreadReview") {
        openTabDetail("Chats", "ThreadReview", activeThreadRef);
      }
    },
    [activeRoute.name, activeThreadRef, copyTarget],
  );

  useEffect(() => {
    registerCommandPaletteCommandRunner(onCommand);
    return () => registerCommandPaletteCommandRunner(null);
  }, [onCommand]);

  useEffect(() => {
    setHardwareKeyboardCommands(enabledCommands, (raw) => {
      onCommand(raw as HardwareKeyboardCommand);
    });
  }, [enabledCommands, onCommand]);

  useEffect(() => () => setHardwareKeyboardCommands([], undefined), []);

  return null;
}
