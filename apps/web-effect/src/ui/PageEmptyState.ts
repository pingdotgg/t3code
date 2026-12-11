import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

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
  },
) =>
  h.div
    .class(
      "mx-auto flex w-full max-w-150 flex-col items-center gap-7 text-center [&_[data-slot=empty-media]]:mb-0",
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

/** Equal hint tiles in a row under an empty state, as wide as its text. */
export const PageEmptyTiles = <M, C extends View.Children<M>>(h: Html.H<M>, tiles: C) =>
  h.div
    .class("grid w-full max-w-105 gap-3 text-left sm:auto-cols-fr sm:grid-flow-col")
    .children(tiles);

export const PageEmptyTile = <M>(
  h: Html.H<M>,
  options: {
    readonly icon: View.Input<M>;
    readonly title: View.Input<M>;
    readonly description: View.Input<M>;
  },
) =>
  h.div
    .class(
      "flex min-w-0 flex-col gap-1 rounded-xl border border-border/60 bg-card/40 p-3 shadow-xs/5",
    )
    .children(
      h.span
        .class(
          "flex items-center gap-2 text-sm text-foreground [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
        )
        .children(options.icon, options.title),
      h.span.class("text-xs text-muted-foreground").children(options.description),
    );
