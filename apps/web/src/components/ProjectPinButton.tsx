import type { ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PinIcon, PinOffIcon } from "lucide-react";
import type { KeyboardEvent } from "react";

import { resolveShortcutCommand } from "../keybindings";

import { cn } from "~/lib/utils";
import { Button } from "./ui/button";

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
 * Pin toggle for a project row. Pickers expose it through their keyboard shortcut;
 * a sidebar folder exposes it as an independently focusable row action.
 */
export function ProjectPinButton(props: {
  readonly name: string;
  readonly pinned: boolean;
  readonly onToggle: () => void;
  readonly shortcutLabel?: string | null;
  readonly sidebarRowId?: string;
}) {
  const gt = useGT();
  const inSidebarFolder = props.sidebarRowId !== undefined;
  const action = props.pinned ? gt`Unpin ${{ name: props.name }}` : gt`Pin ${{ name: props.name }}`;
  return (
    <span
      className={cn(
        "group/pin ml-auto flex",
        !props.pinned && "opacity-0 pointer-coarse:opacity-100",
        !props.pinned &&
          (inSidebarFolder
            ? "group-hover/project-folder:opacity-100 group-focus-within/project-folder:opacity-100"
            : "in-data-highlighted:opacity-100"),
      )}
    >
      <Button
        size={inSidebarFolder ? "icon-micro" : "icon-xs"}
        variant="ghost-muted"
        data-sidebar-action-for={props.sidebarRowId}
        tabIndex={inSidebarFolder ? undefined : -1}
        aria-hidden={inSidebarFolder ? undefined : true}
        aria-label={inSidebarFolder ? action : undefined}
        title={
          props.shortcutLabel ? gt`${{ action }} (${{ shortcut: props.shortcutLabel }})` : action
        }
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={inSidebarFolder ? undefined : (event) => event.preventDefault()}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          props.onToggle();
        }}
      >
        {props.pinned ? (
          <>
            <PinIcon className="size-3.5 group-hover/pin:hidden" />
            <PinOffIcon className="hidden size-3.5 group-hover/pin:block" />
          </>
        ) : (
          <PinIcon className="size-3.5" />
        )}
      </Button>
    </span>
  );
}
