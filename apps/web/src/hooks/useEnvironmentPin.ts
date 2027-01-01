import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { useMessages, msg } from "gt-react";
import type { KeyboardEvent } from "react";

import { isProjectPinShortcut } from "../components/ProjectPinButton";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { environmentCatalog } from "../connection/catalog";

import { useAtomCommand } from "../state/use-atom-command";

export function isPinnedSectionBoundary<T>(
  items: ReadonlyArray<T>,
  index: number,
  isPinned: (item: T) => boolean,
): boolean {
  if (index <= 0 || isPinned(items[index]!)) return false;
  for (let i = 0; i < index; i += 1) {
    if (!isPinned(items[i]!)) return false;
  }
  return true;
}

export function handleHighlightedPinKeyDown<T>(
  event: KeyboardEvent<HTMLElement>,
  keybindings: ResolvedKeybindingsConfig,
  items: ReadonlyArray<T>,
  getId: (item: T) => string,
  onToggle: (item: T) => void,
): void {
  if (!isProjectPinShortcut(event, keybindings)) return;
  const highlighted = event.currentTarget.querySelector<HTMLElement>(
    "[data-highlighted][data-pin-item-id]",
  );
  const itemId = highlighted?.dataset.pinItemId;
  const item = itemId ? items.find((candidate) => getId(candidate) === itemId) : undefined;
  if (!item) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) onToggle(item);
}

export function useSetEnvironmentPinned() {
  const m = useMessages();
  const setPinned = useAtomCommand(environmentCatalog.setPinned, { reportFailure: false });
  return (environmentId: EnvironmentId, pinned: boolean) => {
    void setPinned({ environmentId, pinned }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: pinned
              ? m(msg("Could not pin environment"))
              : m(msg("Could not unpin environment")),
            description:
              error instanceof Error
                ? (errorDisplayMessage(error, m) ?? error.message)
                : pinned
                  ? m(msg("Failed to pin the environment."))
                  : m(msg("Failed to unpin the environment.")),
          }),
        );
      }
    });
  };
}
