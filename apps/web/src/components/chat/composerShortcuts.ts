// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import type { KeybindingCommand } from "@t3tools/contracts/keybindings";
import type { ComposerHandleRef } from "../../composerHandleContext";
import type { BranchToolbarHandle } from "../BranchToolbar";
import { closeOpenPopups } from "../ui/open-popups";
import type { ChatComposerHandle } from "./ChatComposer";
import type { ChatShortcutCommands, ChatShortcutHandler } from "./useChatShortcuts";

const COMPOSER_SHORTCUT_KEYS = [
  "modelPicker.toggle",
  "model.effort.next",
  "model.next",
  "model.previous",
  "composer.increaseEffort",
  "composer.decreaseEffort",
  "composer.host",
  "composer.effort",
  "composer.mode",
  "composer.workspace",
  "composer.branch",
  "composer.previousWorktree",
] as const satisfies readonly KeybindingCommand[];

export const COMPOSER_SHORTCUT_COMMANDS: ReadonlySet<KeybindingCommand> = new Set(
  COMPOSER_SHORTCUT_KEYS,
);

const openControl =
  (composerRef: ComposerHandleRef, control: Parameters<ChatComposerHandle["openControl"]>[0]) =>
  ({ event }: { readonly event: KeyboardEvent }) => {
    if (!event.repeat) composerRef.current?.openControl(control);
  };

/** Chords that open or step the composer's controls and its branch toolbar. Held keys do not repeat them. */
export function composerShortcutCommands(
  composerRef: ComposerHandleRef,
  branchToolbarRef: { readonly current: BranchToolbarHandle | null },
): ChatShortcutCommands {
  return {
    "modelPicker.toggle": ({ event }) => {
      if (event.repeat || !composerRef.current) return;
      if (!composerRef.current.isModelPickerOpen()) closeOpenPopups();
      composerRef.current.toggleModelPicker();
    },
    "model.effort.next": ({ event }) => {
      if (!event.repeat) composerRef.current?.stepReasoningEffort(1);
    },
    "model.next": ({ event }) => {
      if (!event.repeat) composerRef.current?.cycleModel(1);
    },
    "model.previous": ({ event }) => {
      if (!event.repeat) composerRef.current?.cycleModel(-1);
    },
    "composer.increaseEffort": ({ event }) => {
      if (!event.repeat) composerRef.current?.stepReasoningEffort(1);
    },
    "composer.decreaseEffort": ({ event }) => {
      if (!event.repeat) composerRef.current?.stepReasoningEffort(-1);
    },
    "composer.host": openControl(composerRef, "composer.host"),
    "composer.effort": openControl(composerRef, "composer.effort"),
    "composer.mode": openControl(composerRef, "composer.mode"),
    "composer.workspace": openControl(composerRef, "composer.workspace"),
    "composer.branch": ({ event }) => {
      if (!event.repeat) branchToolbarRef.current?.openBranchPicker();
    },
    "composer.previousWorktree": ({ event }) => {
      if (!event.repeat) branchToolbarRef.current?.usePreviousWorktree();
    },
  } satisfies Record<(typeof COMPOSER_SHORTCUT_KEYS)[number], ChatShortcutHandler>;
}
