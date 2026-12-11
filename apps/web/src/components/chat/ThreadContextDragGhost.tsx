import { MessagesSquareIcon } from "lucide-react";
import { createPortal } from "react-dom";

import { textDirection } from "~/textDirection";

import { useThreadContextDragGhost } from "./threadContextDrag";

export function ThreadContextDragGhost() {
  const ghost = useThreadContextDragGhost();
  if (ghost === null) return null;
  return createPortal(
    <div
      aria-hidden="true"
      className="pointer-events-none fixed left-0 top-0 z-[100] flex max-w-72 items-center gap-2 rounded-card surface-popover px-3 py-2 text-sm"
      style={{ transform: `translate(${ghost.x + 12}px, ${ghost.y + 12}px)` }}
    >
      <MessagesSquareIcon className="size-4 shrink-0 text-muted-foreground" />
      <span className="truncate" dir={textDirection(ghost.title)}>
        {ghost.title}
      </span>
      {ghost.count > 1 ? (
        <span className="shrink-0 rounded-badge bg-muted px-1.5 text-xs text-muted-foreground">
          +{ghost.count - 1}
        </span>
      ) : null}
    </div>,
    document.body,
  );
}
