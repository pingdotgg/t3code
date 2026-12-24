import type * as Component from "effect/ui/Component";
import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import { mSource, msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import {
  AlertDialog as KitAlertDialog,
  Dialog as KitDialog,
  type DialogEvents,
} from "effect/ui/kit";

import { Icons } from "../components/Icons.ts";
import { Button } from "./Button.ts";
import { POPUP_TYPE_RESET, mergeClasses } from "./internal.ts";

// apps/web's dialog.tsx look over ui-kit's `Dialog` / `AlertDialog`, which own the open-state
// wiring, focus trap, dismissal and ARIA. In the kit `view`: `Dialog.Content(h, dialog, { children })`.

export const Root = KitDialog;
export const AlertRoot = KitAlertDialog;

export type DialogParts = Component.Headless.Parts<typeof KitDialog>;

export const events =
  <M>(
    _h: Html.H<M>,
    handlers: {
      readonly onClose: () => M | undefined;
      readonly onOpen?: (() => M | undefined) | undefined;
    },
  ) =>
  (event: DialogEvents): M | undefined =>
    event._tag === "RequestedClose"
      ? handlers.onClose()
      : event._tag === "RequestedOpen"
        ? handlers.onOpen?.()
        : undefined;

export type DialogSize = "sm" | "md" | "default" | "xl" | "lg" | "3xl" | "4xl" | "5xl";

const SIZES: Record<DialogSize, string> = {
  sm: "max-w-sm",
  md: "max-w-md",
  default: "max-w-lg",
  xl: "max-w-xl",
  lg: "max-w-2xl",
  "3xl": "max-w-3xl",
  "4xl": "max-w-4xl",
  "5xl": "max-w-5xl",
};

// apps/web/src/components/ui/dialog-styles.ts. The viewport counts as "outside" for the kit, so a
// press anywhere off the popup dismisses (AlertDialog's kit ignores it, as React's does).
const BACKDROP =
  "dialog-backdrop fixed inset-0 z-50 transition-all duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0";

const POPUP =
  "dialog-glass -translate-y-[calc(1.25rem*var(--nested-dialogs))] relative row-start-2 flex max-h-full min-h-0 w-full min-w-0 scale-[calc(1-0.1*var(--nested-dialogs))] flex-col rounded-2xl border text-popover-foreground opacity-[calc(1-0.1*var(--nested-dialogs))] outline-none transition-[scale,opacity,translate] duration-200 ease-in-out will-change-transform data-nested:data-ending-style:translate-y-8 data-nested:data-starting-style:translate-y-8 data-nested-dialog-open:origin-top data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0 [-webkit-app-region:no-drag] max-sm:max-w-none max-sm:rounded-none max-sm:border-x-0 max-sm:border-t max-sm:border-b-0 max-sm:opacity-[calc(1-min(var(--nested-dialogs),1))] max-sm:data-ending-style:translate-y-4 max-sm:data-starting-style:translate-y-4";

/**
 * The backdrop, viewport and popup, with apps/web's corner close button unless `showClose` is
 * false. `position: "top"` is apps/web's command dialog: a quarter down (at least 10vh), at most 420px tall.
 */
export const Content = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  dialog: Pick<DialogParts, "portal" | "backdrop" | "viewport" | "popup"> &
    Partial<Pick<DialogParts, "close">>,
  options: {
    readonly size?: DialogSize | undefined;
    readonly position?: "center" | "top" | undefined;
    /** apps/web's default; needs the `close` part, so pass the whole `dialog`. */
    readonly showClose?: boolean | undefined;
    /** At most 36rem or 80% of the viewport tall, for a dialog around a long list. */
    readonly capHeight?: boolean | undefined;
    readonly resolve?: Messages | undefined;
    readonly children: C;
  },
) => {
  const close =
    options.showClose === false || dialog.close === undefined
      ? null
      : Button(h, {
          variant: "ghost",
          size: "icon",
          position: "absolute",
          element: dialog.close(h.button),
        })
          .attr(
            "aria-label",
            (options.resolve ?? mSource)(msg({ context: "button, closes the dialog" })`Close`),
          )
          .class("end-2 top-2")
          .children(Icons.x(h, 16));
  return h.div.class("contents").children(
    dialog.portal(h.div)?.children(
      // The kit draws no backdrop for a nested dialog; apps/web force-renders one so the
      // dialog underneath dims too. `role="presentation"` keeps presses on it dismissing.
      dialog.backdrop(h.div.attr("data-slot", "dialog-backdrop").class(mergeClasses(BACKDROP))) ??
        h.div
          .attr("data-slot", "dialog-backdrop")
          .attr("role", "presentation")
          .attr("data-nested", "")
          .class(BACKDROP),
      dialog
        .viewport(
          h.div
            .attr("data-slot", "dialog-viewport")
            .class(
              mergeClasses(
                options.position === "top"
                  ? "pointer-events-none fixed inset-0 z-50 flex flex-col items-center px-4 pt-[max(--spacing(4),4vh)] pb-[max(--spacing(4),4vh)] sm:pt-[max(min(25vh,calc(90vh-26.25rem)),10vh)] sm:pb-[10vh] [&>[data-slot=dialog-popup]]:pointer-events-auto [&>[data-slot=dialog-popup]]:max-h-105 [&>[data-slot=dialog-popup]]:max-sm:rounded-2xl [&>[data-slot=dialog-popup]]:max-sm:border"
                  : "fixed inset-0 z-50 grid grid-rows-[1fr_auto_1fr] justify-items-center p-4 [-webkit-app-region:no-drag] max-sm:grid-rows-[1fr_auto] max-sm:p-0 max-sm:pt-12",
              ),
            ),
        )
        .children(
          dialog
            .popup(
              h.div
                .attr("data-slot", "dialog-popup")
                .class(
                  mergeClasses(
                    POPUP_TYPE_RESET,
                    POPUP,
                    SIZES[options.size ?? "default"],
                    options.capHeight ? "max-h-[min(36rem,80dvh)]" : null,
                  ),
                ),
            )
            .children(options.children, close),
        ),
    ) ?? null,
  );
};

