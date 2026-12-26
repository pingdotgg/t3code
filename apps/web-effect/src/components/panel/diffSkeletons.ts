import type * as Html from "effect/ui/html/Html";

import { Skeleton } from "../../ui/index.ts";

type Width = "short" | "medium" | "long";

/** apps/web's DiffFileHeaderSkeleton. */
export const DiffFileHeaderSkeleton = <M>(h: Html.H<M>, titleWidth: Width) =>
  h.div
    .class("flex h-8 items-center gap-2 px-2 pr-3")
    .children(
      h.div
        .class("flex size-5 shrink-0 items-center justify-center")
        .children(Skeleton(h).class("size-2.5")),
      Skeleton(h).class("size-5 shrink-0"),
      Skeleton(h, { shape: "pill" }).class(
        titleWidth === "short"
          ? "h-3 w-2/5 max-w-52"
          : titleWidth === "medium"
            ? "h-3 w-1/2 max-w-64"
            : "h-3 w-3/5 max-w-72",
      ),
      h.div
        .class("ml-auto flex shrink-0 items-center gap-2")
        .children(
          Skeleton(h, { shape: "pill" }).class("h-3 w-5"),
          Skeleton(h, { shape: "pill" }).class("h-3 w-5"),
        ),
    );

const codeLine = <M>(h: Html.H<M>, width: Width) =>
  h.div
    .class("flex items-center gap-3")
    .children(
      Skeleton(h, { shape: "pill" }).class("h-2.5 w-5 shrink-0"),
      Skeleton(h, { shape: "pill" }).class(
        width === "short" ? "h-2.5 w-3/5" : width === "medium" ? "h-2.5 w-2/3" : "h-2.5 w-4/5",
      ),
    );

/** apps/web's DiffPanelLoadingState: a file's skeleton under the loading label. */
export const DiffPanelLoadingState = <M>(h: Html.H<M>, label: string) =>
  h.div
    .attr("role", "status")
    .attr("aria-live", "polite")
    .attr("aria-label", label)
    .class("min-h-0 flex-1 overflow-hidden bg-background")
    .children(
      DiffFileHeaderSkeleton(h, "medium"),
      h.div
        .class("flex h-6 items-center gap-2 px-2 pr-3")
        .children(
          h.div.class("h-px flex-1 bg-border/40"),
          Skeleton(h, { shape: "pill" }).class("h-2.5 w-24"),
          h.div.class("h-px flex-1 bg-border/40"),
        ),
      h.div
        .class("space-y-2 px-3 py-2")
        .children(codeLine(h, "medium"), codeLine(h, "long"), codeLine(h, "short")),
      DiffFileHeaderSkeleton(h, "short"),
      DiffFileHeaderSkeleton(h, "long"),
      h.span.class("sr-only").children(label),
    );
