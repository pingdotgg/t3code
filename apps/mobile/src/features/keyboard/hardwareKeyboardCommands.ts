import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadJumpKeybindingCommand } from "@t3tools/contracts/keybindings";
import { use, useEffect } from "react";

import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";

export type HardwareKeyboardCommand =
  | ThreadJumpKeybindingCommand
  | "commandPalette"
  | "paletteNext"
  | "palettePrevious"
  | "paletteDismiss"
  | "newTask"
  | "focusSearch"
  | "back"
  | "files"
  | "agents"
  | "terminal"
  | "review"
  | "copyThreadReference"
  | "toggleSidebar"
  | "cycleHost"
  // Native key capture reports the jump modifier held alone, and let go.
  | "threadJumpHold"
  | "threadJumpRelease";

type CommandHandler = (command: HardwareKeyboardCommand) => boolean | void;

const handlers = new Map<HardwareKeyboardCommand, Set<CommandHandler>>();
const registrationListeners = new Set<() => void>();
let registeredCommands: ReadonlySet<HardwareKeyboardCommand> = new Set();

// Handlers re-register on every render of their screen; only a change in commands is news.
function notifyRegistrationChange() {
  const next = new Set(handlers.keys());
  if (next.size === registeredCommands.size && [...next].every((c) => registeredCommands.has(c))) {
    return;
  }
  registeredCommands = next;
  registrationListeners.forEach((listener) => listener());
}

export function useHardwareKeyboardCommand(
  command: HardwareKeyboardCommand | ReadonlyArray<HardwareKeyboardCommand>,
  handler: CommandHandler,
): void {
  // A retained tab stays mounted while another is shown; the newest handler wins, so a hidden tab
  // must not register.
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the handler in the module-level hardware keyboard command registry
  useEffect(() => {
    if (!tabActive) return;
    const commands = typeof command === "string" ? [command] : command;
    for (const command of commands) {
      const commandHandlers = handlers.get(command) ?? new Set<CommandHandler>();
      commandHandlers.add(handler);
      handlers.set(command, commandHandlers);
    }
    notifyRegistrationChange();
    return () => {
      for (const command of commands) {
        const commandHandlers = handlers.get(command);
        commandHandlers?.delete(handler);
        if (commandHandlers?.size === 0) handlers.delete(command);
      }
      notifyRegistrationChange();
    };
  }, [command, handler, tabActive]);
}

// Counted outside the command registry: the command palette runs the same command and must still copy.
let copyThreadReferenceChordBlocks = 0;

/** Whether a menu drawn in the app's own window is open, so the key chord must not copy the thread under it. */
export const isCopyThreadReferenceChordBlocked = () => copyThreadReferenceChordBlocks > 0;

/** Mounted while such a menu is open. */
export function CopyThreadReferenceShortcutBlock() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- counts this open menu in the module-level chord block
  useEffect(() => {
    copyThreadReferenceChordBlocks += 1;
    return () => {
      copyThreadReferenceChordBlocks -= 1;
    };
  }, []);
  return null;
}

/** A snapshot that changes identity on every registration change, for `useSyncExternalStore`. */
export function getRegisteredHardwareKeyboardCommands(): ReadonlySet<HardwareKeyboardCommand> {
  return registeredCommands;
}

export function subscribeToHardwareKeyboardCommandRegistrations(listener: () => void): () => void {
  registrationListeners.add(listener);
  return () => registrationListeners.delete(listener);
}

export function dispatchHardwareKeyboardCommand(command: HardwareKeyboardCommand): boolean {
  const commandHandlers = handlers.get(command);
  if (!commandHandlers) return false;
  const handlersInRegistrationOrder = Array.from(commandHandlers);
  for (let index = handlersInRegistrationOrder.length - 1; index >= 0; index -= 1) {
    const handler = handlersInRegistrationOrder[index];
    if (!handler) continue;
    if (handler(command) !== false) return true;
  }
  return false;
}

export function parseActiveThreadPath(pathname: string): {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
} | null {
  const match = /^\/threads\/([^/]+)\/([^/?]+)(?:[/?]|$)/.exec(pathname);
  if (!match?.[1] || !match[2]) return null;
  try {
    return {
      environmentId: EnvironmentId.make(decodeURIComponent(match[1])),
      threadId: ThreadId.make(decodeURIComponent(match[2])),
    };
  } catch {
    return null;
  }
}

export function nextEnvironmentId<T extends { readonly environmentId: string }>(
  environments: ReadonlyArray<T>,
  currentId: string | null,
): T["environmentId"] | null {
  if (environments.length < 2) return null;
  const index = environments.findIndex((environment) => environment.environmentId === currentId);
  return environments[(index + 1) % environments.length]?.environmentId ?? null;
}