/** `Content` for an `AlertRoot`: no close button, since the user must answer (as apps/web). */
export const AlertContent = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  dialog: Pick<DialogParts, "portal" | "backdrop" | "viewport" | "popup">,
  options: {
    readonly size?: DialogSize | undefined;
    readonly position?: "center" | "top" | undefined;
    readonly children: C;
  },
) => Content(h, dialog, { ...options, showClose: false });

export const Header = <M>(h: Html.H<M>) =>
  h.div
    .attr("data-slot", "dialog-header")
    .class(
      mergeClasses(
        "flex flex-col gap-2 p-6 in-[[data-slot=dialog-popup]:has([data-slot=dialog-panel])]:pb-3 max-sm:pb-4",
      ),
    );

export const Title = <M>(h: Html.H<M>, dialog: Pick<DialogParts, "title">) =>
  dialog.title(
    h.h2
      .attr("data-slot", "dialog-title")
      .class(mergeClasses("text-xl font-semibold leading-snug [overflow-wrap:anywhere]")),
  );

export const Description = <M>(h: Html.H<M>, dialog: Pick<DialogParts, "description">) =>
  dialog.description(
    h.p
      .attr("data-slot", "dialog-description")
      .class(mergeClasses("text-sm text-muted-foreground")),
  );

/**
 * The scrolling body between header and footer. `wizard` is apps/web's WizardPanel: a tinted
 * band whose ring draws the dividers under the steps and above the footer.
 */
export const Panel = <M>(
  h: Html.H<M>,
  options: { readonly variant?: "default" | "wizard" | undefined } = {},
) =>
  h.div
    .attr("data-slot", "dialog-panel")
    .class(
      mergeClasses(
        options.variant === "wizard"
          ? "min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto bg-background/80 px-6 py-5 ring-1 ring-black/5 dark:bg-white/2 dark:ring-white/5"
          : "min-h-0 flex-1 space-y-4 overflow-y-auto p-6 in-[[data-slot=dialog-popup]:has([data-slot=dialog-header])]:pt-1 in-[[data-slot=dialog-popup]:has([data-slot=dialog-footer]:not(.border-t))]:pb-1",
      ),
    );

/** `default` is apps/web's tinted, bordered action bar; `bare` drops the tint and border. */
export const Footer = <M>(
  h: Html.H<M>,
  options: {
    readonly variant?: "default" | "bare" | undefined;
    /** `between` pushes the first action group to the start on wide screens. */
    readonly justify?: "end" | "between" | undefined;
  } = {},
) =>
  h.div
    .attr("data-slot", "dialog-footer")
    .class(
      mergeClasses(
        "flex flex-col-reverse gap-2 px-6 py-4 sm:flex-row sm:justify-end sm:rounded-b-[calc(var(--radius-2xl)-1px)]",
        options.variant === "bare" ? "" : "border-t bg-muted/72",
        options.justify === "between" ? "sm:justify-between" : null,
      ),
    );
