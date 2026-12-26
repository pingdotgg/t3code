import type * as Html from "effect/ui/html/Html";
import { FolderPlus } from "lucide";

import { LucideIcon } from "../../../ui/index.ts";

/** apps/web's SidebarFolderDrop highlight while a file drag is over the thread list. */
export const FolderDropOverlay = <M>(h: Html.H<M>, label: string) =>
  h.div
    .attr("aria-hidden", "true")
    .class(
      "pointer-events-none absolute inset-1.5 z-30 flex flex-col items-center justify-center gap-2 rounded-lg px-4 text-center bg-sidebar/90 text-sm text-sidebar-foreground ring-1 ring-inset ring-primary/70",
    )
    .children(
      LucideIcon(h, FolderPlus, { size: 20 }).attr("class", "size-5 text-sidebar-muted-foreground"),
      label,
    );
