import type { ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PinIcon, PinOffIcon } from "lucide-react";
import type { KeyboardEvent } from "react";

import { resolveShortcutCommand } from "../keybindings";

import { cn } from "~/lib/utils";
import { Button } from "./ui/button";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/** The thread pin shortcut, which pins the highlighted row in a project list. */
export function isProjectPinShortcut(
  event: KeyboardEvent,
  keybindings: ResolvedKeybindingsConfig,
): boolean {
  return (
    resolveShortcutCommand(event.nativeEvent, keybindings, {
      platform: navigator.platform,
      context: { modelPickerOpen: false, editableFocus: true },
    }) === "thread.pin"
  );
}

/**
 * Pin toggle for a project row in a menu or list. A pinned project always shows its pin;
 * an unpinned one shows it only on the highlighted row. Keyboard users get a shortcut
 * from the list that hosts it, so the button stays out of the tab order.
 */
export function ProjectPinButton(props: {
  readonly name: string;
  readonly pinned: boolean;
  readonly onToggle: () => void;
  readonly shortcutLabel?: string | null;
  /** For lists that track their own active row instead of the primitive's highlight. */
  readonly active?: boolean;
}) {
  const gt = useGT();
  const action = props.pinned ? gt`Unpin ${{ name: props.name }}` : gt`Pin ${{ name: props.name }}`;
  return (
    <span
      className={cn(
        "group/pin ml-auto flex",
        !(props.pinned || props.active) && "opacity-0 pointer-coarse:opacity-100",
        !props.pinned && props.active === undefined && "in-data-highlighted:opacity-100",
        // Hovering the row the primitive already highlights doesn't move the list's active row.
        props.active === false && "in-[[data-highlighted]:hover]:opacity-100",
      )}
    >
      <SharedTooltipTrigger
        disableHoverablePopup
        label={
          props.shortcutLabel ? gt`${{ action }} (${{ shortcut: props.shortcutLabel }})` : action
        }
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            tabIndex={-1}
            aria-hidden="true"
            onPointerDown={(event) => event.stopPropagation()}
            onPointerUp={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.preventDefault()}
            // Base UI select items commit on mouseup once the popup has been open briefly.
            onMouseUp={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              props.onToggle();
            }}
          />
        }
      >
        {props.pinned ? (
          <>
            <PinIcon className="size-3.5 group-hover/pin:hidden" />
            <PinOffIcon className="hidden size-3.5 group-hover/pin:block" />
          </>
        ) : (
          <PinIcon className="size-3.5" />
        )}
      </SharedTooltipTrigger>
    </span>
  );
}
