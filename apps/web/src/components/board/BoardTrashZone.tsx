import { useDroppable } from "@dnd-kit/core";
import { T } from "gt-react";
import { Trash2Icon } from "lucide-react";

import { cn } from "~/lib/utils";

export const BOARD_TRASH_ID = "board-trash";

export function BoardTrashZone(props: { readonly visible: boolean }) {
  const { setNodeRef, isOver } = useDroppable({ id: BOARD_TRASH_ID });
  return (
    <div
      ref={setNodeRef}
      className={cn(
        "fixed inset-x-0 bottom-6 z-50 mx-auto flex w-fit items-center gap-2 rounded-full border border-dashed px-5 py-3 text-destructive-foreground text-sm shadow-lg",
        isOver ? "border-destructive bg-destructive/16" : "border-destructive/40 bg-background",
        !props.visible && "pointer-events-none invisible",
      )}
    >
      <Trash2Icon aria-hidden className="size-4" />
      <T>Drop here to remove from the board</T>
    </div>
  );
}
