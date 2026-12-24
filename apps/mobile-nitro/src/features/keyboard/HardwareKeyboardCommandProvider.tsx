import { useAtomValue } from "@effect/atom-react";
import {
  isTerminalControlKey,
  nativeHardwareShortcuts,
} from "@t3tools/client-runtime/hardware-shortcuts";
import { resolveThreadReferenceCopyTarget } from "@t3tools/client-runtime/thread-reference";
import * as Atom from "effect/reactivity/Atom";
import { Platform } from "nitro-ui-core";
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
  toggleActiveInspector,
  toggleActiveSidebar,
} from "../../navigation/rootNavigation.ts";
import { subscribeTabSplitLayout } from "../../navigation/splitView.ts";
import { beginNewChat } from "../../state/newChat.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import {
  copyText,
  hideToast,
  recordHardwareKeys,
  setHardwareKeyboardCommands,
  showToast,
} from "../../ui/uikit.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { SHORTCUT_PLATFORM, shortcutRecorder } from "./shortcutRecorder.ts";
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
    const commands = new Set<HardwareKeyboardCommand>(getRegisteredHardwareKeyboardCommands());
    commands.add("commandPalette");
    commands.add("newTask");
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
    if (canToggleActiveInspector()) commands.add("toggleInspector");
    if (activeThreadRef !== null) {
      commands.add("agents");
      commands.add("files");
      commands.add("terminal");
      commands.add("review");
      if (activeRoute.name !== "ThreadTerminal") commands.add("copyThreadReference");
    }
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
        showToast({
          message: copyTarget.successTitle,
          actionTitle: "",
          onAction: () => {},
          onDismiss: () => {},
        });
        setTimeout(() => hideToast(), 2_500);
        return;
      }

      if (command === "newTask") {
        beginNewChat();
        openNewChatWithDraft();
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

  const recording = useSyncExternalStore(
    shortcutRecorder.subscribe,
    shortcutRecorder.isRecording,
    shortcutRecorder.isRecording,
  );
  const overrides = useAtomValue(preferencesAtom, (preferences) => preferences.hardwareShortcuts);
  const inAndroidTerminal = Platform.OS === "android" && activeRoute.name === "ThreadTerminal";
  const shortcuts = useMemo(() => {
    if (recording) return [];
    const all = nativeHardwareShortcuts(enabledCommands, overrides, SHORTCUT_PLATFORM, m);
    return inAndroidTerminal ? all.filter((shortcut) => !isTerminalControlKey(shortcut)) : all;
  }, [recording, enabledCommands, overrides, m, inAndroidTerminal]);
  useEffect(() => {
    setHardwareKeyboardCommands(shortcuts, (raw) => {
      onCommand(raw as HardwareKeyboardCommand);
    });
  }, [shortcuts, onCommand]);

  useEffect(() => {
    if (!recording) return;
    recordHardwareKeys(shortcutRecorder.deliver);
    return () => recordHardwareKeys(undefined);
  }, [recording]);

  useEffect(() => () => setHardwareKeyboardCommands([], undefined), []);

  return null;
}
