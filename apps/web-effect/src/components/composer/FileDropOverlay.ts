import * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { Paperclip } from "lucide";

import { LucideIcon } from "../../ui/index.ts";

/** apps/web's WorkspaceFileDropOverlay: files dragged over a chat drop into its composer. */
export const FileDropOverlay = <Msg>(h: Html.H<Msg>, m: M) =>
  h.div
    .key("file-drop-overlay")
    .attr("data-chat-workspace-drop-overlay", "true")
    .class(
      "pointer-events-none absolute inset-2 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/60 bg-primary/[0.035]",
    )
    .children(
      h.div
        .attr("role", "status")
        .class(
          "flex items-center gap-2 rounded-full border border-primary/25 bg-background/95 px-4 py-2.5 text-sm font-medium text-foreground shadow-lg",
        )
        .children(
          LucideIcon(h, Paperclip, { size: 16 }).attr("class", "size-4 text-primary"),
          m(msg("Drop files to attach")),
        ),
    );
