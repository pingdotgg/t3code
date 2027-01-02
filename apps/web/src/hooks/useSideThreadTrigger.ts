// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT license.
import {
  type SideThreadOpenIntent,
  sideThreadOpenIntentOf,
} from "@t3tools/client-runtime/side-thread";
import { useGT } from "gt-react";
import { createContext, use, type KeyboardEvent, type MouseEvent } from "react";

import { contextMenuSourceOf } from "../contextMenuSource";
import { type DraggedReference, referenceDragProps } from "../components/chat/referenceDrag";
import { useOwnerWindow } from "../lib/ownerWindow";
import { isMacPlatform } from "../lib/utils";
import { readLocalApi } from "../localApi";

/**
 * False where the threads a view names cannot be opened from it, such as a read-only timeline
 * with no environment behind it. Nothing that would open one is offered there.
 */
export const SideThreadsOpenContext = createContext(true);

type SideThreadTriggerProps = Partial<ReturnType<typeof referenceDragProps>> & {
  readonly onClick?: (event: MouseEvent) => void;
  readonly onMouseDown?: (event: MouseEvent) => void;
  readonly onAuxClick?: (event: MouseEvent) => void;
  readonly onKeyDown?: (event: KeyboardEvent) => void;
  readonly onContextMenu?: (event: MouseEvent) => void;
};

/**
 * Shared handlers for rows/cards/chips opening a subagent, side chat, or linked thread.
 * `panel: false` hides the panel action; `reference` enables chat drag; `extra` adds a menu item.
 * Returns no handlers when `SideThreadsOpenContext` disables opening threads.
 */
export function useSideThreadTrigger() {
  const gt = useGT();
  const canOpen = use(SideThreadsOpenContext);
  const view = useOwnerWindow();
  return (
    open: (intent: SideThreadOpenIntent) => void,
    options?: {
      readonly panel?: boolean;
      readonly reference?: Omit<Extract<DraggedReference, { type: "thread" }>, "type">;
      readonly extra?: { readonly label: string; readonly run: () => void } | undefined;
    },
  ): SideThreadTriggerProps => {
    if (!canOpen) return {};
    const mac = isMacPlatform(navigator.platform);
    return {
      ...(options?.reference === undefined
        ? {}
        : referenceDragProps({ type: "thread", ...options.reference })),
      onClick: (event: MouseEvent) => open(sideThreadOpenIntentOf(event, mac)),
      // Middle button: keeps the browser's autoscroll from starting under the click.
      onMouseDown: (event: MouseEvent) => {
        if (event.button === 1) event.preventDefault();
      },
      onAuxClick: (event: MouseEvent) => {
        if (event.button !== 1) return;
        event.preventDefault();
        open("alternate");
      },
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key !== "Enter" || sideThreadOpenIntentOf(event, mac) !== "alternate") return;
        event.preventDefault();
        open("alternate");
      },
      onContextMenu: (event: MouseEvent) => {
        const api = readLocalApi();
        if (!api) return;
        event.preventDefault();
        event.stopPropagation();
        const items = [
          ...(view !== window || options?.panel === false
            ? []
            : ([{ id: "panel", label: gt`Open in side panel` }] as const)),
          { id: "main", label: gt`Open in main view` },
          ...(options?.extra
            ? ([{ id: "extra", label: options.extra.label, separatorBefore: true }] as const)
            : []),
        ] as const;
        void api.contextMenu
          .show(items, { x: event.clientX, y: event.clientY }, contextMenuSourceOf(event))
          .then(
            (clicked) => {
              if (clicked === "extra") options?.extra?.run();
              else if (clicked !== null) open(clicked);
            },
            () => undefined,
          );
      },
    };
  };
}
