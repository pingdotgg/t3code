import type * as Component from "effect/ui/Component";
import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import { mSource, msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import {
  Drawer as KitDrawer,
  DrawerProvider as KitDrawerProvider,
  type DrawerEvents,
} from "effect/ui/kit";

import { Icons } from "../components/Icons.ts";
import { Button } from "./Button.ts";
import { mergeClasses } from "./internal.ts";

// apps/web's sheet.tsx look over ui-kit's `Drawer`, which adds swipe-to-dismiss to a Dialog.
// Pass `swipeDirection: Sheet.swipeDirection(side)` in the Root's props so the swipe matches
// the edge `Content` draws it on.

export const Root = KitDrawer;
export const Provider = KitDrawerProvider;

export type SheetParts = Component.Headless.Parts<typeof KitDrawer>;
export type SheetSide = "right" | "left" | "bottom" | "top";

export const swipeDirection = (side: SheetSide) =>
  side === "bottom" ? "down" : side === "top" ? "up" : side;

export const events =
  <M>(
    _h: Html.H<M>,
    handlers: {
      readonly onClose: () => M | undefined;
      readonly onOpen?: (() => M | undefined) | undefined;
    },
  ) =>
  (event: DrawerEvents): M | undefined =>
    event._tag === "RequestedClose"
      ? handlers.onClose()
      : event._tag === "RequestedOpen"
        ? handlers.onOpen?.()
        : undefined;

const SIDES: Record<SheetSide, { readonly viewport: string; readonly popup: string }> = {
  right: {
    viewport: "justify-end",
    popup:
      "h-full w-[calc(100%-(--spacing(12)))] max-w-md border-s data-starting-style:translate-x-8 data-ending-style:translate-x-8",
  },
  left: {
    viewport: "justify-start",
    popup:
      "h-full w-[calc(100%-(--spacing(12)))] max-w-md border-e data-starting-style:-translate-x-8 data-ending-style:-translate-x-8",
  },
  bottom: {
    viewport: "flex-col justify-end pt-12",
    popup: "max-h-full border-t data-starting-style:translate-y-8 data-ending-style:translate-y-8",
  },
  top: {
    viewport: "flex-col justify-start pb-12",
    popup:
      "max-h-full border-b data-starting-style:-translate-y-8 data-ending-style:-translate-y-8",
  },
};

/** The backdrop, viewport and popup on one edge of the screen. `size` widens a side sheet. */
export const Content = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  drawer: Pick<SheetParts, "portal" | "backdrop" | "viewport" | "popup"> &
    Partial<Pick<SheetParts, "close">>,
  options: {
    readonly side?: SheetSide | undefined;
    readonly size?: "default" | "lg" | undefined;
    /** apps/web's corner close button; needs the `close` part, so pass the whole `drawer`. */
    readonly showClose?: boolean | undefined;
    readonly resolve?: Messages | undefined;
    readonly children: C;
  },
) => {
  const side = SIDES[options.side ?? "right"];
  const close =
    options.showClose === false || drawer.close === undefined
      ? null
      : Button(h, {
          variant: "ghost",
          size: "icon",
          position: "absolute",
          element: drawer.close(h.button),
        })
          .attr(
            "aria-label",
            (options.resolve ?? mSource)(msg({ context: "button, closes the panel" })`Close`),
          )
          .class("end-2 top-2")
          .children(Icons.x(h, 16));
  return h.div
    .class("contents")
    .children(
      drawer
        .portal(h.div)
        ?.children(
          drawer.backdrop(
            h.div
              .attr("data-slot", "sheet-backdrop")
              .class(
                mergeClasses(
                  "fixed inset-0 z-50 bg-background/60 backdrop-blur-xs transition-opacity duration-200 data-starting-style:opacity-0 data-ending-style:opacity-0",
                ),
              ),
          ) ?? null,
          drawer
            .viewport(
              h.div
                .attr("data-slot", "sheet-viewport")
                .class(mergeClasses("fixed inset-0 z-50 flex", side.viewport)),
            )
            .children(
              drawer
                .popup(
                  h.div
                    .attr("data-slot", "sheet-popup")
                    .class(
                      mergeClasses(
                        "relative flex min-h-0 w-full min-w-0 flex-col border-border bg-popover text-popover-foreground shadow-lg/5 outline-none transition-[opacity,translate] duration-200 ease-in-out data-starting-style:opacity-0 data-ending-style:opacity-0",
                        side.popup,
                        options.size === "lg" ? "sm:max-w-2xl" : "",
                      ),
                    ),
                )
                .children(options.children, close),
            ),
        ) ?? null,
    );
};

export const Header = <M>(h: Html.H<M>) =>
  h.div
    .attr("data-slot", "sheet-header")
    .class(
      mergeClasses(
        "flex flex-col gap-2 p-6 in-[[data-slot=sheet-popup]:has([data-slot=sheet-panel])]:pb-3 max-sm:pb-4",
      ),
    );

export const Title = <M>(h: Html.H<M>, drawer: Pick<SheetParts, "title">) =>
  drawer.title(
    h.h2.attr("data-slot", "sheet-title").class(mergeClasses("text-xl font-semibold leading-snug")),
  );

export const Description = <M>(h: Html.H<M>, drawer: Pick<SheetParts, "description">) =>
  drawer.description(
    h.p.attr("data-slot", "sheet-description").class(mergeClasses("text-sm text-muted-foreground")),
  );

export const Panel = <M>(h: Html.H<M>) =>
  h.div
    .attr("data-slot", "sheet-panel")
    .class(
      mergeClasses(
        "min-h-0 flex-1 overflow-y-auto p-6 in-[[data-slot=sheet-popup]:has([data-slot=sheet-header])]:pt-1",
      ),
    );

export const Footer = <M>(h: Html.H<M>) =>
  h.div
    .attr("data-slot", "sheet-footer")
    .class(
      mergeClasses(
        "flex flex-col-reverse gap-2 border-t bg-muted/72 px-6 py-4 sm:flex-row sm:justify-end",
      ),
    );
