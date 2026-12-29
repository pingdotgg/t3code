import { createThreadJumpHints } from "@t3tools/client-runtime/thread-jump-hints";
import {
  THREAD_JUMP_KEYBINDING_COMMANDS,
  type ThreadJumpKeybindingCommand,
} from "@t3tools/contracts/keybindings";

export type HardwareKeyboardCommand =
  | ThreadJumpKeybindingCommand
  | "commandPalette"
  | "paletteNext"
  | "palettePrevious"
  | "paletteSubmit"
  | "paletteDismiss"
  | "newTask"
  | "focusSearch"
  | "back"
  | "agents"
  | "files"
  | "terminal"
  | "review"
  | "copyThreadReference"
  | "toggleSidebar"
  | "toggleInspector"
  | "cycleHost"
  // Native key capture reports the jump modifier held alone, and let go.
  | "threadJumpHold"
  | "threadJumpRelease";

export const threadJumpHints = createThreadJumpHints();

export type CommandHandler = (command: HardwareKeyboardCommand) => boolean | void;

const handlers = new Map<HardwareKeyboardCommand, Set<CommandHandler>>();
const registrationListeners = new Set<() => void>();
let registrationVersion = 0;

function notifyRegistrationChange() {
  registrationVersion += 1;
  for (const listener of registrationListeners) listener();
}

export function registerHardwareKeyboardCommand(
  commands: ReadonlyArray<HardwareKeyboardCommand>,
  handler: CommandHandler,
): () => void {
  for (const cmd of commands) {
    const set = handlers.get(cmd) ?? new Set<CommandHandler>();
    set.add(handler);
    handlers.set(cmd, set);
  }
  notifyRegistrationChange();
  return () => {
    for (const cmd of commands) {
      const set = handlers.get(cmd);
      set?.delete(handler);
      if (set?.size === 0) handlers.delete(cmd);
    }
    notifyRegistrationChange();
  };
}

// Counted outside the command registry: the command palette runs the same command and must still copy.
let copyThreadReferenceChordBlocks = 0;

/** Whether a menu drawn in the app's own window is open, so the key chord must not copy the thread under it. */
export const isCopyThreadReferenceChordBlocked = () => copyThreadReferenceChordBlocks > 0;

/** Blocks the chord until the returned function runs. */
export function blockCopyThreadReferenceChord(): () => void {
  copyThreadReferenceChordBlocks += 1;
  return () => {
    copyThreadReferenceChordBlocks -= 1;
  };
}

export function getRegisteredHardwareKeyboardCommands(): ReadonlySet<HardwareKeyboardCommand> {
  return new Set(handlers.keys());
}

export function getHardwareKeyboardCommandRegistrationVersion(): number {
  return registrationVersion;
}

export function subscribeToHardwareKeyboardCommandRegistrations(listener: () => void): () => void {
  registrationListeners.add(listener);
  return () => registrationListeners.delete(listener);
}

export function dispatchHardwareKeyboardCommand(command: HardwareKeyboardCommand): boolean {
  const commandHandlers = handlers.get(command);
  if (!commandHandlers) return false;
  const ordered = Array.from(commandHandlers);
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const handler = ordered[index];
    if (!handler) continue;
    if (handler(command) !== false) return true;
  }
  return false;
}

export function threadJumpIndex(command: HardwareKeyboardCommand): number {
  return THREAD_JUMP_KEYBINDING_COMMANDS.findIndex((candidate) => candidate === command);
}

export function nextEnvironmentId<T extends { readonly environmentId: string }>(
  environments: ReadonlyArray<T>,
  currentId: string | null,
): T["environmentId"] | null {
  if (environments.length < 2) return null;
  const index = environments.findIndex((environment) => environment.environmentId === currentId);
  return environments[(index + 1) % environments.length]?.environmentId ?? null;
}
