import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";

// apps/web/src/components/ui/empty.tsx: header (stacked icon tile, title, description), then
// the actions. `compact` is for panels and lists, `hero` for whole pages.

export type EmptySize = "compact" | "default" | "list" | "hero";

const SIZES: Record<EmptySize, string> = {
  compact:
    "min-h-64 gap-4 p-6 md:p-10 [&_[data-slot=empty-media]]:mb-0 [&_[data-slot=empty-title]]:text-[1.0625rem] [&_[data-slot=empty-title]]:leading-6 [&_[data-slot=empty-description]]:text-[0.8125rem] [&_[data-slot=empty-description]]:leading-[1.125rem]",
  default: "gap-6 p-6 md:p-12",
  // apps/web's empty saved-environments list: the tile beside the header, where gap-6 adds to its margin.
  list: "min-h-52 gap-6 p-6 md:p-12 [&_[data-slot=empty-media]]:mb-12",
  hero: "gap-6 p-6 md:p-12 [&_[data-slot=empty-title]]:text-2xl sm:[&_[data-slot=empty-title]]:text-3xl",
};

const MEDIA_ICON_BASE =
  "flex size-9 shrink-0 items-center justify-center rounded-md border bg-card not-dark:bg-clip-padding text-foreground shadow-sm/5 before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-md)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] dark:before:shadow-[0_-1px_--theme(--color-white/6%)] [&_svg:not([class*='size-'])]:size-4.5";
const MEDIA_ICON = `relative ${MEDIA_ICON_BASE}`;

/** The icon tile with apps/web's two tilted tiles stacked behind it. */
export const EmptyMedia = <M>(h: Html.H<M>, icon: View.Input<M>) =>
  h.div
    .attr("data-slot", "empty-media")
    .attr("data-variant", "icon")
    .class("relative mb-6")
    .children(
      h.div
        .attr("aria-hidden", "true")
        .class(
          MEDIA_ICON_BASE,
          "-translate-x-0.5 -rotate-10 pointer-events-none absolute bottom-px origin-bottom-left scale-84 shadow-none",
        ),
      h.div
        .attr("aria-hidden", "true")
        .class(
          MEDIA_ICON_BASE,
          "pointer-events-none absolute bottom-px origin-bottom-right translate-x-0.5 rotate-10 scale-84 shadow-none",
        ),
      h.div.class(MEDIA_ICON).children(icon),
    );

/** An empty state: an optional icon tile, a title, a description and actions. */
export const Empty = <M, C extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    readonly description?: View.Input<M> | undefined;
    readonly icon?: View.Input<M> | undefined;
    /** Raw content in apps/web's `EmptyMedia variant="default"` slot (no tile), such as artwork. */
    readonly media?: View.Input<M> | undefined;
    readonly size?: EmptySize | undefined;
    readonly children?: C;
  },
) =>
  h.div
    .attr("data-slot", "empty")
    .class(
      "flex min-w-0 flex-1 flex-col items-center justify-center text-balance text-center",
      SIZES[options.size ?? "default"],
    )
    .children(
      h.div
        .attr("data-slot", "empty-header")
        .class("flex max-w-sm flex-col items-center text-center")
        .children(
          options.icon === undefined ? null : EmptyMedia(h, options.icon),
          options.media === undefined
            ? null
            : h.div
                .attr("data-slot", "empty-media")
                .attr("data-variant", "default")
                .class(
                  "relative mb-6 flex shrink-0 items-center justify-center bg-transparent [&_svg]:pointer-events-none [&_svg]:shrink-0",
                )
                .children(options.media),
          h.h2
            .attr("data-slot", "empty-title")
            .class("text-xl font-semibold")
            .children(options.title),
          options.description === undefined
            ? null
            : h.div
                .attr("data-slot", "empty-description")
                .class(
                  "text-sm text-muted-foreground [&>a:hover]:text-primary [&>a]:underline [&>a]:underline-offset-4 [[data-slot=empty-title]+&]:mt-1",
                )
                .children(options.description),
        ),
      options.children === undefined
        ? null
        : h.div
            .attr("data-slot", "empty-content")
            .class("flex w-full min-w-0 max-w-sm flex-col items-center gap-4 text-balance text-sm")
            .children(options.children),
    );
