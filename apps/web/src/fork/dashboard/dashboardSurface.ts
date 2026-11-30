import type { ScopedThreadRef } from "@t3tools/contracts";
import { ListTodo, MessageSquareReply, Presentation } from "lucide-react";
import { createElement } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { useRightPanelStore } from "../../rightPanelStore";
import {
  type ModeSurfaceKind,
  modeSurfaces,
  readThreadDisplayMode,
  useThreadDisplayMode,
} from "../displayMode/useThreadDisplayMode";
import {
  boardOfferedFor,
  isBoardHost,
  isTopWindow,
  useBoardHostRole,
  useBoardOfferedFor,
} from "../whiteboard/role";

/** The fork's right-panel tabs. `shortcut` is the built-in menu letter; "" is none. */
export const FORK_SURFACES = {
  replies: { label: "Replies", icon: MessageSquareReply, shortcut: "" },
  taskboard: { label: "Taskboard", icon: ListTodo, shortcut: "A" },
  whiteboard: { label: "Whiteboard", icon: Presentation, shortcut: "W" },
} as const satisfies Record<ModeSurfaceKind | "taskboard" | "whiteboard", unknown>;

type ForkSurfaceKind = keyof typeof FORK_SURFACES;

/** The right panel's "+" and launcher item that opens the fork tab `kind`. */
const forkSurfaceAction = (kind: ForkSurfaceKind, available: boolean, onClick: () => void) => ({
  id: kind,
  label: FORK_SURFACES[kind].label,
  icon: FORK_SURFACES[kind].icon,
  shortcut: FORK_SURFACES[kind].shortcut as string,
  available,
  disabledReason: kind === "whiteboard" ? "Available in threads on this machine." : "",
  onClick,
});

export type ModeSurfaceAction = ReturnType<typeof forkSurfaceAction>;

export const modeSurfaceLabel = (kind: ForkSurfaceKind) => FORK_SURFACES[kind].label;

export const ModeSurfaceIcon = (props: { readonly kind: ForkSurfaceKind }) =>
  createElement(FORK_SURFACES[props.kind].icon, { className: "size-3 shrink-0" });

/** Whether the thread offers the tab `kind`, read outside React. Upstream tabs always pass. */
export function threadHasModeSurface(threadRef: ScopedThreadRef, kind: string): boolean {
  if (kind === "whiteboard") return boardOfferedFor(threadRef);
  if (kind === "taskboard") return true;
  if (!(kind in FORK_SURFACES)) return true;
  return modeSurfaces(readThreadDisplayMode(threadRef)).some((surface) => surface === kind);
}

/** The fork's "+" items: the mode's Replies, Taskboard, then Whiteboard on a board host. */
export function useModeSurfaceActions(
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<ModeSurfaceAction> {
  const mode = useThreadDisplayMode(threadRef);
  const boardPanel = isBoardHost(useBoardHostRole()) && isTopWindow();
  const boardOffered = useBoardOfferedFor(threadRef);
  const open = useStableCallback((kind: ForkSurfaceKind) => {
    if (threadRef !== null) useRightPanelStore.getState().open(threadRef, kind);
  });
  return [
    ...modeSurfaces(mode).map((kind) => forkSurfaceAction(kind, true, () => open(kind))),
    forkSurfaceAction("taskboard", threadRef !== null, () => open("taskboard")),
    ...(boardPanel
      ? [forkSurfaceAction("whiteboard", boardOffered, () => open("whiteboard"))]
      : []),
  ];
}
