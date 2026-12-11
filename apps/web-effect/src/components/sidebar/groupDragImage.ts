import { textDirection } from "@t3tools/shared/textDirection";
import * as Effect from "effect/Effect";
import { Component, Mount } from "effect/ui";
import type { Html } from "effect/ui/html";
import { MessagesSquare } from "lucide";

import { LucideIcon } from "../../ui/index.ts";

const IMAGE_SELECTOR = "[data-group-drag-image]";

/**
 * apps/web's ThreadContextDragGhost for a dragged group heading: the group's name and how many
 * more threads come with it. Kept hidden in the row; `GroupDragImage` draws it for the drag.
 */
export const groupDragImage = <M>(h: Html.H<M>, title: string, count: number) =>
  h.div
    .attr("data-group-drag-image", "")
    .attr("aria-hidden", "true")
    .attr("hidden", "")
    // The padding is the gap apps/web leaves between the pointer and the ghost.
    .class("pointer-events-none fixed -top-[1000px] -left-[1000px] ps-3 pt-3")
    .children(
      h.div
        .class(
          "flex max-w-72 items-center gap-2 rounded-lg border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-lg",
        )
        .children(
          LucideIcon(h, MessagesSquare, { size: 16 }).attr(
            "class",
            "size-4 shrink-0 text-secondary-label",
          ),
          h.span.class("truncate").attr("dir", textDirection(title)).children(title),
          count > 1 &&
            h.span
              .class("shrink-0 rounded-full bg-muted px-1.5 text-xs text-secondary-label")
              .children(`+${count - 1}`),
        ),
    );

/**
 * Shows the heading's `groupDragImage` under the pointer for its native drag. The browser paints
 * the image as the drag starts, from a copy on the page's body: inside the sidebar, a glass
 * ancestor would hold a fixed element and clip it.
 */
export const GroupDragImage = Mount.make("GroupDragImage", { args: {} }, (heading: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const start = (event: DragEvent) => {
        const image = heading.querySelector(IMAGE_SELECTOR)?.cloneNode(true);
        if (!(image instanceof HTMLElement) || event.dataTransfer === null) return;
        image.removeAttribute("hidden");
        heading.ownerDocument.body.append(image);
        event.dataTransfer.setDragImage(image, 0, 0);
        requestAnimationFrame(() => image.remove());
      };
      heading.addEventListener("dragstart", start);
      return () => heading.removeEventListener("dragstart", start);
    }),
    (stop) => Effect.sync(stop),
  ).pipe(Effect.as(Component.noop)),
);
