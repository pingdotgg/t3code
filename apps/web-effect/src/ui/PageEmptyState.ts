import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";

import { EmptyMedia } from "./Empty.ts";

// apps/web/src/components/PageEmptyState.tsx.

/** A page's empty state: icon, title and line, with hint tiles or actions under them. */
export const PageEmptyState = <M, C extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly icon: View.Input<M>;
    readonly title: View.Input<M>;
    readonly description: View.Input<M>;
    readonly children?: C;
    /** Extra space around it, as apps/web's `className="py-8"` inside a settings card. */
    readonly padded?: boolean | undefined;
  },
) =>
  h.div
    .class(
      "mx-auto flex w-full max-w-150 flex-col items-center gap-7 text-center [&_[data-slot=empty-media]]:mb-0",
      options.padded === true ? "py-8" : "",
    )
    .children(
      EmptyMedia(h, options.icon),
      h.div
        .class("flex max-w-120 flex-col gap-1.5")
        .children(
          h.h2.class("text-sm font-semibold text-foreground").children(options.title),
          h.p.class("text-balance text-sm text-muted-foreground").children(options.description),
        ),
      options.children === undefined ? null : h.div.class("contents").children(options.children),
    );

/** Equal hint tiles in a row under an empty state, as wide as its text unless `wide`. */
export const PageEmptyTiles = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  tiles: C,
  options: { readonly title?: string | undefined; readonly wide?: boolean | undefined } = {},
) =>
  h.div
    .class("flex w-full flex-col gap-2 text-left", options.wide === true ? "" : "max-w-105")
    .children(
      options.title === undefined
        ? null
        : h.h3
            .class("flex min-h-7 items-center text-sm text-muted-foreground")
            .children(options.title),
      h.div.class("grid gap-3 sm:auto-cols-fr sm:grid-flow-col").children(tiles),
    );

/** `aside` sits at the tile's top right; `action` pins to its bottom. */
export const PageEmptyTile = <M>(
  h: Html.H<M>,
  options: {
    readonly icon: View.Input<M>;
    readonly title: View.Input<M>;
    readonly description: View.Input<M>;
    readonly aside?: View.Input<M> | undefined;
    readonly action?: View.Input<M> | undefined;
  },
) =>
  h.div
    .class(
      "flex min-w-0 flex-col gap-1 rounded-xl border border-border/60 bg-card/40 p-3 shadow-xs/5",
    )
    .children(
      options.aside === undefined
        ? null
        : h.span
            .class(
              "mb-1 flex items-center justify-between gap-2 text-muted-foreground [&>svg]:size-3.5 [&>svg]:shrink-0",
            )
            .children(options.icon, options.aside),
      h.span
        .class(
          "flex items-center gap-2 text-sm text-foreground [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
        )
        .children(options.aside === undefined ? options.icon : null, options.title),
      h.span.class("text-xs text-muted-foreground").children(options.description),
      // A ghost button inside starts on the text edge.
      options.action === undefined
        ? null
        : h.div.class("mt-auto -ml-2 flex pt-2").children(options.action),
    );
